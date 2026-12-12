import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildConnectivityRecoveryMessage,
  buildSparingAnomalyMessage,
  CONNECTIVITY_MIN_OUTAGE_MS,
  formatDuration,
  normalizePhone,
  truncateMessage,
  WhatsAppNotificationService,
} from './whatsappNotificationService';

vi.mock('./logger', () => {
  const noop = () => {};
  return { getLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

describe('whatsappNotificationService helpers', () => {
  it('normalizePhone converts local 0-prefix to 62', () => {
    expect(normalizePhone('081234567890')).toBe('6281234567890');
    expect(normalizePhone('+6281234567890')).toBe('6281234567890');
    expect(normalizePhone('62 812-3456-7890')).toBe('6281234567890');
  });

  it('truncateMessage respects 1024 limit', () => {
    const long = 'a'.repeat(1100);
    const out = truncateMessage(long);
    expect(out.length).toBe(1024);
    expect(out.endsWith('...')).toBe(true);
  });

  it('formatDuration formats h/m/s', () => {
    expect(formatDuration(90_000)).toBe('1m 30s');
    expect(formatDuration(3_661_000)).toBe('1h 1m 1s');
  });

  it('buildConnectivityRecoveryMessage includes Client ID and outage period', () => {
    const from = Date.UTC(2026, 0, 1, 10, 0, 0);
    const to = from + 2 * 60 * 60 * 1000;
    const text = buildConnectivityRecoveryMessage({
      clientId: 'CLIENT-99',
      outageStartedAt: from,
      recoveredAt: to,
    });
    expect(text).toContain('CLIENT-99');
    expect(text).toContain('Connectivity Recovery');
    expect(text).toContain('2h 0m 0s');
  });

  it('buildSparingAnomalyMessage includes Client ID and full response', () => {
    const text = buildSparingAnomalyMessage({
      clientId: 'C1',
      sendType: 'hourly',
      status: 'failed',
      response: '{"status":false,"desc":"Token tidak valid"}',
    });
    expect(text).toContain('SPARING / KLHK Alert — Client ID: C1');
    expect(text).toContain('Client ID: C1');
    expect(text).toContain('Token tidak valid');
  });

  it('buildSparingAnomalyMessage keeps Client ID when the response is truncated', () => {
    const text = buildSparingAnomalyMessage({
      clientId: 'KEEP-ME',
      sendType: 'hourly',
      status: 'failed',
      response: 'X'.repeat(5000),
      maxLen: 200,
    });
    expect(text).toContain('Client ID: KEEP-ME');
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text.endsWith('...')).toBe(true);
  });
});

describe('WhatsAppNotificationService connectivity + SPARING', () => {
  let cfg: Record<string, string>;
  let wa: any;
  let sent: string[];
  let svc: WhatsAppNotificationService;
  let online: boolean;

  beforeEach(() => {
    cfg = {};
    wa = {
      enabled: true,
      notifyConnectivityRecovery: true,
      notifySparingResponse: true,
      notifyDiskLow: false,
      notifyThresholdAlerts: false,
      notifyAdvancedAlerts: false,
      phoneNumbers: '081234567890',
      token: 'tok',
      secretKey: 'sec',
      apiBaseUrl: 'https://example.test',
      cooldownMinutes: 30,
      lastConnectivitySentAt: null,
      lastSparingResponseSentAt: null,
      lastDiskAlertAt: null,
      lastThresholdSentAt: null,
      lastAdvancedSentAt: null,
      diskFreePercentThreshold: 10,
    };
    sent = [];
    online = true;

    const db = {
      getWhatsAppNotificationSettings: () => ({ ...wa }),
      upsertWhatsAppNotificationSettings: vi.fn(),
      setWhatsAppLastSent: vi.fn((kind: string, at: number) => {
        if (kind === 'connectivity') wa.lastConnectivitySentAt = at;
        if (kind === 'sparing') wa.lastSparingResponseSentAt = at;
      }),
      getClientId: () => 'CLIENT-42',
      getSystemConfig: (key: string) => cfg[key],
      setSystemConfig: (key: string, value: string) => {
        if (value === '') delete cfg[key];
        else cfg[key] = value;
      },
      getDataStorageSummary: () => ({ disk: null }),
    };

    svc = new WhatsAppNotificationService(db as any);
    svc.setInternetProbeForTests(async () => online);
    vi.spyOn(svc, 'sendMessage').mockImplementation(async (text: string) => {
      sent.push(text);
    });
  });

  it('sends recovery WhatsApp with Client ID and outage period when internet returns', async () => {
    online = false;
    await (svc as any).runConnectivityCheck();
    expect(sent).toHaveLength(0);
    expect(cfg['wa:outageStartedAt']).toBeTruthy();

    // Simulate outage longer than minimum
    cfg['wa:outageStartedAt'] = String(Date.now() - CONNECTIVITY_MIN_OUTAGE_MS - 5_000);
    online = true;
    await (svc as any).runConnectivityCheck();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('CLIENT-42');
    expect(sent[0]).toContain('Connectivity Recovery');
    expect(cfg['wa:outageStartedAt']).toBeUndefined();
  });

  it('does not notify for short connectivity flaps', async () => {
    online = false;
    await (svc as any).runConnectivityCheck();
    cfg['wa:outageStartedAt'] = String(Date.now() - 10_000); // < 60s
    online = true;
    await (svc as any).runConnectivityCheck();
    expect(sent).toHaveLength(0);
  });

  it('on boot treats a stale heartbeat as the start of an outage', async () => {
    cfg['wa:lastHeartbeatAt'] = String(Date.now() - 10 * 60 * 1000);
    online = true;
    await (svc as any).runConnectivityCheck();
    // Outage recorded from heartbeat, then cleared + notified because already online with long gap
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('CLIENT-42');
  });

  it('notifies anomalous SPARING responses with full body', async () => {
    await svc.notifySparingResponse({
      sendType: 'hourly',
      status: 'failed',
      response: '{"status":false,"desc":"Token tidak valid"}',
      hourTimestamp: Date.now(),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Token tidak valid');
    expect(sent[0]).toContain('CLIENT-42');
  });

  it('does not notify normal success or duplicate SPARING responses', async () => {
    await svc.notifySparingResponse({
      sendType: 'hourly',
      status: 'success',
      response: '{"status":true,"desc":"{\\"status\\":true,\\"desc\\":null,\\"data\\":null}"}',
    });
    await svc.notifySparingResponse({
      sendType: 'hourly',
      status: 'failed',
      response:
        'Seluruh data yang dikirim gagal disimpan dikarenakan terdapat duplikasi data atau data sudah terkirim.',
    });
    expect(sent).toHaveLength(0);
  });

  it('notifies when SPARING HTTP status is not 2xx', async () => {
    await svc.notifySparingResponse({
      sendType: 'hourly',
      status: 'failed',
      response: '{"status":false,"desc":"Bad Gateway","httpStatus":502}',
      hourTimestamp: Date.UTC(2026, 11, 12, 5, 0, 0),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('HTTP 502');
    expect(sent[0]).toContain('CLIENT-42');
  });
});
