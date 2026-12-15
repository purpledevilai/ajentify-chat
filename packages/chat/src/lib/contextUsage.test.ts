import { describe, expect, it } from 'vitest';
import {
  contextUsageFromContext,
  formatContextPercentage,
  formatUsageCost,
} from './contextUsage';

describe('formatContextPercentage', () => {
  it.each([
    [0, '0%'],
    [0.4, '<1%'],
    [0.999, '<1%'],
    [1, '1%'],
    [42.4, '42%'],
    [42.5, '43%'],
    [99.6, '100%'],
    [100, '100%'],
    [120, '120%'],
  ])('%s -> %s', (input, expected) => {
    expect(formatContextPercentage(input)).toBe(expected);
  });

  it('returns null when the value is unknown', () => {
    expect(formatContextPercentage(null)).toBeNull();
    expect(formatContextPercentage(undefined)).toBeNull();
    expect(formatContextPercentage(Number.NaN)).toBeNull();
    expect(formatContextPercentage(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatContextPercentage('42' as unknown as number)).toBeNull();
  });

  it('never shows a negative percentage', () => {
    expect(formatContextPercentage(-3)).toBe('0%');
  });
});

describe('formatUsageCost', () => {
  it.each([
    [0, '$0.00'],
    [0.004, '$0.004'],
    [0.0049, '$0.0049'],
    [0.00491, '$0.0049'],
    [0.01, '$0.01'],
    [0.13, '$0.13'],
    [0.135, '$0.14'],
    [12.5, '$12.50'],
    [1234.5, '$1,234.50'],
  ])('%s -> %s', (input, expected) => {
    expect(formatUsageCost(input)).toBe(expected);
  });

  it('does not show a non-zero amount as $0.00', () => {
    expect(formatUsageCost(0.0001)).toBe('$0.0001');
    expect(formatUsageCost(0.00003)).toBe('<$0.0001');
  });

  it('returns null when the value is unknown', () => {
    expect(formatUsageCost(null)).toBeNull();
    expect(formatUsageCost(undefined)).toBeNull();
    expect(formatUsageCost(Number.NaN)).toBeNull();
    expect(formatUsageCost('0.13' as unknown as number)).toBeNull();
  });
});

describe('contextUsageFromContext', () => {
  it('builds usage when both fields are numbers', () => {
    expect(contextUsageFromContext({ context_percentage: 12.5, total_cost: 0.04 })).toEqual({
      contextPercentage: 12.5,
      totalCost: 0.04,
      lastInvocationCost: null,
    });
  });

  it('builds usage when only one field is a number (zero counts)', () => {
    expect(contextUsageFromContext({ context_percentage: 0 })).toEqual({
      contextPercentage: 0,
      totalCost: null,
      lastInvocationCost: null,
    });
    expect(contextUsageFromContext({ context_percentage: null, total_cost: 1.2 })).toEqual({
      contextPercentage: null,
      totalCost: 1.2,
      lastInvocationCost: null,
    });
  });

  it('returns null when neither field is a number', () => {
    expect(contextUsageFromContext({})).toBeNull();
    expect(contextUsageFromContext({ context_percentage: null, total_cost: null })).toBeNull();
    expect(contextUsageFromContext(null)).toBeNull();
    expect(contextUsageFromContext(undefined)).toBeNull();
    expect(
      contextUsageFromContext({ context_percentage: '12' as unknown as number })
    ).toBeNull();
  });
});
