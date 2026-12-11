import type { DatabaseService } from './database';
import type { Publisher, RealtimeData } from '../types';

export function isScheduledPublishingEnabled(publisher: Publisher | undefined | null): boolean {
  return !!(
    publisher?.scheduledEnabled &&
    publisher.scheduledInterval &&
    publisher.scheduledInterval > 0 &&
    publisher.scheduledIntervalUnit
  );
}

/** How often a running publisher retries its pending offline queue / scheduled backlog. */
export const QUEUE_DRAIN_INTERVAL_MS = 15_000;

/** Per-publisher cap on pending offline rows; the oldest rows are dropped beyond this. */
export const MAX_PENDING_QUEUE_ITEMS = 50_000;

/** Pause between catch-up windows so a long outage does not flood the broker/endpoint. */
export const SCHEDULED_CATCHUP_DELAY_MS = 250;

/**
 * Timers often fire a few ms early. Treat "almost at the next boundary" as that boundary so an
 * on-time tick is not skipped, without opening the door to mid-interval publishes.
 */
export const SCHEDULED_BOUNDARY_GRACE_MS = 100;

/** Clear setTimeout (initial delay) and setInterval (recurring tick) from the same handle slot. */
export function clearScheduledPublisherTimer(timer?: NodeJS.Timeout): void {
  if (timer === undefined) return;
  clearTimeout(timer);
  clearInterval(timer);
}

export function clearPublisherFlushTimer(flushTimer?: NodeJS.Timeout): void {
  if (flushTimer === undefined) return;
  clearInterval(flushTimer);
}

export interface PublisherTimerHandles {
  flushTimer?: NodeJS.Timeout;
  scheduledTimer?: NodeJS.Timeout;
}

/**
 * Exactly one delivery cadence: scheduled interval OR buffer flush interval, never both.
 * Call after connect, start, or refresh when publisher settings change.
 * Pass `preserveExisting: true` on MQTT reconnect so hourly timers are not reset
 * (resetting on every flap skips the hour boundary and stops publishes).
 */
export function syncPublisherDeliveryTimers(
  handles: PublisherTimerHandles,
  publisher: Publisher,
  callbacks: { onFlush: () => void; onScheduledTick: () => void },
  options?: { preserveExisting?: boolean }
): 'scheduled' | 'buffer_flush' | 'none' {
  const wantScheduled = isScheduledPublishingEnabled(publisher);
  if (options?.preserveExisting && wantScheduled && handles.scheduledTimer) {
    clearPublisherFlushTimer(handles.flushTimer);
    handles.flushTimer = undefined;
    return 'scheduled';
  }

  clearPublisherFlushTimer(handles.flushTimer);
  handles.flushTimer = undefined;
  clearScheduledPublisherTimer(handles.scheduledTimer);
  handles.scheduledTimer = undefined;

  if (wantScheduled) {
    const intervalMs = getScheduledIntervalMs(publisher.scheduledInterval, publisher.scheduledIntervalUnit);
    if (!intervalMs) {
      return 'none';
    }
    const delayMs = msUntilNextScheduledBoundary(intervalMs);
    const run = () => callbacks.onScheduledTick();
    handles.scheduledTimer = setTimeout(() => {
      run();
      handles.scheduledTimer = setInterval(run, intervalMs) as unknown as NodeJS.Timeout;
    }, delayMs) as unknown as NodeJS.Timeout;
    return 'scheduled';
  }

  if ((publisher.mode === 'buffer' || publisher.mode === 'both') && publisher.bufferFlushInterval) {
    handles.flushTimer = setInterval(() => callbacks.onFlush(), publisher.bufferFlushInterval);
    return 'buffer_flush';
  }

  return 'none';
}

export function getScheduledIntervalMs(
  interval?: number,
  unit?: 'seconds' | 'minutes' | 'hours'
): number | null {
  if (!interval || interval <= 0 || !unit) return null;
  switch (unit) {
    case 'seconds':
      return interval * 1000;
    case 'minutes':
      return interval * 60 * 1000;
    case 'hours':
      return interval * 60 * 60 * 1000;
    default:
      return null;
  }
}

/**
 * Latest schedule boundary that is fully closed (end of the newest complete window).
 * A small grace accepts timers that fire a few ms early so on-time ticks are not skipped.
 */
export function latestCompleteBoundary(
  intervalMs: number,
  now: number = Date.now(),
  graceMs: number = SCHEDULED_BOUNDARY_GRACE_MS
): number {
  if (intervalMs <= 0) return 0;
  const floored = Math.floor(now / intervalMs) * intervalMs;
  const next = floored + intervalMs;
  if (now + Math.max(0, graceMs) >= next) {
    return next;
  }
  return floored;
}

/**
 * Next owed completed window [from, to), or null when nothing should be published yet.
 *
 * Critical: never returns a window with `to` past the latest complete boundary. That was the
 * bug that transmitted "current/not-pending" scheduled data (live snapshot for the open interval)
 * right after catch-up when the timer fired mid-interval.
 */
export function computeScheduledPublishWindow(
  db: Pick<DatabaseService, 'getScheduledPublishCursor'>,
  publisherId: string,
  intervalMs: number,
  now: number = Date.now()
): { from: number; to: number; bucketTs: number } | null {
  if (intervalMs <= 0) return null;
  const latestComplete = latestCompleteBoundary(intervalMs, now);
  if (latestComplete < intervalMs) return null;

  const cursor = db.getScheduledPublishCursor(publisherId);
  // No cursor yet: only the newest complete window is owed (avoid replaying unbounded history).
  const from = cursor !== undefined ? cursor : latestComplete - intervalMs;
  const to = from + intervalMs;

  // Caught up, or mid-interval with nothing completed beyond the cursor.
  if (to > latestComplete) {
    return null;
  }
  // Guard against a corrupted cursor ahead of "now".
  if (from >= latestComplete) {
    return null;
  }

  return { from, to, bucketTs: to };
}

/**
 * True when at least one completed schedule window is still unsent.
 * With no cursor, the newest complete window is treated as owed once.
 */
export function hasScheduledBacklog(
  db: Pick<DatabaseService, 'getScheduledPublishCursor'>,
  publisherId: string,
  intervalMs: number,
  now: number = Date.now()
): boolean {
  if (intervalMs <= 0) return false;
  return computeScheduledPublishWindow(db, publisherId, intervalMs, now) !== null;
}

/**
 * A completed window being published after its end must use data recorded inside that window
 * (no live snapshot fill). On-time ticks at the exact boundary keep snapshot fallback when the
 * window has no samples.
 */
export function isCatchUpWindow(window: { to: number }, intervalMs: number, now: number = Date.now()): boolean {
  if (intervalMs <= 0) return false;
  const latestComplete = latestCompleteBoundary(intervalMs, now);
  return window.to <= latestComplete && now > window.to;
}

/**
 * Whether this scheduled tick must not fall back to a live global snapshot.
 * Based only on how late the window is — not on backlog — so on-time ticks can still use
 * empty-window snapshot fallback, while every delayed/catch-up window stays window-only.
 */
export function shouldUseWindowOnlyForScheduled(
  window: { to: number },
  intervalMs: number,
  now: number = Date.now()
): boolean {
  return isCatchUpWindow(window, intervalMs, now);
}

/** Delay until the next epoch-aligned boundary (e.g. next 5-minute mark). */
export function msUntilNextScheduledBoundary(intervalMs: number): number {
  const now = Date.now();
  const next = Math.ceil(now / intervalMs) * intervalMs;
  const delay = next - now;
  return delay <= 0 ? intervalMs : delay;
}

function rowToRealtimeData(
  row: { mappingId: string; value: unknown; quality: string; timestamp?: number },
  mapping: { mappedName: string; parameterId?: string; unit?: string },
  timestamp: number
): RealtimeData {
  return {
    mappingId: row.mappingId,
    mappingName: mapping.mappedName,
    parameterId: mapping.parameterId,
    value: row.value,
    unit: mapping.unit,
    timestamp,
    quality: row.quality as RealtimeData['quality'],
  };
}

function buildSnapshotBatch(
  db: DatabaseService,
  effectiveMappingIds: string[],
  bucketTs: number
): RealtimeData[] {
  const latestByMapping = db.getLatestHistoricalDataForMappings(effectiveMappingIds);
  if (latestByMapping.size === 0) return [];

  const mappings = db.getParameterMappings();
  const mappingById = new Map(mappings.map((m) => [m.id, m]));
  const batch: RealtimeData[] = [];

  for (const [mappingId, row] of latestByMapping.entries()) {
    const m = mappingById.get(mappingId);
    if (!m) continue;
    batch.push(rowToRealtimeData(row, m, bucketTs));
  }
  batch.sort((a, b) => a.mappingName.localeCompare(b.mappingName));
  return batch;
}

/**
 * Compact window batch: latest value per mapping inside [from, to).
 * Full raw sample dumps break MQTT/custom templates when devices poll frequently;
 * scheduled sends must stay snapshot-shaped like realtime mode.
 */
function buildWindowBatch(
  db: DatabaseService,
  publisher: Publisher,
  publisherId: string,
  from: number,
  to: number,
  bucketTs: number,
  effectiveMappingIds: string[]
): RealtimeData[] {
  const latestInWindow = db.getLatestHistoricalDataInRange(from, to, effectiveMappingIds);
  const bufferItems = db.getPendingBufferItemsInWindow(publisherId, from, to, 5000);
  const mappings = db.getParameterMappings();
  const mappingById = new Map(mappings.map((m) => [m.id, m]));
  const latestByMapping = new Map<string, RealtimeData>();

  for (const [mappingId, row] of latestInWindow.entries()) {
    const mapping = mappingById.get(mappingId);
    if (!mapping) continue;
    latestByMapping.set(mappingId, rowToRealtimeData(row, mapping, bucketTs));
  }
  for (const item of bufferItems) {
    const d = item.data as RealtimeData;
    if (!d?.mappingId) continue;
    if (publisher.mappingIds.length > 0 && !publisher.mappingIds.includes(d.mappingId)) continue;
    latestByMapping.set(d.mappingId, {
      ...d,
      timestamp: bucketTs,
    });
  }

  return Array.from(latestByMapping.values()).sort((a, b) =>
    a.mappingName.localeCompare(b.mappingName)
  );
}

/**
 * One batch per scheduled tick, according to publisher mode:
 * - realtime: latest value per mapping inside the schedule window; global snapshot only if
 *   the window is empty and this is not a catch-up (so outages still republish pending interval data)
 * - buffer: latest value per mapping inside the schedule window (no snapshot fallback)
 * - both: window latest-per-mapping if any, otherwise global snapshot (unless windowOnly)
 *
 * Window collection is isolated so a bad/slow history query cannot block the
 * snapshot fallback used by mode "both" / on-time "realtime".
 *
 * `windowOnly` (catch-up after an outage) builds every mode from data recorded inside the window,
 * so missed intervals are never filled with the current live value.
 */
export function collectScheduledPublishBatch(
  db: DatabaseService,
  publisher: Publisher,
  publisherId: string,
  window: { from: number; to: number; bucketTs: number },
  effectiveMappingIds: string[],
  options?: { windowOnly?: boolean }
): RealtimeData[] {
  const mode = (publisher.mode || 'realtime').toLowerCase();
  const { from, to, bucketTs } = window;
  const windowOnly = !!options?.windowOnly;

  let windowBatch: RealtimeData[] = [];
  try {
    windowBatch = buildWindowBatch(db, publisher, publisherId, from, to, bucketTs, effectiveMappingIds);
  } catch {
    windowBatch = [];
  }

  // Catch-up / late windows: never substitute live values for a missed interval.
  if (windowOnly) {
    return windowBatch;
  }

  if (mode === 'buffer') {
    return windowBatch;
  }

  // realtime and both: prefer what was recorded in this interval (covers reconnect inside one window).
  if (windowBatch.length > 0) return windowBatch;
  return buildSnapshotBatch(db, effectiveMappingIds, bucketTs);
}
