import type { DatabaseService } from './database';
import { getLogger } from './logger';

const DAY_MS = 86_400_000;
/** Rows per DELETE so the event loop can serve HTTP between batches. */
const HISTORICAL_BATCH = 5_000;
/** Max batches per scheduled run (cap worst-case CPU). */
const HISTORICAL_MAX_BATCHES = 200;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Scheduled retention: optional max age for historical rows and exports, plus
 * routine app/sparing log cleanup, plus emergency pruning when the host volume
 * reports low free space.
 *
 * Historical deletes are batched and yield to the event loop so HTTP/WebSocket
 * stay responsive on large field databases.
 */
export async function runScheduledDataRetention(db: DatabaseService): Promise<void> {
  const log = getLogger();
  try {
    const retentionDays = parseInt(db.getSystemConfig('data:retentionDays') || '0', 10);
    if (retentionDays > 0) {
      const cutoff = Date.now() - retentionDays * DAY_MS;
      let total = 0;
      for (let i = 0; i < HISTORICAL_MAX_BATCHES; i++) {
        const r = db.pruneHistoricalDataBeforeTimestampBatch(cutoff, HISTORICAL_BATCH);
        total += r.deleted;
        if (r.deleted === 0) break;
        await yieldEventLoop();
      }
      if (total > 0) {
        log.info(`[data retention] Pruned ${total} historical row(s) older than ${retentionDays} day(s)`);
      }
    }

    const exportDays = parseInt(db.getSystemConfig('data:exportRetentionDays') || '30', 10);
    if (exportDays > 0) {
      const ec = Date.now() - exportDays * DAY_MS;
      const er = db.pruneExportFilesOlderThan(ec);
      if (er.deletedFiles > 0) {
        log.info(
          `[data retention] Removed ${er.deletedFiles} export file(s) older than ${exportDays} day(s), freed ${formatBytes(er.freedBytes)}`
        );
      }
    }

    // Routine log retention (default 14 days) — prevents ~/.config/ClientAPP/logs from growing unboundedly
    const logRetentionDays = parseInt(db.getSystemConfig('data:logRetentionDays') || '14', 10);
    if (logRetentionDays > 0) {
      const lc = Date.now() - logRetentionDays * DAY_MS;
      const lr = log.deleteRotatedLogFilesOlderThan(lc);
      if (lr.deletedFiles > 0) {
        log.info(
          `[data retention] Removed ${lr.deletedFiles} rotated log file(s) older than ${logRetentionDays} day(s), freed ${formatBytes(lr.freedBytes)}`
        );
      }
    }

    // Optional total size cap for rotated logs (default 2048 MB; 0 = disabled)
    const logMaxMb = parseInt(db.getSystemConfig('data:logMaxTotalMb') || '2048', 10);
    if (logMaxMb > 0) {
      const cap = logMaxMb * 1024 * 1024;
      const sr = log.deleteOldestRotatedLogsUntilUnderBytes(cap);
      if (sr.deletedFiles > 0) {
        log.info(
          `[data retention] Log size cap ${logMaxMb} MB: removed ${sr.deletedFiles} oldest log file(s), freed ${formatBytes(sr.freedBytes)}`
        );
      }
    }

    // SPARING SQLite send logs (response text); default 30 days
    const sparingLogDays = parseInt(db.getSystemConfig('data:sparingLogRetentionDays') || '30', 10);
    if (sparingLogDays > 0) {
      const sc = Date.now() - sparingLogDays * DAY_MS;
      const sr = db.pruneSparingLogsBeforeTimestamp(sc);
      if (sr.deleted > 0) {
        log.info(`[data retention] Pruned ${sr.deleted} SPARING log row(s) older than ${sparingLogDays} day(s)`);
      }
    }

    // Completed SPARING queue rows; default 7 days
    const sparingQueueDays = parseInt(db.getSystemConfig('data:sparingQueueRetentionDays') || '7', 10);
    if (sparingQueueDays > 0) {
      const qc = Date.now() - sparingQueueDays * DAY_MS;
      const qr = db.pruneSparingQueueSentBeforeTimestamp(qc);
      if (qr.deleted > 0) {
        log.info(`[data retention] Pruned ${qr.deleted} sent SPARING queue row(s) older than ${sparingQueueDays} day(s)`);
      }
    }

    // Publisher buffer leftovers (sent/failed); default 7 days
    const bufferDays = parseInt(db.getSystemConfig('data:bufferRetentionDays') || '7', 10);
    if (bufferDays > 0) {
      const bc = Date.now() - bufferDays * DAY_MS;
      const br = db.pruneBufferQueueBeforeTimestamp(bc);
      if (br.deleted > 0) {
        log.info(`[data retention] Pruned ${br.deleted} buffer_queue row(s) older than ${bufferDays} day(s)`);
      }
    }

    const summary = db.getDataStorageSummary();
    const auto = (db.getSystemConfig('data:lowDiskAutoPurge') || '1') === '1';
    const threshold = parseFloat(db.getSystemConfig('data:lowDiskFreePctThreshold') || '5');
    if (auto && summary.disk && summary.disk.freePercent <= threshold) {
      const keepDays = Math.max(1, parseInt(db.getSystemConfig('data:lowDiskEmergencyKeepDays') || '14', 10));
      const emerg = Date.now() - keepDays * DAY_MS;
      let emergDeleted = 0;
      for (let i = 0; i < HISTORICAL_MAX_BATCHES; i++) {
        const r2 = db.pruneHistoricalDataBeforeTimestampBatch(emerg, HISTORICAL_BATCH);
        emergDeleted += r2.deleted;
        if (r2.deleted === 0) break;
        await yieldEventLoop();
      }
      if (emergDeleted > 0) {
        log.warn(
          `[data retention] Low disk (${summary.disk.freePercent.toFixed(1)}% free under ${summary.disk.path}): removed ${emergDeleted} historical row(s); keeping about the last ${keepDays} day(s)`
        );
      }
      const lr = log.deleteRotatedLogFilesOlderThan(emerg);
      if (lr.deletedFiles > 0) {
        log.warn(`[data retention] Low disk: removed ${lr.deletedFiles} log file(s), freed ${formatBytes(lr.freedBytes)}`);
      }
      const er2 = db.pruneExportFilesOlderThan(emerg);
      if (er2.deletedFiles > 0) {
        log.warn(`[data retention] Low disk: removed ${er2.deletedFiles} export file(s)`);
      }
    }

    db.setSystemConfig('data:lastRetentionRunAt', String(Date.now()));
  } catch (e: unknown) {
    log.error('[data retention] Scheduled run failed:', e instanceof Error ? e.message : String(e));
  }
}
