'use client';

import { useCurrentContext } from '../hooks/useCurrentContext';
import { formatContextPercentage, formatUsageCost } from '../lib/contextUsage';
import { cn } from '../lib/utils';

/** Context fill (in percent) from which the meter takes the warning style. */
const WARNING_THRESHOLD = 80;
/** Context fill (in percent) from which the meter takes the danger style. */
const DANGER_THRESHOLD = 95;

export interface ContextUsageIndicatorProps {
  /** Show the context-window meter and its `Context 42%` label. Defaults to `true`. */
  percentage?: boolean;
  /** Show the conversation's cumulative cost (e.g. `$0.13`). Defaults to `true`. */
  cost?: boolean;
  /** Extra class for the root row. */
  className?: string;
}

/**
 * A small caption showing how full the model's context window is and what
 * the conversation has cost so far, read from `currentContext.usage`.
 *
 * Renders nothing until there is something to show (no usage yet, or every
 * enabled part is unknown). Never rendered by the bundled UI unless the host
 * opts in with `<ChatView usage />` / `<ChatPanel usage />` — cost is
 * operator-facing information.
 */
export function ContextUsageIndicator({
  percentage = true,
  cost = true,
  className,
}: ContextUsageIndicatorProps): JSX.Element | null {
  const usage = useCurrentContext((s) => s.usage);

  const rawPercentage = percentage ? (usage?.contextPercentage ?? null) : null;
  const percentageText = formatContextPercentage(rawPercentage);
  const costText = cost ? formatUsageCost(usage?.totalCost) : null;
  if (percentageText === null && costText === null) return null;

  // The label shows the real figure; the bar and aria-valuenow stay in 0–100.
  const fill =
    percentageText === null || rawPercentage === null
      ? 0
      : Math.min(100, Math.max(0, rawPercentage));
  // Thresholds apply to the whole number the label shows, so "Context 80%"
  // always carries the warning style.
  const shown = Math.round(fill);
  const level =
    shown >= DANGER_THRESHOLD ? 'danger' : shown >= WARNING_THRESHOLD ? 'warning' : null;
  const lastTurnText = cost ? formatUsageCost(usage?.lastInvocationCost) : null;

  return (
    <div className={cn('aj-usage', className)}>
      {percentageText !== null ? (
        <span
          className={cn(
            'aj-usage-percentage',
            level ? `aj-usage-percentage--${level}` : undefined
          )}
          role="meter"
          aria-label="Context window used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={shown}
          aria-valuetext={percentageText}
        >
          <span className="aj-usage-meter">
            <span className="aj-usage-meter-fill" style={{ width: `${fill}%` }} />
          </span>
          <span className="aj-usage-label">Context {percentageText}</span>
        </span>
      ) : null}
      {costText !== null ? (
        <span
          className="aj-usage-cost"
          title={
            lastTurnText !== null
              ? `Conversation cost · last turn ${lastTurnText}`
              : 'Conversation cost'
          }
        >
          <span className="aj-sr-only">Conversation cost </span>
          {costText}
        </span>
      ) : null}
    </div>
  );
}
