import { beforeEach, describe, expect, it } from 'vitest';
import { enrichBatchWithLiveSystem } from './publisherLiveSystemEnrich';
import { getTransmissionTelemetry, SYSTEM_TELEMETRY_SOURCE_IDS } from './transmissionTelemetry';
import type { ParameterMapping, RealtimeData } from '../types';

function mapping(partial: Partial<ParameterMapping> & Pick<ParameterMapping, 'id' | 'mappedName' | 'sourceDeviceId'>): ParameterMapping {
  return {
    name: partial.mappedName,
    sourceType: 'system',
    parameterId: partial.parameterId,
    unit: partial.unit,
    storeHistory: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  } as ParameterMapping;
}

describe('enrichBatchWithLiveSystem', () => {
  beforeEach(() => {
    getTransmissionTelemetry().resetForTests();
  });

  it('injects live klhk/raw even when batch only has datetime', () => {
    getTransmissionTelemetry().recordSparingResponse(true, 'ok', 12, '{"status":true}');

    const datetime = mapping({
      id: 'm-dt',
      mappedName: 'datetime',
      sourceDeviceId: 'system-timestamp',
      storeHistory: true,
    });
    const klhk = mapping({
      id: 'm-klhk',
      mappedName: 'klhk',
      sourceDeviceId: SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_RAW,
      storeHistory: false,
    });

    const batch: RealtimeData[] = [
      {
        mappingId: 'm-dt',
        mappingName: 'datetime',
        value: '2026-12-14T01:00:00+00:00',
        timestamp: 1,
        quality: 'good',
      },
    ];

    const out = enrichBatchWithLiveSystem(batch, [datetime, klhk], ['m-dt', 'm-klhk'], 1000, {
      includeTimestamp: false,
      includeSparingResponse: true,
    });

    expect(out.map((x) => x.mappingName).sort()).toEqual(['datetime', 'klhk']);
    expect(out.find((x) => x.mappingName === 'klhk')?.value).toBe('{"status":true}');
  });

  it('keeps catch-up datetime when includeTimestamp is false', () => {
    getTransmissionTelemetry().recordSparingResponse(true, 'ok', 12, '{"status":true}');
    const datetime = mapping({
      id: 'm-dt',
      mappedName: 'datetime',
      sourceDeviceId: 'system-timestamp',
      storeHistory: true,
    });
    const klhk = mapping({
      id: 'm-klhk',
      mappedName: 'klhk',
      sourceDeviceId: SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_RAW,
    });
    const batch: RealtimeData[] = [
      {
        mappingId: 'm-dt',
        mappingName: 'datetime',
        value: 'HISTORIC',
        timestamp: 1,
        quality: 'good',
      },
    ];
    const out = enrichBatchWithLiveSystem(batch, [datetime, klhk], ['m-dt', 'm-klhk'], 1000, {
      includeTimestamp: false,
      includeSparingResponse: true,
    });
    expect(out.find((x) => x.mappingName === 'datetime')?.value).toBe('HISTORIC');
    expect(out.find((x) => x.mappingName === 'klhk')?.value).toBe('{"status":true}');
  });
});
