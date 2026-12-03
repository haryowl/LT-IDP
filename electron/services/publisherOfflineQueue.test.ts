import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Publisher, RealtimeData } from '../types';

vi.mock('./logger', () => {
  const noop = () => {};
  return { getLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

import { MqttPublisherService } from './mqttPublisher';
import { HttpClientService } from './httpClient';

type QueueItem = {
  id: string;
  publisherId: string;
  data: RealtimeData;
  timestamp: number;
  attempts: number;
  status: 'pending' | 'failed' | 'sent';
};

function makePublisher(type: 'mqtt' | 'http', mode: Publisher['mode'] = 'realtime'): Publisher {
  return {
    id: 'pub-1',
    name: 'Test publisher',
    type,
    enabled: true,
    autoStart: false,
    mode,
    jsonFormat: 'simple',
    mqttBroker: 'localhost',
    mqttPort: 1883,
    mqttTopic: 'test/topic',
    mqttQos: 0,
    httpUrl: 'http://localhost/ingest',
    httpMethod: 'POST',
    bufferSize: 100,
    bufferFlushInterval: 5000,
    retryAttempts: 3,
    retryDelay: 0,
    mappingIds: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeData(n: number): RealtimeData {
  return {
    mappingId: `m${n}`,
    mappingName: `Mapping ${n}`,
    value: n,
    timestamp: 1_000 + n,
    quality: 'good',
  } as RealtimeData;
}

/** In-memory stand-in for the buffer_queue methods the publishers use. */
function makeFakeDb() {
  const rows: QueueItem[] = [];
  let nextId = 1;
  return {
    rows,
    getClientId: () => 'client-1',
    getPublisherById: vi.fn(),
    enqueueBuffer: vi.fn((item: Omit<QueueItem, 'id'>) => {
      rows.push({ ...item, id: `q${nextId++}` });
    }),
    getPendingBufferItems: vi.fn((publisherId: string, limit: number) =>
      rows
        .filter((r) => r.publisherId === publisherId && r.status === 'pending')
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(0, limit)
    ),
    deleteBufferItem: vi.fn((id: string) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    }),
    updateBufferItemStatus: vi.fn((id: string, status: QueueItem['status'], attempts: number) => {
      const row = rows.find((r) => r.id === id);
      if (row) {
        row.status = status;
        row.attempts = attempts;
      }
    }),
    trimPendingBufferItems: vi.fn(() => 0),
    getScheduledPublishCursor: vi.fn(() => undefined),
  };
}

function seedQueue(db: ReturnType<typeof makeFakeDb>, count: number) {
  for (let i = 1; i <= count; i++) {
    db.enqueueBuffer({
      publisherId: 'pub-1',
      data: makeData(i),
      timestamp: 5_000 + i,
      attempts: 0,
      status: 'pending',
    });
  }
  db.enqueueBuffer.mockClear();
}

function addMqttConnection(svc: MqttPublisherService, publisher: Publisher, client: any) {
  (svc as any).connections.set(publisher.id, {
    publisher,
    client,
    buffer: [],
    reconnectAttempts: 0,
    maxReconnectAttempts: 5,
    isReconnecting: false,
  });
}

function makeMqttClient(opts: { connected: boolean; failPublish?: boolean }) {
  const client: any = {
    connected: opts.connected,
    sent: [] as string[],
    publish: vi.fn((_topic: string, payload: string, _o: unknown, cb: (e?: Error) => void) => {
      if (opts.failPublish) {
        cb(new Error('publish failed'));
        return;
      }
      client.sent.push(payload);
      cb();
    }),
  };
  return client;
}

describe('MqttPublisherService offline queue', () => {
  let db: ReturnType<typeof makeFakeDb>;
  let svc: MqttPublisherService;
  const publisher = makePublisher('mqtt');

  beforeEach(() => {
    db = makeFakeDb();
    svc = new MqttPublisherService(db as any);
  });

  it('queues a realtime reading when the broker is unreachable instead of dropping it', async () => {
    addMqttConnection(svc, publisher, makeMqttClient({ connected: false }));

    await expect(svc.publish(publisher.id, makeData(1))).resolves.toBeUndefined();

    expect(db.enqueueBuffer).toHaveBeenCalledTimes(1);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].data.mappingId).toBe('m1');
  });

  it('does not queue a reading twice in mode "both" when the realtime send fails', async () => {
    const both = makePublisher('mqtt', 'both');
    addMqttConnection(svc, both, makeMqttClient({ connected: false }));

    await svc.publish(both.id, makeData(1));

    expect(db.rows).toHaveLength(1);
    expect((svc as any).connections.get(both.id).buffer).toHaveLength(0);
  });

  it('sends the whole backlog (more than one page) once the broker is back', async () => {
    const client = makeMqttClient({ connected: true });
    addMqttConnection(svc, publisher, client);
    seedQueue(db, 1200);

    await (svc as any).processBufferQueue(publisher.id);

    expect(client.sent).toHaveLength(1200);
    expect(db.rows).toHaveLength(0);
  });

  it('keeps queued items pending and burns no attempts while the broker is down', async () => {
    addMqttConnection(svc, publisher, makeMqttClient({ connected: false }));
    seedQueue(db, 5);

    await (svc as any).processBufferQueue(publisher.id);
    await (svc as any).processBufferQueue(publisher.id);

    expect(db.updateBufferItemStatus).not.toHaveBeenCalled();
    expect(db.rows.every((r) => r.status === 'pending' && r.attempts === 0)).toBe(true);
    expect(db.rows).toHaveLength(5);
  });

  it('stops without marking items failed when the link drops mid-drain', async () => {
    const client = makeMqttClient({ connected: true });
    client.publish.mockImplementation((_t: string, payload: string, _o: unknown, cb: (e?: Error) => void) => {
      client.sent.push(payload);
      if (client.sent.length === 2) client.connected = false;
      cb();
    });
    addMqttConnection(svc, publisher, client);
    seedQueue(db, 6);

    await (svc as any).processBufferQueue(publisher.id);

    expect(client.sent).toHaveLength(2);
    expect(db.rows).toHaveLength(4);
    expect(db.updateBufferItemStatus).not.toHaveBeenCalled();
    expect(db.rows.every((r) => r.status === 'pending')).toBe(true);
  });

  it('still counts attempts for real publish errors on a connected broker', async () => {
    addMqttConnection(svc, publisher, makeMqttClient({ connected: true, failPublish: true }));
    seedQueue(db, 1);

    await (svc as any).processBufferQueue(publisher.id);
    expect(db.rows[0].attempts).toBe(1);
    expect(db.rows[0].status).toBe('pending');

    await (svc as any).processBufferQueue(publisher.id);
    await (svc as any).processBufferQueue(publisher.id);
    expect(db.rows[0].status).toBe('failed');
  });

  it('retries the queue from the periodic maintenance tick once connected', async () => {
    const client = makeMqttClient({ connected: false });
    addMqttConnection(svc, publisher, client);
    seedQueue(db, 3);

    (svc as any).runQueueMaintenance(publisher.id);
    await new Promise((r) => setTimeout(r, 0));
    expect(client.sent).toHaveLength(0);
    expect(db.trimPendingBufferItems).toHaveBeenCalled();

    client.connected = true;
    (svc as any).runQueueMaintenance(publisher.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(client.sent).toHaveLength(3);
    expect(db.rows).toHaveLength(0);
  });
});

function networkError() {
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}

function httpError(status: number) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
}

function addHttpConnection(svc: HttpClientService, publisher: Publisher, client: any) {
  (svc as any).connections.set(publisher.id, { publisher, client, buffer: [] });
}

describe('HttpClientService offline queue', () => {
  let db: ReturnType<typeof makeFakeDb>;
  let svc: HttpClientService;
  const publisher = makePublisher('http');

  beforeEach(() => {
    db = makeFakeDb();
    svc = new HttpClientService(db as any);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('queues a realtime reading when the endpoint is unreachable instead of dropping it', async () => {
    const client = { post: vi.fn().mockRejectedValue(networkError()) };
    addHttpConnection(svc, publisher, client);

    await expect(svc.publish(publisher.id, makeData(1))).resolves.toBeUndefined();

    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].data.mappingId).toBe('m1');
  });

  it('does not queue a reading twice in mode "both" when the realtime send fails', async () => {
    const both = makePublisher('http', 'both');
    addHttpConnection(svc, both, { post: vi.fn().mockRejectedValue(networkError()) });

    await svc.publish(both.id, makeData(1));

    expect(db.rows).toHaveLength(1);
    expect((svc as any).connections.get(both.id).buffer).toHaveLength(0);
  });

  it('delivers the whole backlog once the endpoint is reachable again', async () => {
    const client = { post: vi.fn().mockResolvedValue({}) };
    addHttpConnection(svc, publisher, client);
    seedQueue(db, 1200);

    await (svc as any).processBufferQueue(publisher.id);

    expect(client.post).toHaveBeenCalledTimes(1200);
    expect(db.rows).toHaveLength(0);
  });

  it('keeps items pending and burns no attempts while the network is down', async () => {
    const client = { post: vi.fn().mockRejectedValue(networkError()) };
    addHttpConnection(svc, publisher, client);
    seedQueue(db, 5);

    await (svc as any).processBufferQueue(publisher.id);
    await (svc as any).processBufferQueue(publisher.id);

    expect(db.updateBufferItemStatus).not.toHaveBeenCalled();
    expect(db.rows).toHaveLength(5);
    expect(db.rows.every((r) => r.attempts === 0 && r.status === 'pending')).toBe(true);
    // Stops at the first unreachable response instead of hammering every row.
    expect(client.post).toHaveBeenCalledTimes(2);
  });

  it('counts attempts and eventually fails items the server rejects', async () => {
    const client = { post: vi.fn().mockRejectedValue(httpError(400)) };
    addHttpConnection(svc, publisher, client);
    seedQueue(db, 1);

    await (svc as any).processBufferQueue(publisher.id);
    expect(db.rows[0].attempts).toBe(1);

    await (svc as any).processBufferQueue(publisher.id);
    await (svc as any).processBufferQueue(publisher.id);
    expect(db.rows[0].status).toBe('failed');
  });

  it('retries the queue from the periodic maintenance tick when the network recovers', async () => {
    const client = { post: vi.fn().mockRejectedValue(networkError()) };
    addHttpConnection(svc, publisher, client);
    seedQueue(db, 3);

    (svc as any).runQueueMaintenance(publisher.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(db.rows).toHaveLength(3);

    client.post.mockResolvedValue({});
    (svc as any).runQueueMaintenance(publisher.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(db.rows).toHaveLength(0);
  });
});
