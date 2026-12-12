import dns from 'dns/promises';
import type { DatabaseService } from './database';
import type { AdvancedRuleEvent, ThresholdPublishRule, ThresholdTriggerContext } from '../types';
import { getLogger } from './logger';
import {
  extractSparingHttpStatus,
  isSparingNormalQuietResponse,
} from './sparingResponsePolicy';

const DEFAULT_BASE = 'https://jogja.wablas.com';
const MAX_MESSAGE_LEN = 1024;

/** Persist last known healthy heartbeat so PC-off / app-stop gaps can be detected on boot. */
const HEARTBEAT_CONFIG_KEY = 'wa:lastHeartbeatAt';
/** Persisted outage start while internet is down (survives brief process restarts). */
const OUTAGE_CONFIG_KEY = 'wa:outageStartedAt';

/** Ignore flaps shorter than this before sending a recovery WhatsApp. */
export const CONNECTIVITY_MIN_OUTAGE_MS = 60_000;
/** On boot, a heartbeat older than this is treated as an outage (PC off / app stopped). */
export const CONNECTIVITY_BOOT_GAP_MS = 3 * 60_000;

export function normalizePhone(raw: string): string {
  let p = String(raw || '').trim().replace(/[\s\-]/g, '');
  if (!p) return '';
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('0')) p = `62${p.slice(1)}`;
  return p;
}

export function truncateMessage(text: string, max = MAX_MESSAGE_LEN): string {
  const s = String(text || '');
  if (s.length <= max) return s;
  return `${s.slice(0, max - 3)}...`;
}

function parsePhones(csv: string): string[] {
  return Array.from(
    new Set(
      (csv || '')
        .split(/[,;]/)
        .map((x) => normalizePhone(x))
        .filter(Boolean)
    )
  );
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes || hours) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

export function buildConnectivityRecoveryMessage(opts: {
  clientId: string;
  outageStartedAt: number;
  recoveredAt: number;
}): string {
  const client = opts.clientId?.trim() || '(not set)';
  const from = new Date(opts.outageStartedAt).toLocaleString();
  const to = new Date(opts.recoveredAt).toLocaleString();
  const duration = formatDuration(opts.recoveredAt - opts.outageStartedAt);
  return [
    'LT-IDP Connectivity Recovery',
    `Client ID: ${client}`,
    `Down from: ${from}`,
    `Up again: ${to}`,
    `Outage: ${duration}`,
  ].join('\n');
}

export function buildSparingAnomalyMessage(opts: {
  clientId: string;
  sendType: string;
  status: string;
  response: string;
  hourTimestamp?: number | null;
  httpStatus?: number | null;
  maxLen?: number;
}): string {
  const client = opts.clientId?.trim() || '(not set)';
  const header = [
    `LT-IDP SPARING / KLHK Alert — Client ID: ${client}`,
    `Client ID: ${client}`,
    `Send type: ${opts.sendType}`,
    `Result: ${opts.status}`,
  ];
  if (opts.httpStatus != null && Number.isFinite(opts.httpStatus)) {
    header.push(`HTTP: ${opts.httpStatus}`);
  }
  if (opts.hourTimestamp) {
    header.push(`Data period: ${new Date(opts.hourTimestamp).toLocaleString()}`);
  }
  header.push(`Time: ${new Date().toLocaleString()}`);
  header.push('Full response:');
  const headerText = header.join('\n') + '\n';
  const body = String(opts.response || '(empty)');
  const maxLen = opts.maxLen ?? MAX_MESSAGE_LEN;
  // Keep Client ID / header intact; only trim the KLHK response body if needed.
  const bodyBudget = Math.max(32, maxLen - headerText.length);
  const bodyText = body.length > bodyBudget ? `${body.slice(0, bodyBudget - 3)}...` : body;
  return headerText + bodyText;
}

/** Exported for tests — DNS lookup with timeout. */
export async function probeInternetDns(
  hostname = 'one.one.one.one',
  timeoutMs = 5000
): Promise<boolean> {
  try {
    await Promise.race([
      dns.lookup(hostname),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('dns probe timeout')), timeoutMs)
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

export class WhatsAppNotificationService {
  private diskTickRunning = false;
  private connectivityTickRunning = false;
  private bootGapChecked = false;
  /** Optional probe override for tests. */
  private internetProbe: () => Promise<boolean> = () => probeInternetDns();

  constructor(private db: DatabaseService) {}

  /** Test hook to inject a fake connectivity probe. */
  setInternetProbeForTests(probe: () => Promise<boolean>): void {
    this.internetProbe = probe;
  }

  getSettingsForApi(): Record<string, unknown> {
    const s = this.db.getWhatsAppNotificationSettings();
    return {
      id: s.id,
      enabled: s.enabled,
      apiBaseUrl: s.apiBaseUrl,
      token: s.token,
      secretKeyConfigured: !!(s.secretKey && s.secretKey.length > 0),
      phoneNumbers: s.phoneNumbers,
      notifyThresholdAlerts: s.notifyThresholdAlerts,
      notifyAdvancedAlerts: s.notifyAdvancedAlerts,
      notifyDiskLow: s.notifyDiskLow,
      notifyConnectivityRecovery: s.notifyConnectivityRecovery,
      notifySparingResponse: s.notifySparingResponse,
      diskFreePercentThreshold: s.diskFreePercentThreshold,
      cooldownMinutes: s.cooldownMinutes,
      lastThresholdSentAt: s.lastThresholdSentAt,
      lastAdvancedSentAt: s.lastAdvancedSentAt,
      lastDiskAlertAt: s.lastDiskAlertAt,
      lastConnectivitySentAt: s.lastConnectivitySentAt,
      lastSparingResponseSentAt: s.lastSparingResponseSentAt,
      updatedAt: s.updatedAt,
    };
  }

  saveSettings(updates: {
    enabled?: boolean;
    apiBaseUrl?: string;
    token?: string;
    secretKey?: string;
    phoneNumbers?: string;
    notifyThresholdAlerts?: boolean;
    notifyAdvancedAlerts?: boolean;
    notifyDiskLow?: boolean;
    notifyConnectivityRecovery?: boolean;
    notifySparingResponse?: boolean;
    diskFreePercentThreshold?: number;
    cooldownMinutes?: number;
  }): void {
    this.db.upsertWhatsAppNotificationSettings(updates);
  }

  private inCooldown(lastSentAt: number | null, cooldownMinutes: number): boolean {
    if (lastSentAt == null) return false;
    const ms = Math.max(1, cooldownMinutes) * 60 * 1000;
    return Date.now() - lastSentAt < ms;
  }

  async sendMessage(text: string): Promise<void> {
    const s = this.db.getWhatsAppNotificationSettings();
    const phones = parsePhones(s.phoneNumbers);
    if (phones.length === 0) throw new Error('At least one phone number is required');
    if (!s.token?.trim()) throw new Error('Wablas token is required');
    if (!s.secretKey?.trim()) throw new Error('Wablas secret key is required');

    const base = (s.apiBaseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    const url = `${base}/api/v2/send-message`;
    const message = truncateMessage(text);
    const body = {
      data: phones.map((phone) => ({ phone, message })),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `${s.token.trim()}.${s.secretKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const detail = parsed?.message || parsed?.status || raw.slice(0, 300) || res.statusText;
      throw new Error(`Wablas HTTP ${res.status}: ${detail}`);
    }

    // Wablas often returns 200 with status:false on auth/device errors
    if (parsed && parsed.status === false) {
      throw new Error(parsed.message || parsed.error || 'Wablas rejected the message');
    }
  }

  async testWhatsApp(): Promise<{ ok: boolean; error?: string }> {
    try {
      const s = this.db.getWhatsAppNotificationSettings();
      if (!s.enabled && !(s.token && s.secretKey && s.phoneNumbers)) {
        // allow test even if master toggle off, as long as credentials exist
      }
      await this.sendMessage(
        `LT-IDP WhatsApp test\nTime: ${new Date().toLocaleString()}\nIf you received this, Wablas is configured correctly.`
      );
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  async notifyThresholdAlert(
    rule: ThresholdPublishRule,
    trigger: ThresholdTriggerContext,
    opts?: { isTest?: boolean }
  ): Promise<void> {
    try {
      if (opts?.isTest) return;
      const s = this.db.getWhatsAppNotificationSettings();
      if (!s.enabled || !s.notifyThresholdAlerts) return;
      if (this.inCooldown(s.lastThresholdSentAt, s.cooldownMinutes)) return;

      const lines = [
        'LT-IDP Threshold Alert',
        `Rule: ${rule.name}`,
        `Breach: ${trigger.breach}`,
      ];
      if (trigger.mappingName) lines.push(`Mapping: ${trigger.mappingName}`);
      if (trigger.deviceName) lines.push(`Device: ${trigger.deviceName}`);
      if (trigger.value !== undefined) {
        const unit = trigger.unit ? ` ${trigger.unit}` : '';
        lines.push(`Value: ${trigger.value}${unit}`);
      }
      if (trigger.min != null || trigger.max != null) {
        lines.push(`Limits: min=${trigger.min ?? '-'} max=${trigger.max ?? '-'}`);
      }
      lines.push(`Time: ${new Date(trigger.timestamp || Date.now()).toLocaleString()}`);

      await this.sendMessage(lines.join('\n'));
      this.db.setWhatsAppLastSent('threshold', Date.now());
    } catch (e: any) {
      getLogger().error('WhatsApp threshold notify failed:', e?.message || e);
    }
  }

  async notifyAdvancedAlert(event: AdvancedRuleEvent, hasAlertAction: boolean): Promise<void> {
    try {
      if (!hasAlertAction) return;
      const s = this.db.getWhatsAppNotificationSettings();
      if (!s.enabled || !s.notifyAdvancedAlerts) return;
      if (this.inCooldown(s.lastAdvancedSentAt, s.cooldownMinutes)) return;

      const lines = [
        'LT-IDP Advanced Alert',
        `Rule: ${event.ruleName}`,
        `Severity: ${event.severity}`,
        `Message: ${event.message}`,
        `Time: ${new Date(event.triggeredAt).toLocaleString()}`,
      ];
      await this.sendMessage(lines.join('\n'));
      this.db.setWhatsAppLastSent('advanced', Date.now());
    } catch (e: any) {
      getLogger().error('WhatsApp advanced alert notify failed:', e?.message || e);
    }
  }

  /**
   * Notify when SPARING/KLHK returns something other than normal success or
   * the duplicate/already-sent acceptance message.
   */
  async notifySparingResponse(info: {
    sendType: string;
    hourTimestamp?: number | null;
    status: 'success' | 'failed' | string;
    response: string;
  }): Promise<void> {
    try {
      const s = this.db.getWhatsAppNotificationSettings();
      if (!s.enabled || !s.notifySparingResponse) return;

      const httpStatus = extractSparingHttpStatus(info.response);
      const httpBad = httpStatus != null && (httpStatus < 200 || httpStatus >= 300);

      // Quiet: normal KLHK success (HTTP 2xx + status true) or duplicate/already-sent acceptance.
      // Non-2xx HTTP always alerts unless the body is a known duplicate acceptance.
      if (!httpBad) {
        if (info.status === 'success' && (!info.response || isSparingNormalQuietResponse(info.response))) {
          return;
        }
        if (isSparingNormalQuietResponse(info.response)) return;
      } else if (isSparingNormalQuietResponse(info.response)) {
        // e.g. HTTP 400 + "duplikasi / sudah terkirim"
        return;
      }

      if (this.inCooldown(s.lastSparingResponseSentAt, s.cooldownMinutes)) return;

      const text = buildSparingAnomalyMessage({
        clientId: this.db.getClientId(),
        sendType: info.sendType,
        status: httpBad ? `failed (HTTP ${httpStatus})` : info.status,
        response: info.response,
        hourTimestamp: info.hourTimestamp,
        httpStatus,
      });
      await this.sendMessage(text);
      this.db.setWhatsAppLastSent('sparing', Date.now());
      getLogger().warn(
        httpBad
          ? `[whatsapp] SPARING HTTP ${httpStatus} alert sent`
          : '[whatsapp] SPARING anomaly alert sent'
      );
    } catch (e: any) {
      getLogger().error('WhatsApp SPARING response notify failed:', e?.message || e);
    }
  }

  tickDiskHealth(): void {
    if (this.diskTickRunning) return;
    this.diskTickRunning = true;
    void this.runDiskHealthCheck()
      .catch((e: any) => getLogger().error('WhatsApp disk health check failed:', e?.message || e))
      .finally(() => {
        this.diskTickRunning = false;
      });
  }

  /** Periodic internet/reachability check; sends recovery WhatsApp when back online after an outage. */
  tickConnectivity(): void {
    if (this.connectivityTickRunning) return;
    this.connectivityTickRunning = true;
    void this.runConnectivityCheck()
      .catch((e: any) => getLogger().error('WhatsApp connectivity check failed:', e?.message || e))
      .finally(() => {
        this.connectivityTickRunning = false;
      });
  }

  private readConfigTs(key: string): number | null {
    const raw = this.db.getSystemConfig(key);
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  private writeConfigTs(key: string, value: number | null): void {
    if (value == null) {
      this.db.setSystemConfig(key, '');
      return;
    }
    this.db.setSystemConfig(key, String(value));
  }

  private applyBootGapOutage(now: number): void {
    if (this.bootGapChecked) return;
    this.bootGapChecked = true;
    const lastHb = this.readConfigTs(HEARTBEAT_CONFIG_KEY);
    if (lastHb == null) return;
    if (now - lastHb < CONNECTIVITY_BOOT_GAP_MS) return;
    const existing = this.readConfigTs(OUTAGE_CONFIG_KEY);
    if (existing == null) {
      this.writeConfigTs(OUTAGE_CONFIG_KEY, lastHb);
      getLogger().info(
        `[whatsapp] Detected downtime since last heartbeat ${new Date(lastHb).toISOString()}`
      );
    }
  }

  private async runConnectivityCheck(): Promise<void> {
    const now = Date.now();
    this.applyBootGapOutage(now);

    const s = this.db.getWhatsAppNotificationSettings();
    const online = await this.internetProbe();

    if (online) {
      this.writeConfigTs(HEARTBEAT_CONFIG_KEY, now);
    }

    if (!s.enabled || !s.notifyConnectivityRecovery) {
      // Still keep heartbeat when online so PC-off detection works after the feature is enabled.
      return;
    }

    if (!online) {
      if (this.readConfigTs(OUTAGE_CONFIG_KEY) == null) {
        // Prefer last healthy heartbeat as the start of loss when available.
        const lastHb = this.readConfigTs(HEARTBEAT_CONFIG_KEY);
        this.writeConfigTs(OUTAGE_CONFIG_KEY, lastHb && lastHb < now ? lastHb : now);
      }
      return;
    }

    const outageStartedAt = this.readConfigTs(OUTAGE_CONFIG_KEY);
    if (outageStartedAt == null) return;

    const duration = now - outageStartedAt;
    this.writeConfigTs(OUTAGE_CONFIG_KEY, null);

    if (duration < CONNECTIVITY_MIN_OUTAGE_MS) {
      return;
    }

    // Recovery alerts are infrequent; still respect cooldown to avoid spam on flap storms.
    if (this.inCooldown(s.lastConnectivitySentAt, s.cooldownMinutes)) return;

    const text = buildConnectivityRecoveryMessage({
      clientId: this.db.getClientId(),
      outageStartedAt,
      recoveredAt: now,
    });
    await this.sendMessage(text);
    this.db.setWhatsAppLastSent('connectivity', now);
    getLogger().warn(`[whatsapp] Connectivity recovery alert sent (outage ${formatDuration(duration)})`);
  }

  private async runDiskHealthCheck(): Promise<void> {
    const s = this.db.getWhatsAppNotificationSettings();
    if (!s.enabled || !s.notifyDiskLow) return;
    if (this.inCooldown(s.lastDiskAlertAt, s.cooldownMinutes)) return;

    const summary = this.db.getDataStorageSummary();
    const disk = summary.disk;
    if (!disk || disk.freePercent == null) return;

    const threshold = s.diskFreePercentThreshold ?? 10;
    if (disk.freePercent > threshold) return;

    const usedPct = 100 - disk.freePercent;
    const fmt = (n: number) => {
      if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
      if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
      return `${Math.round(n)} B`;
    };

    const lines = [
      'LT-IDP System Health: Low Disk Space',
      `Path: ${disk.path}`,
      `Free: ${disk.freePercent.toFixed(1)}% (${fmt(disk.freeBytes)})`,
      `Used: ${usedPct.toFixed(1)}% (${fmt(disk.totalBytes - disk.freeBytes)})`,
      `Total: ${fmt(disk.totalBytes)}`,
      `Threshold: alert when free ≤ ${threshold}%`,
      `DB size: ${fmt(summary.dbMainBytes + summary.dbWalBytes + summary.dbShmBytes)}`,
      `Time: ${new Date().toLocaleString()}`,
    ];

    await this.sendMessage(lines.join('\n'));
    this.db.setWhatsAppLastSent('disk', Date.now());
    getLogger().warn(
      `[whatsapp] Disk low alert sent (${disk.freePercent.toFixed(1)}% free under ${disk.path})`
    );
  }
}
