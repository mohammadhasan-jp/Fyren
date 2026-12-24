/**
 * Analysis #3 — Version Diff.
 *
 * Answers: between two sets of runs (e.g. two versions of a prompt, each
 * given its own run `name`), how did token usage and tool-call behavior
 * change?
 *
 * ── Grouping is entirely the caller's job ─────────────────────────────────
 *
 * There is no first-class `version` field on a run — "before" and "after"
 * are just two `{name, limit}` selectors, the same shape `costBreakdownRecent`
 * already accepts. See DECISIONS.md for why a schema change was rejected.
 *
 * ── Usage diff reuses Cost Breakdown entirely ─────────────────────────────
 *
 * Each side is `aggregateCostBreakdown()`'d exactly as it would be on its
 * own; this module only computes the delta between the two aggregates. No
 * new token math.
 *
 * ── Behavior diff, v1: tool-call frequency by name only ───────────────────
 *
 * fyren never stores raw prompt/response content, so "behavior changed" can
 * only mean something structurally observable. Tool-call frequency — how
 * many times each named tool was called, before vs after — is the v1 signal:
 * it directly answers "did the new prompt make the model reach for a tool
 * more or less," using data every `tool_call` node already carries.
 */

import {
  aggregateCostBreakdown,
  costBreakdown,
  type AggregateCostBreakdown,
  type CostBreakdownOptions,
} from './cost-breakdown.ts';
import { SEGMENT_LABELS, SEGMENT_ORDER, type InputSegment, type RunNode } from '../types.ts';

export interface SegmentDelta {
  segment: InputSegment;
  label: string;
  beforeTokens: number;
  afterTokens: number;
  tokensDelta: number;
  beforeCostUsd: number;
  afterCostUsd: number;
  costDelta: number;
  /** Pooled share (see `AggregateSegmentCost.pooledShare`), before vs after. */
  beforeShare: number;
  afterShare: number;
  shareDelta: number;
}

export interface ToolCallFrequencyDelta {
  name: string;
  beforeCount: number;
  afterCount: number;
  /** Total count / number of runs on that side — comparable even when before/after have different run counts. */
  beforeAvgPerRun: number;
  afterAvgPerRun: number;
  /** afterCount - beforeCount, total (not per-run). */
  delta: number;
}

export interface VersionDiffResult {
  before: AggregateCostBreakdown;
  after: AggregateCostBreakdown;
  /**
   * Average cost of one run on each side. This is the comparison to act on:
   * the totals below grow with how many runs happened to be recorded, so two
   * runs against six identical ones reads as +200% there.
   */
  beforeCostPerRun: number;
  afterCostPerRun: number;
  costPerRunDelta: number;
  /** null when `beforeCostPerRun` is 0. */
  costPerRunDeltaPct: number | null;
  /** Difference of the raw totals — only meaningful when both sides have the same number of runs. */
  totalCostDelta: number;
  /** null when `before.totalCostUsd` is 0 — a percentage change from zero is undefined, not infinite. */
  totalCostDeltaPct: number | null;
  /**
   * False when the two sides' dollar figures do not share a pricing basis —
   * either side is internally `'mixed'`, or the two sides are hypothetical
   * under different `priceAs` models, or one side is real and the other
   * hypothetical — or when any call had no known price or reported no usage,
   * since its missing cost would otherwise read as a saving.
   * `formatVersionDiff` warns loudly when this is false rather than presenting a cost delta that compares incompatible numbers.
   */
  pricingComparable: boolean;
  /** Runs that crashed or are still going. They stopped early, so their cost reads too low. */
  unfinishedRunCount: { before: number; after: number };
  segments: SegmentDelta[];
  /** Every tool name seen on EITHER side, sorted by |total-count delta| descending. */
  toolCallFrequency: ToolCallFrequencyDelta[];
}

/** Build the diff from two sets of run trees (as returned by `profiler.getTrees`). */
export function diffVersions(
  before: readonly (readonly RunNode[])[],
  after: readonly (readonly RunNode[])[],
  options: { before?: CostBreakdownOptions; after?: CostBreakdownOptions } = {},
): VersionDiffResult {
  const beforeAgg = aggregateCostBreakdown(before.map((tree) => costBreakdown(tree, options.before)));
  const afterAgg = aggregateCostBreakdown(after.map((tree) => costBreakdown(tree, options.after)));

  const totalCostDelta = afterAgg.totalCostUsd - beforeAgg.totalCostUsd;
  const totalCostDeltaPct = beforeAgg.totalCostUsd > 0 ? totalCostDelta / beforeAgg.totalCostUsd : null;

  const beforeCostPerRun = perRun(beforeAgg.totalCostUsd, beforeAgg.runCount);
  const afterCostPerRun = perRun(afterAgg.totalCostUsd, afterAgg.runCount);
  const costPerRunDelta = afterCostPerRun - beforeCostPerRun;

  const pricingComparable =
    beforeAgg.unpricedCallCount + afterAgg.unpricedCallCount === 0 &&
    beforeAgg.missingUsageCallCount + afterAgg.missingUsageCallCount === 0 &&
    beforeAgg.pricingMode !== 'mixed' &&
    afterAgg.pricingMode !== 'mixed' &&
    beforeAgg.pricingMode === afterAgg.pricingMode &&
    beforeAgg.pricedAsModel === afterAgg.pricedAsModel;

  const beforeSegments = new Map(beforeAgg.segments.map((s) => [s.segment, s]));
  const afterSegments = new Map(afterAgg.segments.map((s) => [s.segment, s]));

  const segments: SegmentDelta[] = SEGMENT_ORDER.map((segment) => {
    const b = beforeSegments.get(segment);
    const a = afterSegments.get(segment);
    const beforeTokens = b?.tokens ?? 0;
    const afterTokens = a?.tokens ?? 0;
    const beforeCostUsd = b?.costUsd ?? 0;
    const afterCostUsd = a?.costUsd ?? 0;
    const beforeShare = b?.pooledShare ?? 0;
    const afterShare = a?.pooledShare ?? 0;
    return {
      segment,
      label: SEGMENT_LABELS[segment],
      beforeTokens,
      afterTokens,
      tokensDelta: afterTokens - beforeTokens,
      beforeCostUsd,
      afterCostUsd,
      costDelta: afterCostUsd - beforeCostUsd,
      beforeShare,
      afterShare,
      shareDelta: afterShare - beforeShare,
    };
  });

  return {
    before: beforeAgg,
    after: afterAgg,
    beforeCostPerRun,
    afterCostPerRun,
    costPerRunDelta,
    costPerRunDeltaPct: beforeCostPerRun > 0 ? costPerRunDelta / beforeCostPerRun : null,
    totalCostDelta,
    totalCostDeltaPct,
    pricingComparable,
    unfinishedRunCount: { before: countUnfinished(before), after: countUnfinished(after) },
    segments,
    toolCallFrequency: diffToolCallFrequency(before, after),
  };
}

function perRun(total: number, runCount: number): number {
  return runCount > 0 ? total / runCount : 0;
}

function countUnfinished(trees: readonly (readonly RunNode[])[]): number {
  return trees.filter((tree) => tree.find((node) => node.type === 'run')?.status !== 'ok').length;
}

function countToolCallsByName(trees: readonly (readonly RunNode[])[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tree of trees) {
    for (const node of tree) {
      if (node.type !== 'tool_call') continue;
      counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
    }
  }
  return counts;
}

function diffToolCallFrequency(
  before: readonly (readonly RunNode[])[],
  after: readonly (readonly RunNode[])[],
): ToolCallFrequencyDelta[] {
  const beforeCounts = countToolCallsByName(before);
  const afterCounts = countToolCallsByName(after);
  const names = new Set([...beforeCounts.keys(), ...afterCounts.keys()]);
  const beforeRunCount = before.length || 1;
  const afterRunCount = after.length || 1;

  const rows: ToolCallFrequencyDelta[] = [...names].map((name) => {
    const beforeCount = beforeCounts.get(name) ?? 0;
    const afterCount = afterCounts.get(name) ?? 0;
    return {
      name,
      beforeCount,
      afterCount,
      beforeAvgPerRun: beforeCount / beforeRunCount,
      afterAvgPerRun: afterCount / afterRunCount,
      delta: afterCount - beforeCount,
    };
  });

  rows.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.name.localeCompare(y.name));
  return rows;
}

/* ------------------------------------------------------------------ *
 * Cost gate                                                           *
 * ------------------------------------------------------------------ */

/** The largest allowed rise in average cost per run: a fraction (0.15 is 15%) or dollars. */
export type CostLimit = { kind: 'percent'; fraction: number } | { kind: 'usd'; amount: number };

export type CostGateResult =
  | { status: 'pass' | 'fail'; limit: CostLimit }
  /** The figures cannot support a verdict. Treat it as a failure, never as a pass. */
  | { status: 'inconclusive'; limit: CostLimit; reason: string };

/** Absorbs float error, so a rise of exactly 15% is not over a 15% limit. */
const LIMIT_EPSILON = 1e-9;

/**
 * Whether "after" costs more per run than the limit allows.
 *
 * Everything that would make a side look cheaper than it was (a crash, a
 * missing price, missing usage) is inconclusive: a false green is the one
 * answer a gate must not give.
 */
export function checkCostGate(diff: VersionDiffResult, limit: CostLimit): CostGateResult {
  const reason = whyInconclusive(diff, limit);
  if (reason !== null) return { status: 'inconclusive', limit, reason };

  const over =
    limit.kind === 'percent'
      ? diff.costPerRunDelta > diff.beforeCostPerRun * (limit.fraction + LIMIT_EPSILON)
      : diff.costPerRunDelta > limit.amount * (1 + LIMIT_EPSILON);
  return { status: over ? 'fail' : 'pass', limit };
}

function whyInconclusive(diff: VersionDiffResult, limit: CostLimit): string | null {
  for (const side of ['before', 'after'] as const) {
    const agg = diff[side];
    if (agg.runCount === 0) return `there are no runs on the "${side}" side`;
    const unfinished = diff.unfinishedRunCount[side];
    if (unfinished > 0) {
      return `${unfinished} of ${agg.runCount} run(s) on the "${side}" side did not finish, so their cost is incomplete`;
    }
    if (agg.llmCallCount === 0) return `the runs on the "${side}" side made no model calls`;
    if (agg.unpricedCallCount > 0) {
      return `${agg.unpricedCallCount} call(s) on the "${side}" side used a model with no price on file`;
    }
    if (agg.missingUsageCallCount > 0) {
      return `${agg.missingUsageCallCount} call(s) on the "${side}" side reported no token usage`;
    }
  }
  if (!diff.pricingComparable) return 'the two sides are not priced on the same basis';
  if (limit.kind === 'percent' && diff.beforeCostPerRun <= 0) {
    return 'the "before" side cost nothing, so a percentage of it means nothing';
  }
  return null;
}

export function formatCostGate(diff: VersionDiffResult, gate: CostGateResult): string {
  const limit =
    gate.limit.kind === 'percent' ? `${Number((gate.limit.fraction * 100).toFixed(6))}%` : usd(gate.limit.amount);
  if (gate.status === 'inconclusive') return `cost gate: NO VERDICT — ${gate.reason}.`;

  const pct = diff.costPerRunDeltaPct;
  const change =
    signed(diff.costPerRunDelta, usd) + (pct === null ? '' : `, ${signed(pct * 100, (v) => `${v.toFixed(1)}%`)}`);
  const hypothetical = diff.after.pricedAsModel === null ? '' : `, priced as ${diff.after.pricedAsModel}`;
  return `cost gate: ${gate.status === 'fail' ? 'FAIL' : 'PASS'} — cost per run ${change} (limit ${limit}${hypothetical})`;
}

/* ------------------------------------------------------------------ *
 * Terminal output                                                     *
 * ------------------------------------------------------------------ */

export function formatVersionDiff(diff: VersionDiffResult): string {
  const lines: string[] = [];
  const beforeLabel = diff.before.runName ? `"${diff.before.runName}"` : `${diff.before.runCount} run(s)`;
  const afterLabel = diff.after.runName ? `"${diff.after.runName}"` : `${diff.after.runCount} run(s)`;
  lines.push(`version diff:  before = ${beforeLabel} (${diff.before.runCount} run(s))  →  after = ${afterLabel} (${diff.after.runCount} run(s))`);

  const unpriced = diff.before.unpricedCallCount + diff.after.unpricedCallCount;
  if (unpriced > 0) {
    lines.push(
      `  ⚠⚠ COST NOT COMPARABLE — ${unpriced} call(s) used a model with no price on file, so their cost ` +
        'reads $0. Compare the token columns, or re-run with --price-as <known-model>. ⚠⚠',
    );
  }
  const missingUsage = diff.before.missingUsageCallCount + diff.after.missingUsageCallCount;
  if (missingUsage > 0) {
    lines.push(
      `  ⚠⚠ COST NOT COMPARABLE — ${missingUsage} call(s) reported no token usage, so their cost is missing. ⚠⚠`,
    );
  }
  if (!diff.pricingComparable && unpriced + missingUsage === 0) {
    lines.push(
      '  ⚠⚠ PRICING BASES DIFFER between before/after — some combination of mixed, real, and ' +
        'hypothetical-under-different-models. The cost delta below compares incompatible numbers ' +
        'and is not meaningful. ⚠⚠',
    );
  }

  lines.push(
    `  cost per run: ${usd(diff.beforeCostPerRun)} → ${usd(diff.afterCostPerRun)}  ` +
      `(${signed(diff.costPerRunDelta, usd)}` +
      (diff.costPerRunDeltaPct !== null
        ? `, ${signed(diff.costPerRunDeltaPct * 100, (v) => `${v.toFixed(1)}%`)}`
        : '') +
      ')',
  );
  lines.push(`  total cost: ${usd(diff.before.totalCostUsd)} → ${usd(diff.after.totalCostUsd)}`);

  lines.push('  input by segment (avg per run):');
  lines.push(
    '    ' + pad('segment', 22) + pad('before', 11) + pad('after', 11) + pad('Δ tokens', 12) + 'Δ cost',
  );
  for (const segment of diff.segments) {
    const beforeTokens = perRun(segment.beforeTokens, diff.before.runCount);
    const afterTokens = perRun(segment.afterTokens, diff.after.runCount);
    if (beforeTokens < 0.5 && afterTokens < 0.5) continue;
    const costDelta =
      perRun(segment.afterCostUsd, diff.after.runCount) - perRun(segment.beforeCostUsd, diff.before.runCount);
    lines.push(
      '    ' +
        pad(segment.label, 22) +
        pad(int(beforeTokens), 11) +
        pad(int(afterTokens), 11) +
        pad(signed(afterTokens - beforeTokens, int), 12) +
        signed(costDelta, usd),
    );
  }

  if (diff.toolCallFrequency.length > 0) {
    lines.push('  tool call frequency (avg per run, before → after):');
    for (const tool of diff.toolCallFrequency) {
      lines.push(
        `    ${pad(tool.name, 22)}${tool.beforeAvgPerRun.toFixed(1)} → ${tool.afterAvgPerRun.toFixed(1)}` +
          `  (${signed(tool.delta, (v) => `${v}`)} total call(s))`,
      );
    }
  } else {
    lines.push('  tool call frequency: no tool calls on either side');
  }

  return lines.join('\n');
}

function signed(value: number, format: (value: number) => string): string {
  return value >= 0 ? `+${format(value)}` : format(value);
}

function int(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function usd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? `${text} ` : text.padEnd(width);
}
