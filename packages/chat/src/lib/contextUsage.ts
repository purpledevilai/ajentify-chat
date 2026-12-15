import type { ContextUsage } from '../types';

/**
 * Format a context-window fill level (0–100) for display: a whole-number
 * percentage (`42.4` → `'42%'`), `'<1%'` for anything above 0 and below 1,
 * and the real figure when the server reports more than 100 (`120` →
 * `'120%'`; only a meter's fill should be capped). Returns `null` when the
 * value is unknown (`null` / `undefined` / not a finite number).
 */
export function formatContextPercentage(
  percentage: number | null | undefined
): string | null {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) return null;
  if (percentage <= 0) return '0%';
  if (percentage < 1) return '<1%';
  return `${Math.round(percentage)}%`;
}

const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** For non-zero amounts below one cent, where two digits would read `$0.00`. */
const USD_SUB_CENT = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** Smallest amount the four-digit format can show without rounding to zero. */
const SUB_CENT_FLOOR = 0.00005;

/**
 * Format a cost in USD for display: two fraction digits (`0.13` → `'$0.13'`,
 * `12.5` → `'$12.50'`), or up to four when the amount is non-zero and below
 * one cent (`0.004` → `'$0.004'`). A non-zero amount too small for four
 * digits reads `'<$0.0001'` rather than `'$0.00'`. Returns `null` when the
 * value is unknown (`null` / `undefined` / not a finite number).
 */
export function formatUsageCost(cost: number | null | undefined): string | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return null;
  const magnitude = Math.abs(cost);
  if (magnitude === 0 || magnitude >= 0.01) return USD.format(cost);
  if (cost > 0 && cost < SUB_CENT_FLOOR) return '<$0.0001';
  return USD_SUB_CENT.format(cost);
}

/**
 * Build the initial {@link ContextUsage} from a REST context (the result of
 * the `create_context` / `get_context` proxy requests). Returns `null` when
 * the object carries neither a `context_percentage` nor a `total_cost`
 * number, so hosts on an older API simply have no usage until the first
 * `on_context_usage` frame.
 */
export function contextUsageFromContext(
  context:
    | { context_percentage?: number | null; total_cost?: number | null }
    | null
    | undefined
): ContextUsage | null {
  const percentage =
    typeof context?.context_percentage === 'number' ? context.context_percentage : null;
  const totalCost = typeof context?.total_cost === 'number' ? context.total_cost : null;
  if (percentage === null && totalCost === null) return null;
  return {
    contextPercentage: percentage,
    totalCost,
    lastInvocationCost: null,
  };
}
