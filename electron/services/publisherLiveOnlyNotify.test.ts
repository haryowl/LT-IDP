import { describe, expect, it } from 'vitest';
import { shouldNotifyPublisherForLiveOnlyValue } from './publisherLiveOnlyNotify';

describe('shouldNotifyPublisherForLiveOnlyValue', () => {
  it('notifies on first value for a mapping', () => {
    const last = new Map<string, string>();
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', '{"status":true}')).toBe(true);
    expect(last.get('klhk')).toBe('"{\\"status\\":true}"');
  });

  it('suppresses identical repeats (unchanged SPARING response text)', () => {
    const last = new Map<string, string>();
    const raw = '{"status":true,"desc":null}';
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', raw)).toBe(true);
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', raw)).toBe(false);
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', raw)).toBe(false);
  });

  it('notifies again when the value changes', () => {
    const last = new Map<string, string>();
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', '{"status":true}')).toBe(true);
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', '{"status":false,"desc":"err"}')).toBe(
      true
    );
  });

  it('tracks mappings independently', () => {
    const last = new Map<string, string>();
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', 'a')).toBe(true);
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'datetime', 'a')).toBe(true);
    expect(shouldNotifyPublisherForLiveOnlyValue(last, 'klhk', 'a')).toBe(false);
  });
});
