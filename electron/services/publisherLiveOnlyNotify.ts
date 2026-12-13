/**
 * Store History OFF mappings (e.g. SPARING response raw/desc) still need to reach
 * MQTT/HTTP publishers, which listen to `dataStored`. Dedupe identical values so the
 * 1s system emitter does not flood brokers with unchanged KLHK text.
 */
export function shouldNotifyPublisherForLiveOnlyValue(
  lastPublishedByMappingId: Map<string, string>,
  mappingId: string,
  value: unknown
): boolean {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (lastPublishedByMappingId.get(mappingId) === serialized) {
    return false;
  }
  lastPublishedByMappingId.set(mappingId, serialized);
  return true;
}
