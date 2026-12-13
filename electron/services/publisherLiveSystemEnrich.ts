import type { ParameterMapping, RealtimeData } from '../types';
import { SYSTEM_TELEMETRY_SOURCE_IDS, getTransmissionTelemetry } from './transmissionTelemetry';

export type LiveSystemEnrichOptions = {
  /**
   * When true, inject/overwrite system-timestamp from "now".
   * Use false for scheduled catch-up windows so historical datetime stays window-scoped.
   */
  includeTimestamp?: boolean;
  /**
   * When true, inject SPARING response raw/desc/status from live telemetry.
   * These mappings usually have Store History OFF, so catch-up history cannot supply them.
   */
  includeSparingResponse?: boolean;
};

function formatSystemTimestampValue(mapping: ParameterMapping, epochMs: number): string {
  const tz = mapping.outputTimezone || 'UTC+0';
  const m = tz.match(/UTC([+-])(\d{1,2})(?::?(\d{2}))?/i);
  let offsetMin = 0;
  if (m) {
    offsetMin = (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
  }
  const d = new Date(epochMs + offsetMin * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const off = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${off}`;
}

/**
 * Ensure custom publisher templates that iterate `batch` keep live system fields
 * (especially SPARING `klhk` / response raw) even when Store History is OFF and the
 * live-only publisher notify path only fires once per distinct value.
 */
export function enrichBatchWithLiveSystem(
  batch: RealtimeData[],
  mappingsList: ParameterMapping[],
  effectiveMappingIds: string[],
  bucketTs: number,
  opts?: LiveSystemEnrichOptions
): RealtimeData[] {
  const includeTimestamp = opts?.includeTimestamp !== false;
  const includeSparingResponse = opts?.includeSparingResponse !== false;

  const byId = new Map(batch.map((b) => [b.mappingId, b]));
  const tel = getTransmissionTelemetry();
  const mappingById = new Map(mappingsList.map((m) => [m.id, m]));

  for (const mid of effectiveMappingIds) {
    const m = mappingById.get(mid);
    if (!m || m.sourceType !== 'system') continue;
    const sourceId = m.sourceDeviceId || 'system-timestamp';
    let value: unknown;
    let forceLive = false;

    if (sourceId === 'system-timestamp') {
      if (!includeTimestamp) continue;
      value = formatSystemTimestampValue(m, Date.now());
      forceLive = true;
    } else if (sourceId === SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_RAW) {
      if (!includeSparingResponse || !tel.hasSparingResponse()) continue;
      value = tel.getSparingResponseRaw() ?? '';
      forceLive = true;
    } else if (sourceId === SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_DESC) {
      if (!includeSparingResponse || !tel.hasSparingResponse()) continue;
      value = tel.getSparingResponseDesc() ?? '';
      forceLive = true;
    } else if (sourceId === SYSTEM_TELEMETRY_SOURCE_IDS.SPARING_RESPONSE_STATUS) {
      if (!includeSparingResponse) continue;
      const st = tel.getSparingResponseStatus();
      if (st == null) continue;
      value = st ? 1 : 0;
      forceLive = true;
    } else if (byId.has(mid)) {
      continue;
    } else {
      continue;
    }

    if (!forceLive && byId.has(mid)) continue;
    byId.set(mid, {
      mappingId: mid,
      mappingName: m.mappedName,
      parameterId: m.parameterId,
      value,
      unit: m.unit,
      timestamp: bucketTs,
      quality: 'good',
    });
  }

  return Array.from(byId.values()).sort((a, b) => a.mappingName.localeCompare(b.mappingName));
}
