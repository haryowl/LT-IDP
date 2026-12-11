import { describe, expect, it } from 'vitest';
import {
  evaluateTransformExpression,
  parseTransformSampleInput,
} from './transformExpression';

describe('parseTransformSampleInput', () => {
  it('parses numbers, booleans, null, and quoted strings', () => {
    expect(parseTransformSampleInput('42')).toBe(42);
    expect(parseTransformSampleInput('-1.5')).toBe(-1.5);
    expect(parseTransformSampleInput('true')).toBe(true);
    expect(parseTransformSampleInput('false')).toBe(false);
    expect(parseTransformSampleInput('null')).toBeNull();
    expect(parseTransformSampleInput('"hello"')).toBe('hello');
    expect(parseTransformSampleInput("'x'")).toBe('x');
  });
});

describe('evaluateTransformExpression', () => {
  it('evaluates basic math with value', () => {
    const r = evaluateTransformExpression('value * 1.8 + 32', { value: 0 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toBe(32);
  });

  it('supports IIFE with if statements', () => {
    const r = evaluateTransformExpression(
      '(function (v) { if (v < 0) return 0; if (v > 100) return 100; return v; })(value)',
      { value: 150 }
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toBe(100);
  });

  it('supports lastPositive', () => {
    const r = evaluateTransformExpression('value > 0 ? value : (lastPositive ?? 0)', {
      value: 0,
      lastPositive: 12.5,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toBe(12.5);
  });

  it('returns a clear error for invalid syntax', () => {
    const r = evaluateTransformExpression('value *', { value: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });

  it('rejects empty expression', () => {
    const r = evaluateTransformExpression('   ', { value: 1 });
    expect(r.ok).toBe(false);
  });
});
