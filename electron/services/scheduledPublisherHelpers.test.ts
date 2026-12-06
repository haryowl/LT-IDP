import { describe, expect, it, vi } from 'vitest';
import {
  collectScheduledPublishBatch,
  hasScheduledBacklog,
  isCatchUpWindow,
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
    expect(batch[0].timestamp).toBe(2000);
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
          [
            'm1',
            { id: 'h1', mappingId: 'm1', timestamp: 9000, value: 99, quality: 'good' },
          ],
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
          [
            'm1',
            { id: 'h2', mappingId: 'm1', timestamp: 1800, value: 7, quality: 'good' },
          ],
        ])
      ),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('both'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(7);
    expect(batch[0].timestamp).toBe(2000);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });

  it('both falls back to snapshot if window query throws', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([
          [
            'm1',
            { id: 'h1', mappingId: 'm1', timestamp: 9000, value: 11, quality: 'good' },
          ],
        ])
      ),
      getParameterMappings: vi.fn(() => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' },
      ]),
      getLatestHistoricalDataInRange: vi.fn(() => {
        throw new Error('db busy');
      }),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;

    const batch = collectScheduledPublishBatch(db, makePublisher('both'), 'pub-1', window, ['m1']);
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(11);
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
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });
});

describe('scheduled catch-up helpers', () => {
  const interval = 5 * 60 * 1000;
  const boundary = 100 * interval;
  const dbWithCursor = (cursor: number | undefined) => ({ getScheduledPublishCursor: () => cursor });

  it('has no backlog without a cursor', () => {
    expect(hasScheduledBacklog(dbWithCursor(undefined), 'p', interval, boundary + 1000)).toBe(false);
  });

  it('has no backlog when the newest complete window was already sent', () => {
    expect(hasScheduledBacklog(dbWithCursor(boundary), 'p', interval, boundary + 1000)).toBe(false);
  });

  it('has backlog when the newest complete window was not sent yet', () => {
    expect(hasScheduledBacklog(dbWithCursor(boundary - interval), 'p', interval, boundary + 1000)).toBe(true);
  });

  it('has backlog after a multi-window outage', () => {
    expect(hasScheduledBacklog(dbWithCursor(boundary - 6 * interval), 'p', interval, boundary + 1000)).toBe(true);
  });

  it('treats the newest complete window as catch-up once we are past its end', () => {
    const now = boundary + 1000;
    // Previously this returned false and the last missed hour was filled with live/realtime data.
    expect(isCatchUpWindow({ to: boundary }, interval, now)).toBe(true);
    expect(isCatchUpWindow({ to: boundary - interval }, interval, now)).toBe(true);
  });

  it('does not treat an on-time boundary tick as catch-up', () => {
    expect(isCatchUpWindow({ to: boundary }, interval, boundary)).toBe(false);
  });

  it('forces window-only for the newest missed boundary while backlog remains', () => {
    const now = boundary + 1000;
    const db = dbWithCursor(boundary - interval);
    // Publishing [boundary-interval, boundary) while still behind — must not use live snapshot.
    expect(
      shouldUseWindowOnlyForScheduled(db, 'p', { to: boundary }, interval, now)
    ).toBe(true);
  });

  it('windowOnly builds realtime mode from the window and never falls back to live', () => {
    const db = {
      getLatestHistoricalDataForMappings: vi.fn(() =>
        new Map([['m1', { id: 'h-live', mappingId: 'm1', timestamp: 9000, value: 99, quality: 'good' }]])
      ),
      getParameterMappings: vi.fn(() => [{ id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C' }]),
      getLatestHistoricalDataInRange: vi.fn(
        () => new Map([['m1', { id: 'h', mappingId: 'm1', timestamp: 1500, value: 5, quality: 'good' }]])
      ),
      getPendingBufferItemsInWindow: vi.fn(() => []),
    } as any;
    const batch = collectScheduledPublishBatch(
      db,
      makePublisher('realtime'),
      'pub-1',
      { from: 1_000, to: 2_000, bucketTs: 2_000 },
      ['m1'],
      { windowOnly: true }
    );
    expect(batch).toHaveLength(1);
    expect(batch[0].value).toBe(5);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });

  it('windowOnly returns empty for realtime when the missed window had no samples (no live fill)', () => {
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
      { from: 1_000, to: 2_000, bucketTs: 2_000 },
      ['m1'],
      { windowOnly: true }
    );
    expect(batch).toHaveLength(0);
    expect(db.getLatestHistoricalDataForMappings).not.toHaveBeenCalled();
  });
});
