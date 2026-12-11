import { describe, expect, it, vi } from 'vitest';
import {
  collectScheduledPublishBatch,
  computeScheduledPublishWindow,
  hasScheduledBacklog,
  isCatchUpWindow,
  latestCompleteBoundary,
  shouldUseWindowOnlyForScheduled,
} from './scheduledPublisherHelpers';
import type { Publisher } from '../types';

function makePublisher(mode: Publisher['mode']): Publisher {
  return {
    id: 'pub-1',
    name: 'Test',
    type: 'mqtt',
    enabled: true,
    autoStart: false,
    mode,
    jsonFormat: 'simple',
    mqttBroker: 'localhost',
    mqttPort: 1883,
    mqttTopic: 'test',
    mqttQos: 0,
    bufferSize: 100,
    bufferFlushInterval: 5000,
    retryAttempts: 3,
    retryDelay: 1000,
    mappingIds: ['m1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('collectScheduledPublishBatch', () => {
  const window = { from: 1_000, to: 2_000, bucketTs: 2_000 };

  it('realtime prefers values recorded in the schedule window over the live snapshot', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([
          ['m1', { id: 'h-live', mappingId: 'm1', timestamp: 9000, value: 99, quality: 'good' }],
        ])
      ),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(
        () => new Map([['m1', { id: 'h-win', mappingId: 'm1', timestamp: 1500, value: 42, quality: 'good' }]])
      ),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('realtime'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(42);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });

  it('realtime falls back to the live snapshot when the window is empty (on-time only)', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([
          ['m1', { id: 'h1', mappingId: 'm1', timestamp: 9000, value: 42, quality: 'good' }],
        ])
      ),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(() => new Map()),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('realtime'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(42);
  });

  it('both falls back to snapshot when window is empty', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([
          ['m1', { id: 'h1', mappingId: 'm1', timestamp: 9000, value: 99, quality: 'good' }],
        ])
      ),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(() => new Map()),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('both'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(99);
  });

  it('both uses compact latest-per-mapping from the window when present', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(() =>
        new Map([
          ['m1', { id: 'h2', mappingId: 'm1', timestamp: 1800, value: 7, quality: 'good' }],
        ])
      ),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('both'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(7);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });

  it('buffer returns empty when window has no data (no snapshot fallback)', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(() => new Map()),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('buffer'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(0);
  });

  it('windowOnly never fills a missed window with live snapshot values', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([['m1', { id: 'h-live', mappingId: 'm1', timestamp: 9000, value: 99, quality: 'good' }]])
      ),
      getParameterMappings: vi.fn(() => [{ id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' }]),
      getLatestHistoricalDataInRange: vi.fn(() => new Map()),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;
    const batch = collectScheduledPublishBatch(
      db,
      makePublisher('realtime'),
      'pub-1',
      window,
      ['m1'],
      { windowOnly: true }
    );
    expect(batch).toHaveLength(0);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });
});

describe('computeScheduledPublishWindow (completed windows only)', () => {
  const interval = 60 * 60 * 1000; // 1 hour
  const T = 100 * interval; // aligned boundary
  const dbWithCursor = (cursor: number | undefined) => ({
    getScheduledPublishCursor: () => cursor,
  });

  it('on-time at boundary returns the just-completed window', () => {
    const w = computeScheduledPublishWindow(dbWithCursor(T - interval), 'p', interval, T);
    expect(w).toEqual({ from: T - interval, to: T, bucketTs: T });
  });

  it('accepts a timer that fires a few ms early', () => {
    const w = computeScheduledPublishWindow(dbWithCursor(T - interval), 'p', interval, T - 20);
    expect(w).toEqual({ from: T - interval, to: T, bucketTs: T });
  });

  it('returns null mid-interval when already caught up (no non-pending open window)', () => {
    // This is the bug the user hit: after catch-up, timer/race published [T, T+interval) with live data.
    const w = computeScheduledPublishWindow(dbWithCursor(T), 'p', interval, T + 30 * 60 * 1000);
    expect(w).toBeNull();
    expect(hasScheduledBacklog(dbWithCursor(T), 'p', interval, T + 30 * 60 * 1000)).toBe(false);
  });

  it('returns null just after catch-up when the timer fires late at T+50ms', () => {
    const w = computeScheduledPublishWindow(dbWithCursor(T), 'p', interval, T + 50);
    expect(w).toBeNull();
  });

  it('catch-up after multi-hour outage returns the oldest owed window only', () => {
    const now = T + 3 * interval + 10 * 60 * 1000; // 3h10m after T
    const w = computeScheduledPublishWindow(dbWithCursor(T - interval), 'p', interval, now);
    expect(w).toEqual({ from: T - interval, to: T, bucketTs: T });
    expect(hasScheduledBacklog(dbWithCursor(T - interval), 'p', interval, now)).toBe(true);
  });

  it('advances one window at a time during catch-up', () => {
    const now = T + 3 * interval + 1000;
    expect(computeScheduledPublishWindow(dbWithCursor(T), 'p', interval, now)).toEqual({
      from: T,
      to: T + interval,
      bucketTs: T + interval,
    });
    expect(computeScheduledPublishWindow(dbWithCursor(T + 2 * interval), 'p', interval, now)).toEqual({
      from: T + 2 * interval,
      to: T + 3 * interval,
      bucketTs: T + 3 * interval,
    });
    expect(computeScheduledPublishWindow(dbWithCursor(T + 3 * interval), 'p', interval, now)).toBeNull();
  });

  it('with no cursor, only the newest complete window is owed', () => {
    const now = T + 10 * 60 * 1000;
    const w = computeScheduledPublishWindow(dbWithCursor(undefined), 'p', interval, now);
    expect(w).toEqual({ from: T - interval, to: T, bucketTs: T });
  });

  it('latestCompleteBoundary applies grace only near the next boundary', () => {
    expect(latestCompleteBoundary(interval, T + 1000)).toBe(T);
    expect(latestCompleteBoundary(interval, T - 20)).toBe(T);
    expect(latestCompleteBoundary(interval, T - 500)).toBe(T - interval);
  });
});

describe('scheduled catch-up helpers', () => {
  const interval = 5 * 60 * 1000;
  const boundary = 100 * interval;

  it('treats the newest complete window as catch-up once we are past its end', () => {
    const now = boundary + 1000;
    expect(isCatchUpWindow({ to: boundary }, interval, now)).toBe(true);
    expect(shouldUseWindowOnlyForScheduled({ to: boundary }, interval, now)).toBe(true);
  });

  it('does not force window-only on an exact on-time boundary tick', () => {
    expect(isCatchUpWindow({ to: boundary }, interval, boundary)).toBe(false);
    expect(shouldUseWindowOnlyForScheduled({ to: boundary }, interval, boundary)).toBe(false);
  });
});
