import { v4 as uuidv4 } from 'uuid';
import * as crypto from 'crypto';
import http from 'http';
import https from 'https';
import { URL } from 'url';
import type { DatabaseService } from './database';
import { getLogger } from './logger';
import { getTransmissionTelemetry } from './transmissionTelemetry';
import { isSparingAlreadyAcceptedResponse } from './sparingResponsePolicy';
import type {
  SparingConfig,
  SparingMapping,
  SparingQueue,
  SparingLog,
  SparingHourlyData,
} from '../types';

export type SparingSendLoggedCallback = (info: {
  sendType: 'hourly' | '2min' | 'testing';
  hourTimestamp: number | null;
  recordsCount: number;
  status: 'success' | 'failed';
  response: string;
  durationMs: number;
}) => void;

export class SparingService {
  // SPARING API URLs
  private readonly DEFAULT_API_BASE = 'https://sparing.kemenlh.go.id/api';

  private sendLoggedCallback?: SparingSendLoggedCallback;

  setSendLoggedCallback(cb?: SparingSendLoggedCallback): void {
    this.sendLoggedCallback = cb;
  }

  private getApiUrls() {
    const cfg = this.getSparingConfig();
    const base = (cfg?.apiBase && cfg.apiBase.trim().length > 0 ? cfg.apiBase.trim() : this.DEFAULT_API_BASE).replace(/\/+$/, '');
    const SECRET_URL = (cfg?.apiSecretUrl && cfg.apiSecretUrl.trim()) ? cfg.apiSecretUrl.trim() : `${base}/secret-sensor`;
    const TESTING_URL = (cfg?.apiTestingUrl && cfg.apiTestingUrl.trim()) ? cfg.apiTestingUrl.trim() : `${base}/testing`;
    const SEND_2MIN_URL = (cfg?.apiSend2MinUrl && cfg.apiSend2MinUrl.trim()) ? cfg.apiSend2MinUrl.trim() : `${base}/send`;
    const SEND_HOURLY_URL = (cfg?.apiSendHourlyUrl && cfg.apiSendHourlyUrl.trim()) ? cfg.apiSendHourlyUrl.trim() : `${base}/send-hourly`;
    return { SECRET_URL, TESTING_URL, SEND_2MIN_URL, SEND_HOURLY_URL, BASE: base };
  }

  private hourlyScheduler?: NodeJS.Timeout;
  private twoMinScheduler?: NodeJS.Timeout;
  private retryScheduler?: NodeJS.Timeout;
  /** Tracks reachability across processQueue runs to detect reconnect after outage. */
  private lastHostReachable: boolean | null = null;
  private lastBackfillAt = 0;
  private static readonly BACKFILL_LOOKBACK_DAYS = 7;
  private static readonly BACKFILL_2MIN_LOOKBACK_HOURS = 12;
  private static readonly BACKFILL_COOLDOWN_MS = 30 * 60 * 1000;

  constructor(private db: DatabaseService) {}

  // ============================================================================
  // CONFIGURATION MANAGEMENT
  // ============================================================================
  getSparingConfig(): SparingConfig | null {
    const row = this.db.getDb().prepare('SELECT * FROM sparing_config LIMIT 1').get() as any;
    if (!row) return null;

    return {
      id: row.id,
      loggerId: row.logger_id,
      apiBase: row.api_base || undefined,
      apiSecretUrl: row.api_secret_url || undefined,
      apiSendHourlyUrl: row.api_send_hourly_url || undefined,
      apiSend2MinUrl: row.api_send_2min_url || undefined,
      apiTestingUrl: row.api_testing_url || undefined,
      apiSecret: row.api_secret ? this.normalizeApiSecret(row.api_secret) : undefined,
      apiSecretFetchedAt: row.api_secret_fetched_at,
      enabled: Boolean(row.enabled),
      sendMode: row.send_mode,
      lastHourlySend: row.last_hourly_send,
      last2MinSend: row.last_2min_send,
      retryMaxAttempts: row.retry_max_attempts || undefined,
      retryIntervalMinutes: row.retry_interval_minutes || undefined,
      retryAllFailedOnReconnect: Boolean(row.retry_all_failed_on_reconnect),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertSparingConfig(config: Partial<SparingConfig>): SparingConfig {
    const existing = this.getSparingConfig();
    const now = Date.now();

    if (existing) {
      const updated = {
        ...existing,
        ...config,
        updatedAt: now,
      };

      this.db
        .getDb()
        .prepare(
          `UPDATE sparing_config 
           SET logger_id = ?, api_secret = ?, api_secret_fetched_at = ?, 
               enabled = ?, send_mode = ?, last_hourly_send = ?, last_2min_send = ?, api_base = ?, 
               api_secret_url = ?, api_send_hourly_url = ?, api_send_2min_url = ?, api_testing_url = ?, 
               retry_max_attempts = ?, retry_interval_minutes = ?, retry_all_failed_on_reconnect = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          updated.loggerId,
          updated.apiSecret || null,
          updated.apiSecretFetchedAt || null,
          updated.enabled ? 1 : 0,
          updated.sendMode,
          updated.lastHourlySend || null,
          (updated as any).last2MinSend || null,
          updated.apiBase || null,
          updated.apiSecretUrl || null,
          updated.apiSendHourlyUrl || null,
          updated.apiSend2MinUrl || null,
          updated.apiTestingUrl || null,
          updated.retryMaxAttempts || null,
          updated.retryIntervalMinutes || null,
          updated.retryAllFailedOnReconnect ? 1 : 0,
          updated.updatedAt,
          updated.id
        );

      return updated;
    } else {
      const newConfig: SparingConfig = {
        id: uuidv4(),
        loggerId: config.loggerId || '',
        apiSecret: config.apiSecret,
        apiSecretFetchedAt: config.apiSecretFetchedAt,
        enabled: config.enabled || false,
        sendMode: config.sendMode || 'hourly',
        lastHourlySend: config.lastHourlySend,
        retryAllFailedOnReconnect: config.retryAllFailedOnReconnect ?? false,
        createdAt: now,
        updatedAt: now,
      };

      this.db
        .getDb()
        .prepare(
          `INSERT INTO sparing_config 
           (id, logger_id, api_secret, api_secret_fetched_at, enabled, send_mode, last_hourly_send, last_2min_send, api_base, api_secret_url, api_send_hourly_url, api_send_2min_url, api_testing_url, retry_max_attempts, retry_interval_minutes, retry_all_failed_on_reconnect, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newConfig.id,
          newConfig.loggerId,
          newConfig.apiSecret || null,
          newConfig.apiSecretFetchedAt || null,
          newConfig.enabled ? 1 : 0,
          newConfig.sendMode,
          newConfig.lastHourlySend || null,
          null,
          newConfig.apiBase || null,
          newConfig.apiSecretUrl || null,
          newConfig.apiSendHourlyUrl || null,
          newConfig.apiSend2MinUrl || null,
          newConfig.apiTestingUrl || null,
          newConfig.retryMaxAttempts || null,
          newConfig.retryIntervalMinutes || null,
          newConfig.retryAllFailedOnReconnect ? 1 : 0,
          newConfig.createdAt,
          newConfig.updatedAt
        );

      return newConfig;
    }
  }

  /** Strip whitespace and surrounding quotes from secret API responses. */
  private normalizeApiSecret(raw: string): string {
    let secret = String(raw ?? '').trim();
    if (
      secret.length >= 2 &&
      ((secret.startsWith('"') && secret.endsWith('"')) ||
        (secret.startsWith("'") && secret.endsWith("'")))
    ) {
      secret = secret.slice(1, -1).trim();
    }
    return secret;
  }

  private parseApiSecretResponse(response: string): string {
    const trimmed = String(response).trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return this.normalizeApiSecret(parsed);
      }
      if (parsed && typeof parsed === 'object') {
        const fromField = parsed.secret ?? parsed.api_secret;
        if (fromField != null && String(fromField).length > 0) {
          return this.normalizeApiSecret(String(fromField));
        }
      }
    } catch {
      // plain text body
    }
    return this.normalizeApiSecret(trimmed);
  }

  async fetchApiSecret(): Promise<string> {
    try {
      getLogger().info('Fetching SPARING API Secret from KLHK...');
      const { SECRET_URL } = this.getApiUrls();
      const response = await this.httpRequest(SECRET_URL, 'GET', undefined, { acceptText: true });
      const apiSecret = this.parseApiSecretResponse(response);

      this.upsertSparingConfig({
        apiSecret: apiSecret,
        apiSecretFetchedAt: Date.now(),
      });

      getLogger().info('✅ API Secret fetched successfully');
      return apiSecret;
    } catch (error: any) {
      getLogger().error('❌ Failed to fetch API Secret:', error.message);
      throw new Error(`Failed to fetch API Secret: ${error.message}`);
    }
  }

  // ============================================================================
  // PARAMETER MAPPING MANAGEMENT
  // ============================================================================
  getSparingMappings(): SparingMapping[] {
    const rows = this.db
      .getDb()
      .prepare('SELECT * FROM sparing_mappings ORDER BY created_at ASC')
      .all() as any[];

    return rows.map((row) => ({
      id: row.id,
      sparingParam: row.sparing_param,
      mappingId: row.mapping_id,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
    }));
  }

  upsertSparingMapping(sparingParam: string, mappingId: string): SparingMapping {
    const existing = this.db
      .getDb()
      .prepare('SELECT * FROM sparing_mappings WHERE sparing_param = ?')
      .get(sparingParam) as any;

    if (existing) {
      this.db
        .getDb()
        .prepare('UPDATE sparing_mappings SET mapping_id = ?, enabled = 1 WHERE id = ?')
        .run(mappingId, existing.id);

      return {
        id: existing.id,
        sparingParam,
        mappingId,
        enabled: true,
        createdAt: existing.created_at,
      };
    } else {
      const id = uuidv4();
      const now = Date.now();

      this.db
        .getDb()
        .prepare('INSERT INTO sparing_mappings (id, sparing_param, mapping_id, enabled, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, sparingParam, mappingId, 1, now);

      return {
        id,
        sparingParam,
        mappingId,
        enabled: true,
        createdAt: now,
      };
    }
  }

  deleteSparingMapping(id: string): void {
    this.db.getDb().prepare('DELETE FROM sparing_mappings WHERE id = ?').run(id);
    getLogger().info(`Deleted SPARING mapping: ${id}`);
  }

  // ============================================================================
  // JWT ENCRYPTION
  // ============================================================================
  private base64UrlEncode(data: string): string {
    const base64 = Buffer.from(data).toString('base64');
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  }

  encryptJWT(payload: any, apiSecret: string): string {
    try {
      const secret = this.normalizeApiSecret(apiSecret);
      const header = {
        typ: 'JWT',
        alg: 'HS256',
      };

      const encodedHeader = this.base64UrlEncode(JSON.stringify(header));
      const encodedPayload = this.base64UrlEncode(JSON.stringify(payload));

      const dataToSign = `${encodedHeader}.${encodedPayload}`;

      const signature = crypto
        .createHmac('sha256', secret)
        .update(dataToSign)
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');

      const jwt = `${dataToSign}.${signature}`;
      return jwt;
    } catch (error: any) {
      getLogger().error('❌ JWT encryption failed:', error.message);
      throw new Error(`JWT encryption failed: ${error.message}`);
    }
  }

  // ============================================================================
  // DATA COLLECTION & PREPARATION
  // ============================================================================
  async collectHourlyData(hourTimestamp: number, opts?: { quiet?: boolean }): Promise<SparingHourlyData | null> {
    const config = this.getSparingConfig();
    if (!config || !config.loggerId) {
      if (!opts?.quiet) getLogger().error('❌ SPARING config not found or logger ID missing');
      return null;
    }

    const mappings = this.getSparingMappings().filter((m) => m.enabled);
    if (mappings.length === 0) {
      if (!opts?.quiet) getLogger().error('❌ No SPARING mappings configured');
      return null;
    }

    const startTime = hourTimestamp;
    const endTime = hourTimestamp + 60 * 60 * 1000;

    const mappingIds = mappings.map((m) => m.mappingId);

    const query = `
      SELECT * FROM historical_data 
      WHERE timestamp >= ? AND timestamp < ? 
        AND mapping_id IN (${mappingIds.map(() => '?').join(',')})
      ORDER BY timestamp ASC
    `;

    const rows = this.db.getDb().prepare(query).all(startTime, endTime, ...mappingIds) as any[];

    if (!opts?.quiet) {
      getLogger().info(`📊 Found ${rows.length} historical records for hour ${new Date(hourTimestamp).toISOString()}`);
    }

    if (rows.length === 0) {
      return null;
    }

    const dataByTimestamp = new Map<number, any>();

    // Align all records to 2-minute bins within the target hour (alignment tolerance)
    const startSeconds = Math.floor(startTime / 1000);
    const BIN_SECONDS = 120;

    rows.forEach((row) => {
      const timestamp = row.timestamp;
      const mappingId = row.mapping_id;
      const value = JSON.parse(row.value);

      const mapping = mappings.find((m) => m.mappingId === mappingId);
      if (!mapping) return;

      // Compute the bin start (aligned to 2-minute)
      const seconds = Math.floor(timestamp / 1000);
      const offset = seconds - startSeconds;
      const binIndex = Math.floor(offset / BIN_SECONDS);
      const binSeconds = startSeconds + binIndex * BIN_SECONDS;

      if (!dataByTimestamp.has(binSeconds)) {
        dataByTimestamp.set(binSeconds, {
          datetime: binSeconds,
        });
      }

      dataByTimestamp.get(binSeconds)![mapping.sparingParam] = value;
    });

    let dataArray = Array.from(dataByTimestamp.values());
    dataArray.sort((a, b) => a.datetime - b.datetime);

    if (dataArray.length < 30) {
      getLogger().info(`⚠️ Only ${dataArray.length} records found, interpolating to 30...`);
      dataArray = this.interpolateMissingData(dataArray, hourTimestamp, mappings);
    }

    dataArray = dataArray.slice(0, 30);

    return {
      uid: config.loggerId,
      data: dataArray,
    };
  }

  // Collect a single 2-minute slot using latest values within the slot window
  async collect2MinData(slotTimestamp: number, opts?: { quiet?: boolean }): Promise<SparingHourlyData | null> {
    const config = this.getSparingConfig();
    if (!config || !config.loggerId) {
      if (!opts?.quiet) getLogger().error('❌ SPARING config not found or logger ID missing');
      return null;
    }

    const mappings = this.getSparingMappings().filter((m) => m.enabled);
    if (mappings.length === 0) {
      if (!opts?.quiet) getLogger().error('❌ No SPARING mappings configured');
      return null;
    }

    const SLOT_MS = 2 * 60 * 1000;
    const start = slotTimestamp;
    const end = slotTimestamp + SLOT_MS;

    const mappingIds = mappings.map((m) => m.mappingId);
    const query = `
      SELECT * FROM historical_data 
      WHERE timestamp >= ? AND timestamp < ? 
        AND mapping_id IN (${mappingIds.map(() => '?').join(',')})
      ORDER BY timestamp ASC
    `;
    const rows = this.db.getDb().prepare(query).all(start, end, ...mappingIds) as any[];

    if (rows.length === 0) {
      if (!opts?.quiet) {
        getLogger().info(`⚠️ No records found for slot ${new Date(slotTimestamp).toISOString()}`);
      }
      return null;
    }

    // Pick the latest value per mapping within the slot
    const latestByMapping = new Map<string, any>();
    rows.forEach((row) => {
      const mappingId = row.mapping_id;
      latestByMapping.set(mappingId, row);
    });

    const record: any = { datetime: Math.floor(slotTimestamp / 1000) };
    mappings.forEach((m) => {
      const r = latestByMapping.get(m.mappingId);
      if (r) {
        record[m.sparingParam] = JSON.parse(r.value);
      }
    });

    return {
      uid: config.loggerId,
      data: [record],
    };
  }

  private interpolateMissingData(
    records: any[],
    hourTimestamp: number,
    mappings: SparingMapping[]
  ): any[] {
    const TARGET_COUNT = 30;
    const INTERVAL_SECONDS = 2 * 60;
    const startTimeSeconds = Math.floor(hourTimestamp / 1000);
    const result: any[] = [];

    for (let i = 0; i < TARGET_COUNT; i++) {
      const expectedTime = startTimeSeconds + i * INTERVAL_SECONDS;
      const existing = records.find((r) => r.datetime === expectedTime);

      if (existing) {
        result.push(existing);
      } else {
        const interpolated: any = { datetime: expectedTime };

        mappings.forEach((mapping) => {
          const param = mapping.sparingParam;
          const values = records.filter((r) => r[param] !== undefined).map((r) => r[param]);

          if (values.length > 0) {
            const avg = values.reduce((sum, val) => sum + Number(val), 0) / values.length;
            interpolated[param] = Number(avg.toFixed(2));
          } else {
            interpolated[param] = 0;
          }
        });

        result.push(interpolated);
      }
    }

    return result;
  }

  // ============================================================================
  // HTTP REQUEST HELPER
  // ============================================================================
  private async httpRequest(
    url: string,
    method: string,
    body?: any,
    opts?: {
      acceptText?: boolean;
      /** When true with acceptText, return body even for non-2xx (e.g. KLHK HTTP 400 JSON). */
      returnErrorBody?: boolean;
      /** When true, resolve `{ body, httpStatus }` instead of the raw body/JSON. */
      includeHttpStatus?: boolean;
    }
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const urlObj = new URL(url);
      const headers: any = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'LT-IDP/1.0',
      };

      let bodyString = '';
      if (body) {
        bodyString = JSON.stringify(body);
        headers['Content-Length'] = Buffer.byteLength(bodyString);
      }

      const options = {
        hostname: urlObj.hostname,
        port: urlObj.port || 443,
        path: urlObj.pathname + urlObj.search,
        method: method,
        headers: headers,
        timeout: 30000,
      };

      const wrap = (payload: any, httpStatus: number) =>
        opts?.includeHttpStatus ? { body: payload, httpStatus } : payload;

      const req = https.request(options, (res) => {
        let data = '';
        const httpStatus = res.statusCode ?? 0;

        res.on('data', (chunk) => {
          data += chunk.toString();
        });

        res.on('end', () => {
          const is2xx = httpStatus >= 200 && httpStatus < 300;
          if (!is2xx) {
            // Allow SPARING send path to parse KLHK JSON bodies on HTTP 400/422/etc.
            if (opts?.acceptText && opts?.returnErrorBody) {
              resolve(wrap(data, httpStatus));
              return;
            }
            reject(new Error(`HTTP ${httpStatus}: ${data}`));
            return;
          }

          if (opts?.acceptText) {
            resolve(wrap(data, httpStatus));
            return;
          }

          try {
            const parsed = JSON.parse(data);
            resolve(wrap(parsed, httpStatus));
          } catch {
            reject(new Error(`Invalid JSON response: ${data}`));
          }
        });
      });

      req.on('error', (error) => {
        reject(error);
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });

      if (bodyString) {
        req.write(bodyString);
      }

      req.end();
    });
  }

  // ============================================================================
  // DATA SENDING
  // ============================================================================
  private async sendToSparing(endpoint: string, jwtToken: string): Promise<any> {
    try {
      const payload = { token: jwtToken };
      getLogger().info(`📤 Sending data to ${endpoint}...`);
      // Never log full JWT to app logs (fills disk on retries); full token stays in sparing-*.jsonl only
      const jwtPreview =
        jwtToken.length > 48 ? `${jwtToken.slice(0, 24)}…${jwtToken.slice(-12)} (${jwtToken.length} chars)` : jwtToken;
      getLogger().info(`   🔐 JWT Token (sending): ${jwtPreview}`);
      const fileLogger = getLogger();
      try {
        fileLogger.writeToFile(`[SPARING] Endpoint: ${endpoint}\n[SPARING] JWT: ${jwtPreview}\n`);
      } catch {}

      // Capture body even on HTTP 400 so KLHK JSON {"status":false,"desc":...} is handled as API response
      const wrapped = await this.httpRequest(endpoint, 'POST', payload, {
        acceptText: true,
        returnErrorBody: true,
        includeHttpStatus: true,
      });
      const httpStatus = Number(wrapped?.httpStatus) || 0;
      const raw = wrapped?.body;
      let responseData: any;
      try {
        responseData = JSON.parse(raw);
      } catch {
        responseData = { status: false, desc: raw };
      }

      // Log original response body
      const rawPreview = typeof raw === 'string' ? raw.substring(0, 2000) : String(raw);
      getLogger().info(
        `📥 HTTP ${httpStatus} RAW Response Body: ${rawPreview}${
          typeof raw === 'string' && raw.length > 2000 ? '... (truncated)' : ''
        }`
      );
      getLogger().info(`📥 Parsed Response:`, responseData);
      try {
        fileLogger.writeToFile(
          `[SPARING] HTTP ${httpStatus} RAW Response: ${rawPreview}${
            typeof raw === 'string' && raw.length > 2000 ? '... (truncated)' : ''
          }\n`
        );
      } catch {}

      const desc =
        responseData?.desc != null ? String(responseData.desc) : typeof raw === 'string' ? raw : null;
      let status = Boolean(responseData?.status);
      const alreadyAccepted = !Boolean(responseData?.status) && isSparingAlreadyAcceptedResponse(desc);

      // KLHK often returns status:false + "duplikasi / sudah terkirim" when the payload
      // was already stored. Treat as success so queue/scheduler do not resend forever.
      if (!status && alreadyAccepted) {
        getLogger().info(
          `ℹ️  SPARING reports data already stored (treating as success, will not retry): ${desc}`
        );
        status = true;
      }

      // Non-2xx HTTP (e.g. 401/500/502) is never a quiet success unless KLHK duplicate text.
      const httpOk = httpStatus >= 200 && httpStatus < 300;
      if (!httpOk && !alreadyAccepted) {
        status = false;
        getLogger().warn(`⚠️ SPARING HTTP ${httpStatus} (treating as failed unless duplicate acceptance)`);
      }

      return {
        status,
        desc,
        alreadyAccepted,
        httpStatus,
      };
    } catch (error: any) {
      getLogger().error(`❌ Send failed:`, error.message);
      throw new Error(`Send failed: ${error.message}`);
    }
  }

  /** True if this hour/slot was already delivered (config marker, queue sent, or success log). */
  private hasAlreadySent(sendType: 'hourly' | '2min' | 'testing', hourTimestamp: number): boolean {
    const config = this.getSparingConfig();
    if (sendType === 'hourly' && config?.lastHourlySend != null) {
      const lastBucket = Math.floor(config.lastHourlySend / (60 * 60 * 1000)) * (60 * 60 * 1000);
      if (lastBucket === hourTimestamp) return true;
    }
    if (sendType === '2min' && (config as any)?.last2MinSend != null) {
      const last2 = (config as any).last2MinSend as number;
      const lastSlot = last2 - (last2 % (2 * 60 * 1000));
      const thisSlot = hourTimestamp - (hourTimestamp % (2 * 60 * 1000));
      if (lastSlot === thisSlot) return true;
    }

    const queueSent = this.db
      .getDb()
      .prepare(
        `SELECT 1 as ok FROM sparing_queue
         WHERE send_type = ? AND hour_timestamp = ? AND status = 'sent'
         LIMIT 1`
      )
      .get(sendType, hourTimestamp) as { ok?: number } | undefined;
    if (queueSent) return true;

    const logOk = this.db
      .getDb()
      .prepare(
        `SELECT 1 as ok FROM sparing_logs
         WHERE send_type = ? AND hour_timestamp = ? AND status = 'success'
         LIMIT 1`
      )
      .get(sendType, hourTimestamp) as { ok?: number } | undefined;
    return Boolean(logOk);
  }

  /** After a successful delivery, remember the hour/slot so schedulers do not resend. */
  private markSlotSent(sendType: string, hourTimestamp: number): void {
    if (sendType === 'hourly') {
      this.upsertSparingConfig({ lastHourlySend: hourTimestamp });
    } else if (sendType === '2min') {
      this.upsertSparingConfig({ last2MinSend: hourTimestamp } as any);
    }
  }

  /** Close open queue rows for a slot without calling the API again. */
  private markOpenQueueItemsSent(sendType: string, hourTimestamp: number): void {
    const now = Date.now();
    this.db
      .getDb()
      .prepare(
        `UPDATE sparing_queue
         SET status = 'sent', sent_at = ?, error_message = NULL
         WHERE send_type = ? AND hour_timestamp = ? AND status IN ('pending', 'sending', 'failed')`
      )
      .run(now, sendType, hourTimestamp);
  }

  async sendHourlyBatch(hourTimestamp: number): Promise<void> {
    // Validate timestamp
    if (!hourTimestamp || isNaN(hourTimestamp) || hourTimestamp <= 0) {
      throw new Error(`Invalid hour timestamp: ${hourTimestamp}`);
    }

    getLogger().info(`\n🕐 Starting hourly batch send for ${new Date(hourTimestamp).toISOString()}`);

    const config = this.getSparingConfig();
    if (!config || !config.enabled) {
      getLogger().info('⚠️ SPARING is not enabled');
      return;
    }

    if (!config.apiSecret) {
      getLogger().error('❌ API Secret not configured');
      throw new Error('API Secret not configured');
    }

    let hourlyData: SparingHourlyData | null = null;
    let jwtToken: string = '';

    try {
      // Duplicate guard: config marker, successful queue row, or success log for this hour
      if (this.hasAlreadySent('hourly', hourTimestamp)) {
        getLogger().info('⏭️  Skipping hourly send: already sent for this hour');
        return;
      }

      hourlyData = await this.collectHourlyData(hourTimestamp);
      if (!hourlyData) {
        getLogger().info('⚠️ No data to send');
        return;
      }

      getLogger().info(`📦 Prepared ${hourlyData.data.length} records`);

      // Log the JSON used to create the token
      try {
        const pretty = JSON.stringify(hourlyData, null, 2);
        const preview = pretty.length > 4000 ? pretty.substring(0, 4000) + '\n... (truncated)' : pretty;
        getLogger().info(`📝 JSON used to build JWT (hourly):\n${preview}`);
        try {
          const fileLogger = getLogger();
          fileLogger.writeToFile(`[SPARING] Hourly JSON used to build JWT:\n${preview}\n`);
        } catch {}
      } catch {
        // ignore
      }

      jwtToken = this.encryptJWT(hourlyData, config.apiSecret);
      const jwtPreview =
        jwtToken.length > 48 ? `${jwtToken.slice(0, 24)}…${jwtToken.slice(-12)} (${jwtToken.length} chars)` : jwtToken;
      getLogger().info(`🔐 Generated JWT (hourly): ${jwtPreview}`);
      try {
        const fileLogger = getLogger();
        fileLogger.writeToFile(`[SPARING] Generated JWT (hourly): ${jwtPreview}\n`);
      } catch {}

      const startTime = Date.now();
      const { SEND_HOURLY_URL } = this.getApiUrls();
      const response = await this.sendToSparing(SEND_HOURLY_URL, jwtToken);
      const duration = Date.now() - startTime;
      const now = Date.now();

      this.writeSparingLogEntry({
        send_type: 'hourly',
        hour_timestamp: hourTimestamp,
        records_count: hourlyData.data.length,
        status: response.status ? 'success' : 'failed',
        response: JSON.stringify(response),
        duration_ms: duration,
        timestamp: now,
        json: hourlyData,
        token: jwtToken,
      });

      if (response.status) {
        const label = response.alreadyAccepted
          ? `✅ Hourly batch already on KLHK (idempotent success) in ${duration}ms`
          : `✅ Hourly batch sent successfully in ${duration}ms`;
        getLogger().info(label);

        this.markSlotSent('hourly', hourTimestamp);
        this.markOpenQueueItemsSent('hourly', hourTimestamp);

        this.logSend('hourly', hourTimestamp, hourlyData.data.length, 'success', JSON.stringify(response), duration);
      } else {
        getLogger().error(`❌ SPARING API returned error: ${response.desc}`);
        throw new Error(response.desc || 'Unknown error');
      }
    } catch (error: any) {
      getLogger().error(`❌ Hourly batch send failed:`, error.message);

      // Duplicate response sometimes surfaces as thrown text from older paths / proxies
      if (isSparingAlreadyAcceptedResponse(error.message)) {
        this.markSlotSent('hourly', hourTimestamp);
        this.markOpenQueueItemsSent('hourly', hourTimestamp);
        getLogger().info('ℹ️  Hourly send: KLHK already has this hour — marked sent, not queued');
        return;
      }

      if (hourlyData && jwtToken) {
        this.writeSparingLogEntry({
          send_type: 'hourly',
          hour_timestamp: hourTimestamp,
          records_count: hourlyData.data.length,
          status: 'failed',
          response: error?.message || String(error),
          duration_ms: 0,
          timestamp: Date.now(),
          json: hourlyData,
          token: jwtToken,
        });
      }

      await this.addToQueue('hourly', hourTimestamp, error.message);

      this.logSend('hourly', hourTimestamp, 0, 'failed', error.message, 0);
      throw error;
    }
  }

  // ============================================================================
  // QUEUE MANAGEMENT
  // ============================================================================
  /** True when error text looks like a transport/DNS/offline issue (safe to retry after reconnect). */
  private isLikelyTransientNetworkError(message: string): boolean {
    if (!message || typeof message !== 'string') return false;
    const m = message.toLowerCase();
    const hints = [
      'econnrefused',
      'etimedout',
      'enotfound',
      'econnreset',
      'eai_again',
      'enetunreach',
      'ehostunreach',
      'socket hang up',
      'socket hangup',
      'network',
      'getaddrinfo',
      'fetch failed',
      'failed to fetch',
      'read econnreset',
      'write econnreset',
      'epipe',
      'ecanceled',
      'timeout',
      'offline',
      'no internet',
      'enotconnected',
    ];
    return hints.some((h) => m.includes(h));
  }

  /** Quick reachability check to SPARING API host (any HTTP response counts as reachable). */
  private probeHttpOriginReachable(originUrl: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const u = new URL(originUrl);
        const isHttp = u.protocol === 'http:';
        const mod = isHttp ? http : https;
        const port = u.port ? Number(u.port) : isHttp ? 80 : 443;
        const req = mod.request(
          {
            hostname: u.hostname,
            port,
            path: '/',
            method: 'GET',
            timeout: timeoutMs,
            ...(isHttp ? {} : { rejectUnauthorized: true }),
          },
          (res) => {
            res.resume();
            resolve(true);
          }
        );
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.on('error', () => resolve(false));
        req.end();
      } catch {
        resolve(false);
      }
    });
  }

  private async isSparingHostReachable(): Promise<boolean> {
    try {
      const { BASE } = this.getApiUrls();
      const base = BASE.startsWith('http://') || BASE.startsWith('https://') ? BASE : `https://${BASE}`;
      const u = new URL(base);
      const origin = `${u.protocol}//${u.host}`;
      return await this.probeHttpOriginReachable(origin, 8000);
    } catch {
      return false;
    }
  }

  /**
   * Reset permanently failed queue rows so they retry after SPARING host is reachable again.
   * If requeueAllFailed is false, only rows whose error looks like a transient network issue are reset.
   */
  private requeueFailedItemsAfterReconnect(requeueAllFailed: boolean): number {
    const rows = this.db
      .getDb()
      .prepare(`SELECT id, error_message FROM sparing_queue WHERE status = 'failed'`)
      .all() as { id: string; error_message: string | null }[];
    const stmt = this.db
      .getDb()
      .prepare(`UPDATE sparing_queue SET status = 'pending', retry_count = 0, error_message = ? WHERE id = ?`);
    let n = 0;
    for (const row of rows) {
      const ok =
        requeueAllFailed || this.isLikelyTransientNetworkError(row.error_message || '');
      if (ok) {
        stmt.run(null, row.id);
        n++;
      }
    }
    return n;
  }

  private async addToQueue(
    sendType: 'hourly' | '2min' | 'testing',
    hourTimestamp: number,
    errorMessage: string,
    opts?: { quietCollect?: boolean }
  ): Promise<void> {
    try {
      const config = this.getSparingConfig();
      if (!config || !config.apiSecret) return;

      // Do not queue "already stored on KLHK" errors — that would cause endless resends
      if (isSparingAlreadyAcceptedResponse(errorMessage)) {
        this.markSlotSent(sendType, hourTimestamp);
        this.markOpenQueueItemsSent(sendType, hourTimestamp);
        getLogger().info(
          `⏭️  Skip queue: ${sendType} ${new Date(hourTimestamp).toISOString()} already accepted by KLHK`
        );
        return;
      }

      // Do not queue again if this hour/slot was already delivered
      if (this.hasAlreadySent(sendType, hourTimestamp)) {
        getLogger().info(`⏭️  Skip queue: ${sendType} ${new Date(hourTimestamp).toISOString()} already sent`);
        return;
      }

      // One pending/sending/failed row per send_type + hour_timestamp (dedup)
      const existing = this.db
        .getDb()
        .prepare(
          `SELECT id, status FROM sparing_queue
           WHERE send_type = ? AND hour_timestamp = ? AND status IN ('pending', 'sending', 'failed')
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(sendType, hourTimestamp) as { id: string; status: string } | undefined;

      const quiet = Boolean(opts?.quietCollect);
      const payloadData =
        sendType === '2min'
          ? await this.collect2MinData(hourTimestamp, { quiet })
          : await this.collectHourlyData(hourTimestamp, { quiet });
      if (!payloadData) return;

      const jwtToken = this.encryptJWT(payloadData, config.apiSecret);
      const now = Date.now();
      const recordsCount = payloadData.data?.length ?? 0;

      if (existing) {
        this.db
          .getDb()
          .prepare(
            `UPDATE sparing_queue
             SET payload = ?, records_count = ?, status = 'pending', retry_count = 0,
                 last_attempt_at = ?, error_message = ?
             WHERE id = ?`
          )
          .run(jwtToken, recordsCount, now, errorMessage, existing.id);
        getLogger().info(`📥 Updated existing retry queue item: ${existing.id} (was ${existing.status})`);
        return;
      }

      const id = uuidv4();
      this.db
        .getDb()
        .prepare(
          `INSERT INTO sparing_queue 
           (id, send_type, hour_timestamp, payload, records_count, status, retry_count, last_attempt_at, error_message, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, sendType, hourTimestamp, jwtToken, recordsCount, 'pending', 0, now, errorMessage, now);

      getLogger().info(`📥 Added to retry queue: ${id}`);
    } catch (error: any) {
      getLogger().error('Failed to add to queue:', error.message);
    }
  }

  /**
   * Enqueue missed SPARING slots from local historical data (e.g. after multi-day downtime).
   * Hourly: last BACKFILL_LOOKBACK_DAYS. 2-min: last BACKFILL_2MIN_LOOKBACK_HOURS only (volume).
   */
  async backfillMissedSends(): Promise<{ hourly: number; twoMin: number }> {
    const config = this.getSparingConfig();
    const result = { hourly: 0, twoMin: 0 };
    if (!config?.enabled || !config.apiSecret || !config.loggerId) {
      return result;
    }

    const now = Date.now();
    const HOUR_MS = 60 * 60 * 1000;
    const SLOT_MS = 2 * 60 * 1000;
    const previousHour = Math.floor((now - HOUR_MS) / HOUR_MS) * HOUR_MS;
    const reason = 'Backfill: missed send during outage or downtime';

    const hasOpenQueueRow = (sendType: string, hourTimestamp: number): boolean => {
      const row = this.db
        .getDb()
        .prepare(
          `SELECT 1 as ok FROM sparing_queue
           WHERE send_type = ? AND hour_timestamp = ? AND status IN ('pending', 'sending', 'failed')
           LIMIT 1`
        )
        .get(sendType, hourTimestamp) as { ok?: number } | undefined;
      return Boolean(row);
    };

    if (config.sendMode === 'hourly' || config.sendMode === 'both') {
      const start =
        Math.floor((now - SparingService.BACKFILL_LOOKBACK_DAYS * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS;
      for (let ts = start; ts <= previousHour; ts += HOUR_MS) {
        if (this.hasAlreadySent('hourly', ts) || hasOpenQueueRow('hourly', ts)) continue;
        const data = await this.collectHourlyData(ts, { quiet: true });
        if (!data) continue;
        await this.addToQueue('hourly', ts, reason, { quietCollect: true });
        result.hourly += 1;
      }
    }

    if (config.sendMode === '2min' || config.sendMode === 'both') {
      const lookbackStart =
        Math.floor((now - SparingService.BACKFILL_2MIN_LOOKBACK_HOURS * HOUR_MS) / SLOT_MS) * SLOT_MS;
      const previousSlot = Math.floor((now - SLOT_MS) / SLOT_MS) * SLOT_MS;
      for (let ts = lookbackStart; ts <= previousSlot; ts += SLOT_MS) {
        if (this.hasAlreadySent('2min', ts) || hasOpenQueueRow('2min', ts)) continue;
        const data = await this.collect2MinData(ts, { quiet: true });
        if (!data) continue;
        await this.addToQueue('2min', ts, reason, { quietCollect: true });
        result.twoMin += 1;
      }
    }

    if (result.hourly > 0 || result.twoMin > 0) {
      getLogger().info(
        `📦 SPARING backfill queued ${result.hourly} hourly + ${result.twoMin} 2-min slot(s) for resend`
      );
    }
    return result;
  }

  private recordSparingApiResponse(responseBody: string, durationMs: number, sendSucceeded: boolean): void {
    const raw = String(responseBody ?? '');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && 'status' in parsed) {
        getTransmissionTelemetry().recordSparingResponse(
          Boolean(parsed.status),
          parsed.desc != null ? String(parsed.desc) : '',
          durationMs,
          raw
        );
        return;
      }
    } catch {
      // plain-text or non-JSON body (e.g. network errors)
    }

    getTransmissionTelemetry().recordSparingResponse(sendSucceeded, raw || '', durationMs, raw);
  }

  private getQueueEndpoint(sendType: string): string {
    const { SEND_HOURLY_URL, SEND_2MIN_URL, TESTING_URL } = this.getApiUrls();
    if (sendType === '2min') return SEND_2MIN_URL;
    if (sendType === 'testing') return TESTING_URL;
    return SEND_HOURLY_URL;
  }

  private queueSendType(item: any): 'hourly' | '2min' | 'testing' {
    const t = String(item?.send_type || 'hourly');
    if (t === '2min' || t === 'testing') return t;
    return 'hourly';
  }

  /**
   * Persist a Send Logs row for queue-driven sends. The direct hourly/2-min
   * paths already call logSend; queue retries previously did not — so UI showed
   * SENT queue rows with no matching Send Log (e.g. backfill after outage).
   */
  private logQueueSend(
    item: any,
    status: 'success' | 'failed',
    response: string,
    durationMs: number
  ): void {
    const sendType = this.queueSendType(item);
    const recordsCount = Number(item?.records_count) || 0;
    const hourTs = item?.hour_timestamp != null ? Number(item.hour_timestamp) : null;
    this.logSend(sendType, hourTs, recordsCount, status, response, durationMs);
    try {
      this.writeSparingLogEntry({
        send_type: sendType,
        hour_timestamp: hourTs,
        records_count: recordsCount,
        status,
        response,
        duration_ms: durationMs,
        timestamp: Date.now(),
        json: {
          source: 'queue',
          queueId: item?.id,
          priorError: item?.error_message || null,
        },
        token: typeof item?.payload === 'string' ? item.payload : '',
      });
    } catch {
      /* file log is best-effort */
    }
  }

  private async sendOneQueueItem(
    item: any,
    options?: { force?: boolean }
  ): Promise<{ success: boolean; error?: string }> {
    const config = this.getSparingConfig();
    const maxAttempts = config?.retryMaxAttempts || 5;
    const force = options?.force ?? false;

    const startTime = Date.now();

    // Another path may already have delivered this slot (e.g. main send after older queue row)
    if (!force && this.hasAlreadySent(item.send_type, item.hour_timestamp)) {
      const now = Date.now();
      this.db
        .getDb()
        .prepare(`UPDATE sparing_queue SET status = 'sent', sent_at = ?, error_message = NULL WHERE id = ?`)
        .run(now, item.id);
      this.db
        .getDb()
        .prepare(
          `DELETE FROM sparing_queue
           WHERE send_type = ? AND hour_timestamp = ? AND id != ? AND status IN ('pending', 'failed', 'sending')`
        )
        .run(item.send_type, item.hour_timestamp, item.id);
      const skipMsg = JSON.stringify({
        status: true,
        desc: 'Skipped queue send: this hour/slot was already marked sent (no new KLHK call)',
        queueId: item.id,
      });
      // Only add a Send Log if none exists yet for this slot, so users can still audit the queue close-out.
      if (!this.hasSuccessLog(item.send_type, item.hour_timestamp)) {
        this.logQueueSend(item, 'success', skipMsg, Date.now() - startTime);
      }
      getLogger().info(`⏭️  Queue item ${item.id}: slot already sent — marked sent without resending`);
      return { success: true };
    }

    try {
      this.db.getDb().prepare('UPDATE sparing_queue SET status = ? WHERE id = ?').run('sending', item.id);

      const response = await this.sendToSparing(this.getQueueEndpoint(item.send_type), item.payload);
      const durationMs = Date.now() - startTime;
      const responseText = JSON.stringify(response);

      if (response.status) {
        this.db
          .getDb()
          .prepare(
            'UPDATE sparing_queue SET status = ?, sent_at = ?, error_message = NULL, last_attempt_at = ? WHERE id = ?'
          )
          .run('sent', Date.now(), Date.now(), item.id);
        this.markSlotSent(item.send_type, item.hour_timestamp);
        // Drop any duplicate pending/failed rows for the same slot after success
        this.db
          .getDb()
          .prepare(
            `DELETE FROM sparing_queue
             WHERE send_type = ? AND hour_timestamp = ? AND id != ? AND status IN ('pending', 'failed', 'sending')`
          )
          .run(item.send_type, item.hour_timestamp, item.id);
        // logSend (via logQueueSend) also records transmission telemetry
        this.logQueueSend(item, 'success', responseText, durationMs);
        getLogger().info(
          response.alreadyAccepted
            ? `✅ Queue item ${item.id} already on KLHK (idempotent success)`
            : `✅ Queue item ${item.id} sent successfully`
        );
        return { success: true };
      }

      throw new Error(response.desc || 'Unknown error');
    } catch (error: any) {
      const durationMs = Date.now() - startTime;

      // Safety net if duplicate text arrives outside the normal JSON status path
      if (isSparingAlreadyAcceptedResponse(error.message)) {
        this.db
          .getDb()
          .prepare(
            'UPDATE sparing_queue SET status = ?, sent_at = ?, error_message = NULL, last_attempt_at = ? WHERE id = ?'
          )
          .run('sent', Date.now(), Date.now(), item.id);
        this.markSlotSent(item.send_type, item.hour_timestamp);
        this.markOpenQueueItemsSent(item.send_type, item.hour_timestamp);
        const accepted = JSON.stringify({
          status: true,
          desc: error.message || 'Already accepted by KLHK',
          alreadyAccepted: true,
        });
        this.logQueueSend(item, 'success', accepted, durationMs);
        getLogger().info(`✅ Queue item ${item.id} already on KLHK (idempotent success from error text)`);
        return { success: true };
      }

      this.logQueueSend(item, 'failed', error.message || String(error), durationMs);
      const newRetryCount = item.retry_count + 1;
      const newStatus = force ? 'failed' : newRetryCount >= maxAttempts ? 'failed' : 'pending';

      this.db
        .getDb()
        .prepare('UPDATE sparing_queue SET status = ?, retry_count = ?, error_message = ?, last_attempt_at = ? WHERE id = ?')
        .run(newStatus, newRetryCount, error.message, Date.now(), item.id);

      if (!force && newStatus === 'failed') {
        getLogger().error(`❌ Queue item ${item.id} failed permanently after ${maxAttempts} attempts:`, error.message);
      } else if (!force) {
        getLogger().error(`❌ Queue item ${item.id} failed (attempt ${newRetryCount}/${maxAttempts}):`, error.message);
      } else {
        getLogger().error(`❌ Queue item ${item.id} force retry failed:`, error.message);
      }

      return { success: false, error: error.message };
    }
  }

  private hasSuccessLog(sendType: string, hourTimestamp: number): boolean {
    const logOk = this.db
      .getDb()
      .prepare(
        `SELECT 1 as ok FROM sparing_logs
         WHERE send_type = ? AND hour_timestamp = ? AND status = 'success'
         LIMIT 1`
      )
      .get(sendType, hourTimestamp) as { ok?: number } | undefined;
    return Boolean(logOk);
  }

  async processQueue(): Promise<void> {
    const config = this.getSparingConfig();
    const maxAttempts = config?.retryMaxAttempts || 5;

    const reachable = config?.enabled ? await this.isSparingHostReachable() : false;

    // While offline: keep queue intact and do not burn retry_count
    if (!reachable) {
      this.lastHostReachable = false;
      getLogger().info(
        '📴 SPARING host unreachable — skipping queue send (pending items kept, retries not consumed)'
      );
      return;
    }

    const justRecovered = this.lastHostReachable === false;
    const coldStart = this.lastHostReachable === null;
    this.lastHostReachable = true;

    try {
      // After outage or app restart: re-open failed rows (always on cold start / reconnect)
      const requeueAll =
        justRecovered || coldStart || Boolean(config?.retryAllFailedOnReconnect);
      const requeued = this.requeueFailedItemsAfterReconnect(requeueAll);
      if (requeued > 0) {
        getLogger().info(
          justRecovered || coldStart
            ? `📶 SPARING recovery: re-queued ${requeued} failed item(s) after outage/restart`
            : requeueAll
              ? `📶 SPARING host reachable: re-queued ${requeued} failed item(s) (all failures) for retry`
              : `📶 SPARING host reachable: re-queued ${requeued} failed item(s) that look like network outages for retry`
        );
      }

      if (justRecovered || coldStart) {
        const reset = this.db
          .getDb()
          .prepare(`UPDATE sparing_queue SET retry_count = 0 WHERE status = 'pending'`)
          .run();
        if (reset.changes > 0) {
          getLogger().info(`📶 Reset retry_count on ${reset.changes} pending queue item(s) after reconnect/restart`);
        }
      }

      const shouldBackfill =
        justRecovered ||
        coldStart ||
        Date.now() - this.lastBackfillAt >= SparingService.BACKFILL_COOLDOWN_MS;
      if (shouldBackfill) {
        await this.backfillMissedSends();
        this.lastBackfillAt = Date.now();
      }
    } catch (e: any) {
      getLogger().warn('SPARING reconnect / backfill failed:', e?.message);
    }

    const batchLimit = justRecovered || coldStart ? 20 : 10;
    const pending = this.db
      .getDb()
      .prepare(
        `SELECT * FROM sparing_queue 
         WHERE status = 'pending' AND retry_count < ? 
         ORDER BY created_at ASC 
         LIMIT ?`
      )
      .all(maxAttempts, batchLimit) as any[];

    getLogger().info(`🔄 Processing ${pending.length} pending queue items... (max attempts: ${maxAttempts})`);

    for (const item of pending) {
      await this.sendOneQueueItem(item);
    }
  }

  /** Force-reset and immediately resend one queue row (pending, failed, or stuck sending). */
  async retryQueueItem(id: string): Promise<void> {
    const row = this.db.getDb().prepare('SELECT * FROM sparing_queue WHERE id = ?').get(id) as any;
    if (!row) {
      throw new Error('Queue item not found');
    }
    if (row.status === 'sent') {
      throw new Error('Queue item already sent');
    }

    this.db
      .getDb()
      .prepare(
        `UPDATE sparing_queue SET status = 'pending', retry_count = 0, error_message = NULL, last_attempt_at = NULL WHERE id = ?`
      )
      .run(id);

    const refreshed = this.db.getDb().prepare('SELECT * FROM sparing_queue WHERE id = ?').get(id) as any;
    const result = await this.sendOneQueueItem(refreshed, { force: true });
    if (!result.success) {
      throw new Error(result.error || 'Failed to resend queue item');
    }
  }

  /** Force-reset all pending/failed/stuck rows and resend every item to KLHK. */
  async retryAllPendingAndFailed(): Promise<{ requeued: number; sent: number; failed: number }> {
    const reset = this.db
      .getDb()
      .prepare(
        `UPDATE sparing_queue
         SET status = 'pending', retry_count = 0, error_message = NULL, last_attempt_at = NULL
         WHERE status IN ('pending', 'failed', 'sending')`
      )
      .run();

    const requeued = reset.changes;
    getLogger().info(`🔁 Force re-queued ${requeued} SPARING item(s) for resend`);

    let sent = 0;
    let failed = 0;

    while (true) {
      const batch = this.db
        .getDb()
        .prepare(
          `SELECT * FROM sparing_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 10`
        )
        .all() as any[];

      if (batch.length === 0) break;

      for (const item of batch) {
        const result = await this.sendOneQueueItem(item, { force: true });
        if (result.success) sent++;
        else failed++;
      }
    }

    getLogger().info(`🔁 Force retry complete: ${sent} sent, ${failed} failed`);
    return { requeued, sent, failed };
  }

  // Status helpers
  getQueueDepth(): number {
    const row = this.db.getDb().prepare(`SELECT COUNT(*) as cnt FROM sparing_queue WHERE status = 'pending'`).get() as any;
    return row?.cnt || 0;
  }

  /** Remove one queue row. Only pending, failed, or sending items can be deleted. */
  deleteQueueItem(id: string): void {
    const row = this.db.getDb().prepare('SELECT id, status FROM sparing_queue WHERE id = ?').get(id) as
      | { id: string; status: string }
      | undefined;
    if (!row) {
      throw new Error('Queue item not found');
    }
    if (row.status === 'sent') {
      throw new Error('Cannot delete a queue item that was already sent');
    }

    this.db.getDb().prepare('DELETE FROM sparing_queue WHERE id = ?').run(id);
    getLogger().info(`🗑️ Deleted SPARING queue item ${id} (was ${row.status})`);
  }

  /** Remove all pending, failed, and stuck sending rows from the queue. */
  deletePendingAndFailedQueueItems(): { deleted: number } {
    const result = this.db
      .getDb()
      .prepare(`DELETE FROM sparing_queue WHERE status IN ('pending', 'failed', 'sending')`)
      .run();
    const deleted = result.changes;
    getLogger().info(`🗑️ Deleted ${deleted} SPARING queue item(s) (pending/failed/sending)`);
    return { deleted };
  }

  getQueueItems(limit: number = 100): SparingQueue[] {
    const rows = this.db
      .getDb()
      .prepare(
        `SELECT * FROM sparing_queue 
         ORDER BY created_at DESC 
         LIMIT ?`
      )
      .all(limit) as any[];

    return rows.map((row) => ({
      id: row.id,
      sendType: row.send_type,
      hourTimestamp: row.hour_timestamp,
      payload: row.payload,
      recordsCount: row.records_count,
      status: row.status,
      retryCount: row.retry_count,
      lastAttemptAt: row.last_attempt_at,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      sentAt: row.sent_at,
    }));
  }

  getNextRunTimes(): { hourly?: number; twoMin?: number } {
    // Best-effort estimation based on current time and timers
    const now = Date.now();
    const next: any = {};
    if (this.hourlyScheduler) {
      const d = new Date();
      const msUntilNextHour =
        (60 - d.getMinutes()) * 60 * 1000 - d.getSeconds() * 1000 - d.getMilliseconds();
      next.hourly = now + Math.max(msUntilNextHour, 0);
    }
    if (this.twoMinScheduler) {
      const remainder = now % (2 * 60 * 1000);
      next.twoMin = now + ((2 * 60 * 1000) - remainder);
    }
    return next;
  }

  // ============================================================================
  // SPARING LOG FILE (exportable JSONL with json + token)
  // ============================================================================
  private writeSparingLogEntry(entry: {
    send_type: string;
    hour_timestamp: number | null;
    records_count: number;
    status: string;
    response: string;
    duration_ms: number;
    timestamp: number;
    json: any;
    token: string;
  }): void {
    try {
      const line = JSON.stringify({
        send_type: entry.send_type,
        hour_timestamp: entry.hour_timestamp,
        records_count: entry.records_count,
        status: entry.status,
        response: entry.response,
        duration_ms: entry.duration_ms,
        timestamp: entry.timestamp,
        timestamp_iso: new Date(entry.timestamp).toISOString(),
        json: entry.json,
        token: entry.token,
      });
      getLogger().writeSparingLog(line);
    } catch (e: any) {
      getLogger().error('Failed to write SPARING log entry:', e?.message);
    }
  }

  // ============================================================================
  // LOGGING
  // ============================================================================
  private logSend(
    sendType: 'hourly' | '2min' | 'testing',
    hourTimestamp: number | null,
    recordsCount: number,
    status: 'success' | 'failed',
    response: string,
    durationMs: number
  ): void {
    const id = uuidv4();
    const now = Date.now();

    this.db
      .getDb()
      .prepare(
        `INSERT INTO sparing_logs 
         (id, send_type, hour_timestamp, records_count, status, response, duration_ms, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, sendType, hourTimestamp || null, recordsCount, status, response, durationMs, now);

    try {
      getTransmissionTelemetry().recordSparing(status);
      this.recordSparingApiResponse(response, durationMs, status === 'success');
    } catch {
      // ignore telemetry errors
    }

    try {
      this.sendLoggedCallback?.({
        sendType,
        hourTimestamp,
        recordsCount,
        status,
        response,
        durationMs,
      });
    } catch {
      // ignore notifier errors
    }
  }

  getSparingLogs(limit: number = 50): SparingLog[] {
    const rows = this.db.getDb().prepare('SELECT * FROM sparing_logs ORDER BY timestamp DESC LIMIT ?').all(limit) as any[];

    return rows.map((row) => ({
      id: row.id,
      sendType: row.send_type,
      hourTimestamp: row.hour_timestamp,
      recordsCount: row.records_count,
      status: row.status,
      response: row.response,
      durationMs: row.duration_ms,
      timestamp: row.timestamp,
    }));
  }

  // ============================================================================
  // SCHEDULER
  // ============================================================================
  startHourlyScheduler(): void {
    if (this.hourlyScheduler) {
      getLogger().info('⚠️ Hourly scheduler already running');
      return;
    }

    getLogger().info('🕐 Starting SPARING hourly scheduler...');

    const now = new Date();
    const msUntilNextHour =
      (60 - now.getMinutes()) * 60 * 1000 - now.getSeconds() * 1000 - now.getMilliseconds();

    setTimeout(() => {
      this.runHourlyScheduler();
      this.hourlyScheduler = setInterval(() => {
        this.runHourlyScheduler();
      }, 60 * 60 * 1000);
    }, msUntilNextHour);

    // Start retry scheduler with configurable interval
    const config = this.getSparingConfig();
    const retryIntervalMinutes = config?.retryIntervalMinutes || 5; // Default to 5 minutes
    const retryIntervalMs = retryIntervalMinutes * 60 * 1000;
    
    this.retryScheduler = setInterval(() => {
      this.processQueue();
    }, retryIntervalMs);

    // Run recovery soon after start (backfill + drain queue if online)
    setTimeout(() => {
      void this.processQueue().catch((e: any) => {
        getLogger().warn('SPARING startup queue/backfill failed:', e?.message);
      });
    }, 15_000);

    getLogger().info(`✅ Scheduler will run in ${Math.round(msUntilNextHour / 1000 / 60)} minutes`);
    getLogger().info(`✅ Retry scheduler will run every ${retryIntervalMinutes} minutes`);
  }

  startTwoMinScheduler(): void {
    if (this.twoMinScheduler) {
      getLogger().info('⚠️ 2-minute scheduler already running');
      return;
    }

    getLogger().info('⏱️ Starting SPARING 2-minute scheduler...');

    const now = Date.now();
    const remainder = now % (2 * 60 * 1000);
    const msUntilNextSlot = (2 * 60 * 1000) - remainder;

    setTimeout(() => {
      this.runTwoMinScheduler();
      this.twoMinScheduler = setInterval(() => {
        this.runTwoMinScheduler();
      }, 2 * 60 * 1000);
    }, msUntilNextSlot);

    getLogger().info(`✅ 2-minute scheduler will run in ${Math.round(msUntilNextSlot / 1000)} seconds`);
  }

  private async runTwoMinScheduler(): Promise<void> {
    getLogger().info('\n' + '-'.repeat(60));
    getLogger().info('⏱️ SPARING 2-minute Scheduler Triggered');
    getLogger().info('-'.repeat(60));

    const config = this.getSparingConfig();
    if (!config || !config.enabled) {
      getLogger().info('⚠️ SPARING is not enabled, skipping...');
      return;
    }

    if (config.sendMode !== '2min' && config.sendMode !== 'both') {
      getLogger().info('⚠️ 2-minute mode not enabled, skipping...');
      return;
    }

    try {
      // First, retry any failed sends from previous slots
      getLogger().info('🔄 Processing failed queue items before sending new 2-minute data...');
      await this.processQueue();

      // Then, send new 2-minute data for the current slot
      const now = Date.now();
      const slotTimestamp = now - (now % (2 * 60 * 1000));

      await this.send2MinBatch(slotTimestamp);
    } catch (error: any) {
      getLogger().error('❌ 2-minute scheduler failed:', error.message);
    }
  }

  private async runHourlyScheduler(): Promise<void> {
    getLogger().info('\n' + '='.repeat(60));
    getLogger().info('🕐 SPARING Hourly Scheduler Triggered');
    getLogger().info('='.repeat(60));

    const config = this.getSparingConfig();
    if (!config || !config.enabled) {
      getLogger().info('⚠️ SPARING is not enabled, skipping...');
      return;
    }

    if (config.sendMode !== 'hourly' && config.sendMode !== 'both') {
      getLogger().info('⚠️ Hourly mode not enabled, skipping...');
      return;
    }

    try {
      // First, retry any failed sends from previous hours
      getLogger().info('🔄 Processing failed queue items before sending new hourly data...');
      await this.processQueue();

      // Then, send new hourly data for the previous hour
      const now = Date.now();
      const previousHour = now - 60 * 60 * 1000;
      const hourTimestamp = Math.floor(previousHour / (60 * 60 * 1000)) * (60 * 60 * 1000);

      await this.sendHourlyBatch(hourTimestamp);
    } catch (error: any) {
      getLogger().error('❌ Hourly scheduler failed:', error.message);
    }
  }

  stopHourlyScheduler(): void {
    if (this.hourlyScheduler) {
      clearInterval(this.hourlyScheduler);
      this.hourlyScheduler = undefined;
      getLogger().info('🛑 Hourly scheduler stopped');
    }

    if (this.twoMinScheduler) {
      clearInterval(this.twoMinScheduler);
      this.twoMinScheduler = undefined;
      getLogger().info('🛑 2-minute scheduler stopped');
    }

    if (this.retryScheduler) {
      clearInterval(this.retryScheduler);
      this.retryScheduler = undefined;
      getLogger().info('🛑 Retry scheduler stopped');
    }
  }

  async sendNow(hourTimestamp?: number): Promise<void> {
    let timestamp: number;
    if (hourTimestamp) {
      timestamp = hourTimestamp;
    } else {
      // Align to previous hour boundary (like scheduler does)
      const now = Date.now();
      const previousHour = now - 60 * 60 * 1000;
      timestamp = Math.floor(previousHour / (60 * 60 * 1000)) * (60 * 60 * 1000);
    }
    await this.sendHourlyBatch(timestamp);
  }

  async send2MinBatch(slotTimestamp: number): Promise<void> {
    getLogger().info(`\n⏱️ Starting 2-minute send for slot ${new Date(slotTimestamp).toISOString()}`);

    const config = this.getSparingConfig();
    if (!config || !config.enabled) {
      getLogger().info('⚠️ SPARING is not enabled');
      return;
    }

    if (!config.apiSecret) {
      getLogger().error('❌ API Secret not configured');
      throw new Error('API Secret not configured');
    }

    try {
      // Duplicate guard: config marker, successful queue row, or success log for this slot
      if (this.hasAlreadySent('2min', slotTimestamp)) {
        getLogger().info('⏭️  Skipping 2-minute send: already sent for this slot');
        return;
      }

      const twoMinData = await this.collect2MinData(slotTimestamp);
      if (!twoMinData) {
        getLogger().info('⚠️ No data to send for this 2-minute slot');
        return;
      }

      // Log the JSON used to create the token for 2-min send
      try {
        const pretty = JSON.stringify(twoMinData, null, 2);
        const preview = pretty.length > 4000 ? pretty.substring(0, 4000) + '\n... (truncated)' : pretty;
        getLogger().info(`📝 JSON used to build JWT (2-min):\n${preview}`);
        try {
          const fileLogger = getLogger();
          fileLogger.writeToFile(`[SPARING] 2-min JSON used to build JWT:\n${preview}\n`);
        } catch {}
      } catch {
        // ignore
      }

      const jwtToken = this.encryptJWT(twoMinData, config.apiSecret);
      const jwtPreview =
        jwtToken.length > 48 ? `${jwtToken.slice(0, 24)}…${jwtToken.slice(-12)} (${jwtToken.length} chars)` : jwtToken;
      getLogger().info(`🔐 Generated JWT (2-min): ${jwtPreview}`);
      try {
        const fileLogger = getLogger();
        fileLogger.writeToFile(`[SPARING] Generated JWT (2-min): ${jwtPreview}\n`);
      } catch {}

      let response: any;
      const startTime = Date.now();
      try {
        const { SEND_2MIN_URL } = this.getApiUrls();
        response = await this.sendToSparing(SEND_2MIN_URL, jwtToken);
      } catch (sendErr: any) {
        this.writeSparingLogEntry({
          send_type: '2min',
          hour_timestamp: slotTimestamp,
          records_count: twoMinData.data.length,
          status: 'failed',
          response: sendErr?.message || String(sendErr),
          duration_ms: 0,
          timestamp: Date.now(),
          json: twoMinData,
          token: jwtToken,
        });
        throw sendErr;
      }

      const duration = Date.now() - startTime;
      const now = Date.now();

      this.writeSparingLogEntry({
        send_type: '2min',
        hour_timestamp: slotTimestamp,
        records_count: twoMinData.data.length,
        status: response.status ? 'success' : 'failed',
        response: JSON.stringify(response),
        duration_ms: duration,
        timestamp: now,
        json: twoMinData,
        token: jwtToken,
      });

      if (response.status) {
        const label = response.alreadyAccepted
          ? `✅ 2-minute data already on KLHK (idempotent success) in ${duration}ms`
          : `✅ 2-minute data sent successfully in ${duration}ms`;
        getLogger().info(label);

        this.markSlotSent('2min', slotTimestamp);
        this.markOpenQueueItemsSent('2min', slotTimestamp);

        this.logSend('2min', slotTimestamp, twoMinData.data.length, 'success', JSON.stringify(response), duration);
      } else {
        getLogger().error(`❌ SPARING API returned error: ${response.desc}`);
        throw new Error(response.desc || 'Unknown error');
      }
    } catch (error: any) {
      getLogger().error(`❌ 2-minute send failed:`, error.message);

      if (isSparingAlreadyAcceptedResponse(error.message)) {
        this.markSlotSent('2min', slotTimestamp);
        this.markOpenQueueItemsSent('2min', slotTimestamp);
        getLogger().info('ℹ️  2-minute send: KLHK already has this slot — marked sent, not queued');
        return;
      }

      await this.addToQueue('2min', slotTimestamp, error.message);

      this.logSend('2min', slotTimestamp, 0, 'failed', error.message, 0);
      throw error;
    }
  }

  async sendTestData(): Promise<void> {
    // Similar to sendHourlyBatch but for testing
    // Implementation can be added if needed
    throw new Error('Test data sending not yet implemented');
  }
}

