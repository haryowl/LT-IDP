import axios from 'axios';
import https from 'https';
import { EventEmitter } from 'events';
import type { DatabaseService } from './database';
import type { Publisher, RealtimeData } from '../types';
import { getTransmissionTelemetry } from './transmissionTelemetry';
import { enrichBatchWithLiveSystem } from './publisherLiveSystemEnrich';
import {
  MAX_PENDING_QUEUE_ITEMS,
  QUEUE_DRAIN_INTERVAL_MS,
  SCHEDULED_CATCHUP_DELAY_MS,
  clearPublisherFlushTimer,
  clearScheduledPublisherTimer,
  collectScheduledPublishBatch,
  computeScheduledPublishWindow,
  getScheduledIntervalMs,
  hasScheduledBacklog,
  isScheduledPublishingEnabled,
  shouldUseWindowOnlyForScheduled,
  syncPublisherDeliveryTimers,
} from './scheduledPublisherHelpers';

interface HttpClientConnection {
  publisher: Publisher;
  client: any;
  buffer: RealtimeData[];
  flushTimer?: NodeJS.Timeout;
  scheduledTimer?: NodeJS.Timeout;
  scheduledPublishInFlight?: boolean;
  queueDrainTimer?: NodeJS.Timeout;
  queueDrainInFlight?: boolean;
}

interface HttpLikeConfig {
  name?: string;
  httpUrl?: string;
  httpMethod?: string;
  httpHeaders?: string | Record<string, string>;
  useJwt?: boolean;
  jwtToken?: string;
  jwtHeader?: string;
  jsonFormat?: 'simple' | 'custom';
  customJsonTemplate?: string;
}

export class HttpClientService extends EventEmitter {
  private connections: Map<string, HttpClientConnection> = new Map();
  /** Latest sample per mapping id per publisher (for custom templates that iterate `batch`). */
  private mappingCache: Map<string, Map<string, RealtimeData>> = new Map();

  private resolvePublisher(publisherId: string): Publisher | undefined {
    const connection = this.connections.get(publisherId);
    if (connection) return connection.publisher;
    return this.db.getPublisherById(publisherId);
  }

  constructor(private db: DatabaseService) {
    super();
  }

  /** Keep live-only mappings (Store History OFF) available for custom batch templates. */
  cacheRealtimeData(data: RealtimeData): void {
    if (!data?.mappingId) return;
    for (const [publisherId, connection] of this.connections.entries()) {
      const publisher = connection.publisher;
      if (publisher.mappingIds.length > 0 && !publisher.mappingIds.includes(data.mappingId)) {
        continue;
      }
      if (!this.mappingCache.has(publisherId)) {
        this.mappingCache.set(publisherId, new Map());
      }
      this.mappingCache.get(publisherId)!.set(data.mappingId, data);
    }
  }

  private buildTemplateContext(
    publisher: Publisher,
    data: RealtimeData | null,
    batch: RealtimeData[] = [],
    publisherId?: string
  ): Record<string, any> {
    const clientId = this.db.getClientId();
    const mappingMap = new Map<string, RealtimeData>();
    if (publisherId) {
      const cache = this.mappingCache.get(publisherId);
      if (cache) {
        for (const item of cache.values()) {
          mappingMap.set(item.mappingId, item);
        }
      }
    }
    for (const item of batch) {
      mappingMap.set(item.mappingId, item);
    }
    if (data) {
      mappingMap.set(data.mappingId, data);
    }
    const combinedBatch = Array.from(mappingMap.values());
    return {
      clientId,
      mappingId: data?.mappingId ?? '',
      mappingName: data?.mappingName ?? '',
      parameterId: data?.parameterId ?? '',
      value: data?.value,
      unit: data?.unit ?? '',
      quality: data?.quality ?? '',
      timestamp: data?.timestamp ?? Date.now(),
      data,
      batch: combinedBatch,
      publisher,
      JSON,
      Math,
      Date,
    };
  }

  private renderTemplate(template: string, context: Record<string, any>): any {
    const keys = Object.keys(context);
    const values = Object.values(context);
    let body = template.trim();
    if (!/^return\b/i.test(body)) {
      body = `return (${body});`;
    }
    const fn = new Function(...keys, body);
    return fn(...values);
  }

  private applyLegacyTemplate(template: string, context: Record<string, any>): any {
    try {
      let rendered = template;
      rendered = rendered.replace(/{clientId}/g, (context.clientId ?? '').toString());
      rendered = rendered.replace(/{parameterId}/g, (context.parameterId ?? '').toString());
      rendered = rendered.replace(/{mappingId}/g, (context.mappingId ?? '').toString());
      rendered = rendered.replace(/{mappingName}/g, (context.mappingName ?? '').toString());
      rendered = rendered.replace(/{unit}/g, (context.unit ?? '').toString());
      rendered = rendered.replace(/{quality}/g, (context.quality ?? '').toString());
      rendered = rendered.replace(/{timestamp}/g, (context.timestamp ?? '').toString());
      rendered = rendered.replace(/{value}/g, JSON.stringify(context.value));
      try {
        return JSON.parse(rendered);
      } catch {
        return rendered;
      }
    } catch {
      return template;
    }
  }

  private createClient(config: HttpLikeConfig) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (config.httpHeaders) {
      if (typeof config.httpHeaders === 'string') {
        try {
          Object.assign(headers, JSON.parse(config.httpHeaders));
        } catch (_) {}
      } else {
        Object.assign(headers, config.httpHeaders);
      }
    }

    const client = axios.create({
      baseURL: config.httpUrl,
      timeout: 30000,
      headers,
      httpsAgent: new https.Agent({
        rejectUnauthorized: true,
      }),
    });

    if (config.useJwt && config.jwtToken) {
      const headerName = config.jwtHeader || 'Authorization';
      const headerValue = config.jwtToken.startsWith('Bearer ')
        ? config.jwtToken
        : `Bearer ${config.jwtToken}`;
      client.defaults.headers.common[headerName] = headerValue;
    }

    return client;
  }

  private async sendRequestWithClient(client: any, method: string | undefined, payload: any): Promise<void> {
    const normalized = method?.toLowerCase() || 'post';
    try {
      if (normalized === 'post') {
        await client.post('', payload);
      } else if (normalized === 'put') {
        await client.put('', payload);
      } else {
        throw new Error(`HTTP method ${method} is not supported`);
      }
      getTransmissionTelemetry().recordHttp(true);
    } catch (error: any) {
      getTransmissionTelemetry().recordHttp(false);
      console.error(`HTTP request error:`, error.message);
      throw error;
    }
  }

  async sendConfiguredRequest(config: HttpLikeConfig, templateContext: Record<string, any>, fallbackPayload: any): Promise<any> {
    const client = this.createClient(config);
    let payload = fallbackPayload;
    if (config.jsonFormat === 'custom' && config.customJsonTemplate) {
      try {
        payload = this.renderTemplate(config.customJsonTemplate, templateContext);
      } catch (error) {
        console.error('Error applying custom JSON template, falling back to legacy template handling:', error);
        payload = this.applyLegacyTemplate(config.customJsonTemplate, templateContext);
      }
    }
    await this.sendRequestWithClient(client, config.httpMethod, payload);
    return payload;
  }

  async start(publisherId: string): Promise<void> {
    const publisher = this.db.getPublisherById(publisherId);
    if (!publisher || publisher.type !== 'http') {
      throw new Error(`HTTP Publisher ${publisherId} not found`);
    }
    if (!publisher.enabled) {
      throw new Error(`Publisher ${publisher.name} is disabled`);
    }

    if (this.connections.has(publisherId)) {
      throw new Error(`Publisher ${publisher.name} is already running`);
    }

    try {
      const client = this.createClient(publisher);

      const connection: HttpClientConnection = {
        publisher,
        client,
        buffer: [],
      };

      this.connections.set(publisherId, connection);
      connection.queueDrainTimer = setInterval(() => this.runQueueMaintenance(publisherId), QUEUE_DRAIN_INTERVAL_MS);
      this.emit('started', publisherId);
      this.emit('log', {
        type: 'publisher',
        level: 'info',
        message: `HTTP Publisher "${publisher.name}" started - URL: ${publisher.httpUrl}`,
        publisherId,
        publisherName: publisher.name,
        timestamp: Date.now(),
      });

      if (!isScheduledPublishingEnabled(publisher)) {
        this.processBufferQueue(publisherId);
      } else {
        this.triggerScheduledCatchUp(publisherId);
      }

      const cadence = syncPublisherDeliveryTimers(connection, publisher, {
        onFlush: () => void this.flushBuffer(publisherId),
        onScheduledTick: () => void this.performScheduledPublish(publisherId),
      });
      console.log(
        `⏱️  [HTTP PUBLISHER] "${publisher.name}" delivery cadence: ${cadence}${
          cadence === 'scheduled'
            ? ` (every ${publisher.scheduledInterval} ${publisher.scheduledIntervalUnit})`
            : cadence === 'buffer_flush'
              ? ` (flush every ${publisher.bufferFlushInterval} ms)`
              : ''
        }`
      );
    } catch (error: any) {
      this.emit('error', publisherId, error);
      this.emit('log', {
        type: 'publisher',
        level: 'error',
        message: `Failed to start HTTP Publisher "${publisher.name}": ${error.message}`,
        publisherId,
        publisherName: publisher.name,
        timestamp: Date.now(),
        error: error.message,
      });
      throw error;
    }
  }

  async stop(publisherId: string): Promise<void> {
    const connection = this.connections.get(publisherId);
    if (!connection) {
      return;
    }

    clearPublisherFlushTimer(connection.flushTimer);
    connection.flushTimer = undefined;
    clearScheduledPublisherTimer(connection.scheduledTimer);
    connection.scheduledTimer = undefined;
    if (connection.queueDrainTimer) {
      clearInterval(connection.queueDrainTimer);
      connection.queueDrainTimer = undefined;
    }

    await this.flushBuffer(publisherId);
    this.connections.delete(publisherId);
    this.emit('stopped', publisherId);
    this.emit('log', {
      type: 'publisher',
      level: 'info',
      message: `HTTP Publisher "${connection.publisher.name}" stopped`,
      publisherId,
      publisherName: connection.publisher.name,
      timestamp: Date.now(),
    });
  }

  async publish(publisherId: string, data: RealtimeData): Promise<void> {
    const publisherConfig = this.resolvePublisher(publisherId);
    if (isScheduledPublishingEnabled(publisherConfig)) {
      return;
    }

    console.log(`   📥 [HTTP PUBLISHER] Received data for publisher ID: ${publisherId}`);
    console.log(`      Data: ${data.mappingName} = ${data.value} (ID: ${data.mappingId})`);

    const connection = this.connections.get(publisherId);
    if (!connection) {
      console.log(`   ⚠️  [HTTP PUBLISHER] Publisher ${publisherId} is NOT CONNECTED - queuing to database buffer`);
      this.db.enqueueBuffer({
        publisherId,
        data,
        timestamp: Date.now(),
        attempts: 0,
        status: 'pending',
      });
      return;
    }

    const publisher = connection.publisher;
    const shouldPublish = publisher.mappingIds.length === 0 || publisher.mappingIds.includes(data.mappingId);
    
    console.log(`   🔍 [HTTP PUBLISHER] "${publisher.name}" filter check:`);
    console.log(`      Publisher mapping filter: ${publisher.mappingIds.length === 0 ? 'ALL (no filter)' : `[${publisher.mappingIds.join(', ')}]`}`);
    console.log(`      Data mapping ID: ${data.mappingId}`);
    console.log(`      Should publish: ${shouldPublish ? '✅ YES' : '❌ NO (filtered out)'}`);

    if (publisher.mappingIds.length > 0 && !publisher.mappingIds.includes(data.mappingId)) {
      console.log(`   ⏭️  [HTTP PUBLISHER] "${publisher.name}" SKIPPING - mapping ID "${data.mappingId}" not in filter list`);
      return;
    }

    if (!this.mappingCache.has(publisherId)) {
      this.mappingCache.set(publisherId, new Map());
    }
    const cache = this.mappingCache.get(publisherId)!;
    cache.set(data.mappingId, data);

    const mappingsList = this.db.getParameterMappings();
    const effectiveMappingIds =
      publisher.mappingIds.length > 0 ? publisher.mappingIds : mappingsList.map((m) => m.id);
    const combinedBatch = enrichBatchWithLiveSystem(
      [...cache.values(), ...connection.buffer, data],
      mappingsList,
      effectiveMappingIds,
      Date.now(),
      { includeTimestamp: true, includeSparingResponse: true }
    );
    const payload = this.formatPayload(publisher, data, publisherId, combinedBatch);
    console.log(`   📝 [HTTP PUBLISHER] "${publisher.name}" formatted payload (mode: ${publisher.mode})`);
    
    // Log the actual JSON payload being sent
    console.log(`   📄 [HTTP PUBLISHER] "${publisher.name}" JSON Payload:`);
    try {
      const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
      const preview = payloadStr.length > 500 ? payloadStr.substring(0, 500) + '\n... (truncated)' : payloadStr;
      console.log(`      ${preview.split('\n').join('\n      ')}`);
    } catch (e) {
      console.log(`      ${JSON.stringify(payload).substring(0, 200)}...`);
    }

    if (publisher.mode === 'realtime' || publisher.mode === 'both') {
      console.log(`   🚀 [HTTP PUBLISHER] "${publisher.name}" sending in REALTIME mode to URL: "${publisher.httpUrl}"`);
      try {
        await this.sendRequest(connection, payload);
        console.log(`   ✅ [HTTP PUBLISHER] "${publisher.name}" SUCCESSFULLY PUBLISHED: ${data.mappingName} = ${data.value}`);
        this.emit('log', {
          type: 'publisher',
          level: 'info',
          message: `Published data: ${data.mappingName} = ${data.value} to ${publisher.httpUrl}`,
          publisherId,
          publisherName: publisher.name,
          timestamp: Date.now(),
          data: {
            mappingName: data.mappingName,
            value: data.value,
            url: publisher.httpUrl,
          },
        });
      } catch (error: any) {
        console.error(`   ❌ [HTTP PUBLISHER] "${publisher.name}" PUBLISH FAILED: ${error.message}`);
        // Keep the reading so it is delivered once the endpoint is reachable again.
        this.db.enqueueBuffer({
          publisherId,
          data,
          timestamp: Date.now(),
          attempts: 0,
          status: 'pending',
        });
        this.emit('log', {
          type: 'publisher',
          level: 'error',
          message: `Failed to publish data: ${data.mappingName} = ${data.value} - ${error.message} (queued for retry)`,
          publisherId,
          publisherName: publisher.name,
          timestamp: Date.now(),
          error: error.message,
        });
        // Already queued: skip the in-memory batch buffer so mode "both" does not send it twice.
        return;
      }
    }

    if (publisher.mode === 'buffer' || publisher.mode === 'both') {
      connection.buffer.push(data);
      const bufferSize = connection.buffer.length;
      const maxBufferSize = publisher.bufferSize || 100;
      console.log(`   📦 [HTTP PUBLISHER] "${publisher.name}" added to buffer (${bufferSize}/${maxBufferSize} items)`);

      if (bufferSize >= maxBufferSize) {
        console.log(`   🔄 [HTTP PUBLISHER] "${publisher.name}" buffer full, flushing...`);
        await this.flushBuffer(publisherId);
      }
    }
  }

  private async sendRequest(connection: HttpClientConnection, payload: any): Promise<void> {
    await this.sendRequestWithClient(connection.client, connection.publisher.httpMethod, payload);
  }

  private async flushBuffer(publisherId: string): Promise<void> {
    const connection = this.connections.get(publisherId);
    if (!connection || connection.buffer.length === 0) {
      return;
    }
    const publisherConfig = this.resolvePublisher(publisherId);
    if (isScheduledPublishingEnabled(publisherConfig)) {
      clearPublisherFlushTimer(connection.flushTimer);
      connection.flushTimer = undefined;
      connection.buffer.length = 0;
      return;
    }

    const batch = connection.buffer.splice(0, connection.buffer.length);
    let payload: any;

    if (connection.publisher.jsonFormat === 'custom' && connection.publisher.customJsonTemplate) {
      const context = this.buildTemplateContext(connection.publisher, batch[batch.length - 1] ?? null, batch);
      try {
        payload = this.renderTemplate(connection.publisher.customJsonTemplate, context);
      } catch (error) {
        console.error(
          `Error applying custom batch template for HTTP publisher ${connection.publisher.name}, falling back to default format:`,
          error
        );
        payload = {
          batch: batch.map((data) => ({
            name: data.mappingName,
            parameterId: data.parameterId,
            value: data.value,
            unit: data.unit,
            timestamp: data.timestamp,
            quality: data.quality,
          })),
          count: batch.length,
          timestamp: Date.now(),
        };
      }
    } else {
      payload = {
        batch: batch.map((data) => ({
          name: data.mappingName,
          parameterId: data.parameterId,
          value: data.value,
          unit: data.unit,
          timestamp: data.timestamp,
          quality: data.quality,
        })),
        count: batch.length,
        timestamp: Date.now(),
      };
    }

    // Log the batch JSON payload being sent
    console.log(`   📦 [HTTP PUBLISHER] "${connection.publisher.name}" flushing buffer with ${batch.length} items`);
    try {
      const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
      const preview = payloadStr.length > 1000 ? payloadStr.substring(0, 1000) + '\n... (truncated)' : payloadStr;
      console.log(`   📄 [HTTP PUBLISHER] "${connection.publisher.name}" Batch JSON Payload:`);
      console.log(`      ${preview.split('\n').join('\n      ')}`);
    } catch (e) {
      console.log(`   📄 [HTTP PUBLISHER] "${connection.publisher.name}" Batch JSON Payload: ${JSON.stringify(payload).substring(0, 200)}...`);
    }

    try {
      console.log(`   🚀 [HTTP PUBLISHER] "${connection.publisher.name}" sending BATCH to URL: "${connection.publisher.httpUrl}"`);
      await this.sendRequest(connection, payload);
      console.log(`   ✅ [HTTP PUBLISHER] "${connection.publisher.name}" SUCCESSFULLY PUBLISHED BATCH: ${batch.length} items`);
      this.emit('log', {
        type: 'publisher',
        level: 'info',
        message: `Flushed buffer: ${batch.length} items to ${connection.publisher.httpUrl}`,
        publisherId,
        publisherName: connection.publisher.name,
        timestamp: Date.now(),
        data: {
          itemCount: batch.length,
          url: connection.publisher.httpUrl,
        },
      });
    } catch (error: any) {
      console.error(`Error flushing buffer for publisher ${publisherId}:`, error);
      this.emit('log', {
        type: 'publisher',
        level: 'error',
        message: `Failed to flush buffer: ${batch.length} items - ${error.message}`,
        publisherId,
        publisherName: connection.publisher.name,
        timestamp: Date.now(),
        error: error.message,
        data: {
          itemCount: batch.length,
        },
      });

      batch.forEach((data) => {
        this.db.enqueueBuffer({
          publisherId,
          data,
          timestamp: Date.now(),
          attempts: 0,
          status: 'pending',
        });
      });
    }
  }

  private async processBufferQueue(publisherId: string): Promise<void> {
    const connection = this.connections.get(publisherId);
    if (!connection) {
      return;
    }

    const publisher = connection.publisher;
    if (isScheduledPublishingEnabled(this.resolvePublisher(publisherId))) {
      console.log(`   ⏸️  [HTTP PUBLISHER] "${publisher.name}" skipping processBufferQueue because scheduled publishing is enabled`);
      return;
    }
    if (connection.queueDrainInFlight) {
      return;
    }
    connection.queueDrainInFlight = true;

    try {
      let sentTotal = 0;
      let unreachable = false;
      // Drain the whole backlog, not just the first page, until the endpoint becomes unreachable.
      while (!unreachable) {
        const pendingItems = this.db.getPendingBufferItems(publisherId, 500);
        if (pendingItems.length === 0) break;

        let sentThisPass = 0;
        for (const item of pendingItems) {
          try {
            const payload = this.formatPayload(publisher, item.data, publisherId);
            await this.sendRequest(connection, payload);
            // Delete immediately — original pending snapshot never had status 'sent'
            this.db.deleteBufferItem(item.id);
            sentThisPass++;
          } catch (error: any) {
            // No HTTP response means the network/endpoint is down: keep the rest pending, no attempt burned.
            if (!error?.response) {
              unreachable = true;
              break;
            }
            console.error(`Error sending buffered item ${item.id}:`, error.message);
            const newAttempts = item.attempts + 1;
            if (newAttempts >= (publisher.retryAttempts || 3)) {
              this.db.updateBufferItemStatus(item.id, 'failed', newAttempts);
            } else {
              this.db.updateBufferItemStatus(item.id, 'pending', newAttempts);
            }
            if (publisher.retryDelay) {
              await new Promise((resolve) => setTimeout(resolve, publisher.retryDelay));
            }
          }
        }

        sentTotal += sentThisPass;
        if (sentThisPass === 0) break;
      }

      if (sentTotal > 0) {
        console.log(`   📬 [HTTP PUBLISHER] "${publisher.name}" delivered ${sentTotal} queued item(s)`);
        this.emit('log', {
          type: 'publisher',
          level: 'info',
          message: `Delivered ${sentTotal} queued item(s) after connection recovered`,
          publisherId,
          publisherName: publisher.name,
          timestamp: Date.now(),
          data: { itemCount: sentTotal, url: publisher.httpUrl },
        });
      }
    } finally {
      connection.queueDrainInFlight = false;
    }
  }

  /** Periodic retry for offline-queued items and scheduled backlog; also bounds queue growth. */
  private runQueueMaintenance(publisherId: string): void {
    const connection = this.connections.get(publisherId);
    if (!connection) return;

    try {
      const trimmed = this.db.trimPendingBufferItems(publisherId, MAX_PENDING_QUEUE_ITEMS);
      if (trimmed > 0) {
        console.warn(`   ⚠️  [HTTP PUBLISHER] "${connection.publisher.name}" dropped ${trimmed} oldest queued item(s) (cap ${MAX_PENDING_QUEUE_ITEMS})`);
      }
    } catch (err: any) {
      console.warn(`Queue trim failed for publisher ${publisherId}: ${err?.message}`);
    }

    if (isScheduledPublishingEnabled(this.resolvePublisher(publisherId))) {
      this.triggerScheduledCatchUp(publisherId);
    } else {
      void this.processBufferQueue(publisherId);
    }
  }

  /** Send missed schedule windows after an outage without waiting for the next boundary. */
  private triggerScheduledCatchUp(publisherId: string): void {
    const connection = this.connections.get(publisherId);
    if (!connection || connection.scheduledPublishInFlight) return;
    const publisher = connection.publisher;
    const intervalMs = getScheduledIntervalMs(publisher.scheduledInterval, publisher.scheduledIntervalUnit);
    if (!intervalMs || !hasScheduledBacklog(this.db, publisherId, intervalMs)) return;
    console.log(`   ⏪ [HTTP PUBLISHER] "${publisher.name}" catching up missed scheduled windows`);
    void this.performScheduledPublish(publisherId);
  }

  private formatPayload(
    publisher: Publisher,
    data: RealtimeData,
    publisherId?: string,
    batch?: RealtimeData[]
  ): any {
    if (publisher.jsonFormat === 'custom' && publisher.customJsonTemplate) {
      const batchData = batch && batch.length > 0 ? batch : [data];
      const context = this.buildTemplateContext(publisher, data, batchData, publisherId);
      try {
        return this.renderTemplate(publisher.customJsonTemplate, context);
      } catch (error) {
        console.error('Error applying custom JSON template, falling back to legacy template handling:', error);
        return this.applyLegacyTemplate(publisher.customJsonTemplate, context);
      }
    }

    const simplePayload: any = {
      name: data.mappingName,
      value: data.value,
      unit: data.unit,
      timestamp: data.timestamp,
      quality: data.quality,
    };

    const clientId = this.db.getClientId();
    if (clientId) {
      simplePayload.clientId = clientId;
    }
    if (data.parameterId) {
      simplePayload.parameterId = data.parameterId;
    }

    return simplePayload;
  }

  cleanup(): void {
    for (const publisherId of this.connections.keys()) {
      this.stop(publisherId);
    }
  }

  refreshPublisher(publisherId: string): void {
    const connection = this.connections.get(publisherId);
    if (!connection) {
      return;
    }

    const updated = this.db.getPublisherById(publisherId);
    if (updated) {
      connection.publisher = updated;
      console.log(`Refreshed HTTP publisher configuration for ${updated.name}`);
      const cadence = syncPublisherDeliveryTimers(connection, updated, {
        onFlush: () => void this.flushBuffer(publisherId),
        onScheduledTick: () => void this.performScheduledPublish(publisherId),
      });
      console.log(`⏱️  [HTTP PUBLISHER] "${updated.name}" delivery cadence: ${cadence}`);
    }
  }

  private async performScheduledPublish(publisherId: string): Promise<void> {
    const connection = this.connections.get(publisherId);
    if (!connection) return;
    if (connection.scheduledPublishInFlight) return;

    const publisher = connection.publisher;
    if (!isScheduledPublishingEnabled(publisher)) return;

    connection.scheduledPublishInFlight = true;
    let cursorAdvanced = false;

    try {
      const mappingsList = this.db.getParameterMappings();
      const effectiveMappingIds =
        publisher.mappingIds.length > 0 ? publisher.mappingIds : mappingsList.map((m) => m.id);
      if (effectiveMappingIds.length === 0) return;

      const intervalMs = getScheduledIntervalMs(publisher.scheduledInterval, publisher.scheduledIntervalUnit);
      if (!intervalMs) return;

      // Only completed owed windows — never the open current interval (that was "not pending" live data).
      const window = computeScheduledPublishWindow(this.db, publisherId, intervalMs);
      if (!window) {
        console.log(
          `   ⏸️  [HTTP PUBLISHER] "${publisher.name}" scheduled tick skipped - no completed owed window yet`
        );
        return;
      }
      const { from, to, bucketTs } = window;
      const windowOnly = shouldUseWindowOnlyForScheduled(window, intervalMs);
      let batch = collectScheduledPublishBatch(
        this.db,
        publisher,
        publisherId,
        window,
        effectiveMappingIds,
        { windowOnly }
      );
      batch = enrichBatchWithLiveSystem(batch, mappingsList, effectiveMappingIds, bucketTs, {
        includeTimestamp: !windowOnly,
        includeSparingResponse: true,
      });

      if (batch.length === 0) {
        console.log(
          `   ⚠️  [HTTP PUBLISHER] "${publisher.name}" no data for scheduled tick (${new Date(from).toISOString()} – ${new Date(to).toISOString()})`
        );
        this.db.setScheduledPublishCursor(publisherId, to);
        cursorAdvanced = true;
        return;
      }

      const latestData = batch[batch.length - 1];
      let payload: any;
      if (publisher.jsonFormat === 'custom' && publisher.customJsonTemplate) {
        const context = this.buildTemplateContext(publisher, latestData, batch, publisherId);
        try {
          payload = this.renderTemplate(publisher.customJsonTemplate, context);
        } catch (error) {
          payload = this.applyLegacyTemplate(publisher.customJsonTemplate, context);
        }
      } else {
        payload = {
          batch: batch.map((data) => ({
            name: data.mappingName,
            parameterId: data.parameterId,
            value: data.value,
            unit: data.unit,
            timestamp: bucketTs,
            quality: data.quality,
          })),
          count: batch.length,
          timestamp: bucketTs,
          bucketTs,
          from,
          to,
          mode: publisher.mode,
        };
      }

      await this.sendRequest(connection, payload);

      if (publisher.mode === 'buffer' || publisher.mode === 'both') {
        this.db.markBufferItemsSentInRange(publisherId, from, to);
      }
      this.db.setScheduledPublishCursor(publisherId, to);
      cursorAdvanced = true;

      this.emit('log', {
        type: 'publisher',
        level: 'info',
        message: `Scheduled publish (${publisher.mode}): ${batch.length} row(s) to ${publisher.httpUrl}`,
        publisherId,
        publisherName: publisher.name,
        timestamp: Date.now(),
        data: { itemCount: batch.length, url: publisher.httpUrl, from, to, bucketTs, mode: publisher.mode },
      });
    } catch (error: any) {
      this.emit('log', {
        type: 'publisher',
        level: 'error',
        message: `Scheduled publish failed: ${error.message}`,
        publisherId,
        publisherName: publisher.name,
        timestamp: Date.now(),
        error: error.message,
      });
    } finally {
      connection.scheduledPublishInFlight = false;
      if (cursorAdvanced) {
        const intervalMs = getScheduledIntervalMs(publisher.scheduledInterval, publisher.scheduledIntervalUnit);
        if (intervalMs && hasScheduledBacklog(this.db, publisherId, intervalMs)) {
          // More missed windows remain: send the next one shortly instead of waiting a full interval.
          setTimeout(() => this.triggerScheduledCatchUp(publisherId), SCHEDULED_CATCHUP_DELAY_MS);
        }
      }
    }
  }

}

