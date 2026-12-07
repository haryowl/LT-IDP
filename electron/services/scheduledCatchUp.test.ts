import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Publisher, RealtimeData } from '../types';

vi.mock('./logger', () => {
  const noop = () => {};
  return { getLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

import { MqttPublisherService } from './mqttPublisher';

const INTERVAL = 60 * 60 * 1000;
const T = 100 * INTERVAL;

function makeScheduledPublisher(): Publisher {
  return {
    id: 'pub-sched',
    name: 'Scheduled MQTT',
    type: 'mqtt',
    enabled: true,
    autoStart: false,
    mode: 'realtime',
    jsonFormat: 'simple',
    mqttBroker: 'localhost',
    mqttPort: 1883,
    mqttTopic: 'test/sched',
    mqttQos: 0,
    bufferSize: 100,
    bufferFlushInterval: 5000,
    retryAttempts: 3,
    retryDelay: 0,
    mappingIds: ['m1'],
    scheduledEnabled: true,
    scheduledInterval: 1,
    scheduledIntervalUnit: 'hours',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeData(value: number, ts: number): RealtimeData {
  return {
    mappingId: 'm1',
    mappingName: 'Temp',
    parameterId: 'p1',
    value,
    unit: 'C',
    timestamp: ts,
    quality: 'good',
  };
}

describe('MqttPublisherService scheduled catch-up', () => {
  let cursor: number | undefined;
  let sent: string[];
  let svc: MqttPublisherService;
  const publisher = makeScheduledPublisher();

  beforeEach(() => {
    cursor = T - INTERVAL; // last successful send ended at previous boundary
    sent = [];

    const db = {
      getClientId: () => 'client-1',
      getPublisherById: () => publisher,
      getParameterMappings: () => [
        { id: 'm1', mappedName: 'Temp', parameterId: 'p1', unit: 'C', sourceType: 'modbus' },
      ],
      getScheduledPublishCursor: () => cursor,
      setScheduledPublishCursor: (id: string, ts: number) => {
        cursor = ts;
      },
      getLatestHistoricalDataInRange: (from: number, to: number) => {
        // One sample in the middle of each completed hour window, value = hour index.
        const mid = from + INTERVAL / 2;
        if (mid >= from && mid < to) {
          const hourIndex = from / INTERVAL;
          return new Map([
            ['m1', { id: `h-${from}`, mappingId: 'm1', timestamp: mid, value: hourIndex, quality: 'good' }],
          ]);
        }
        return new Map();
      },
      getLatestHistoricalDataForMappings: () =>
        // "Live" value that must NOT appear in catch-up / incomplete-window publishes.
        new Map([
          ['m1', { id: 'live', mappingId: 'm1', timestamp: Date.now(), value: 999, quality: 'good' }],
        ]),
      getPendingBufferItemsInWindow: () => [],
      markBufferItemsSentInRange: () => 0,
      enqueueBuffer: vi.fn(),
      trimPendingBufferItems: () => 0,
    };

    svc = new MqttPublisherService(db as any);
    const client = {
      connected: true,
      publish: (_topic: string, payload: string, _o: unknown, cb: (e?: Error) => void) => {
        sent.push(payload);
        cb();
      },
    };
    (svc as any).connections.set(publisher.id, {
      publisher,
      client,
      buffer: [],
      reconnectAttempts: 0,
      maxReconnectAttempts: 5,
      isReconnecting: false,
    });

    vi.spyOn(Date, 'now').mockReturnValue(T + 2 * INTERVAL + 10 * 60 * 1000); // 2h10m after T
  });

  it('replays each missed completed window with that window\'s value, not the live snapshot', async () => {
    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).value).toBe((T - INTERVAL) / INTERVAL);
    expect(cursor).toBe(T);

    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]).value).toBe(T / INTERVAL);
    expect(cursor).toBe(T + INTERVAL);

    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(3);
    expect(JSON.parse(sent[2]).value).toBe((T + INTERVAL) / INTERVAL);
    expect(cursor).toBe(T + 2 * INTERVAL);

    // No more completed owed windows — must NOT send live/current "not pending" data.
    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(3);
    expect(sent.every((p) => JSON.parse(p).value !== 999)).toBe(true);
  });

  it('does not publish the open current interval after catch-up (timer race)', async () => {
    cursor = T + 2 * INTERVAL; // already caught up to latest complete
    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(0);
  });

  it('skips publish while disconnected and leaves the cursor so reconnect can catch up', async () => {
    const connection = (svc as any).connections.get(publisher.id);
    connection.client.connected = false;
    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(0);
    expect(cursor).toBe(T - INTERVAL);

    connection.client.connected = true;
    await (svc as any).performScheduledPublish(publisher.id);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).value).toBe((T - INTERVAL) / INTERVAL);
  });
});
