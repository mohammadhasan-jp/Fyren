/**
 * From 2027-01-12 Gemini 4 bills cache writes at 1.25x, but its usage response
 * has no field for how many tokens were written. The cost is therefore a lower
 * bound, and the report must say by how much it could be higher.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { aggregateCostBreakdown, costBreakdown, formatAggregateCostBreakdown, formatCostBreakdown } from '../src/index.ts';
import { estimateCost, rateFor } from '../src/pricing.ts';
import type { RunNode } from '../src/index.ts';

const BEFORE = Date.parse('2027-01-11T12:00:00Z');
const AFTER = Date.parse('2027-01-13T12:00:00Z');
const none = { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 };

function run(at: number, model: string, tokens: Partial<typeof none>): RunNode[] {
  const base: RunNode = {
    id: 'run', parentId: null, rootId: 'run', type: 'run', name: 'agent', status: 'ok', startedAt: at,
    endedAt: at + 1, durationMs: 1, tokens: none, costUsd: 0, provider: null, model: null,
    cacheSupported: true, error: null, metadata: {}, inputComposition: null,
  };
  return [base, { ...base, id: 'call', parentId: 'run', type: 'llm_call', model, tokens: { ...none, ...tokens } }];
}
const near = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

test('every Gemini 4 model pays 1.25x for writes from 2027-01-12, and nothing else changes', () => {
  for (const id of ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium']) {
    const before = rateFor(id, BEFORE)!;
    const after = rateFor(id, AFTER)!;
    assert.equal(before.cacheWriteMultiplier, 1, id);
    assert.equal(after.cacheWriteMultiplier, 1.25, id);
    assert.deepEqual([after.input, after.output, after.cacheReadMultiplier], [before.input, before.output, 0.05], id);
  }
  assert.equal(rateFor('gemini-3.8-flash', AFTER)!.cacheWriteMultiplier, 1, 'Gemini 3 keeps free writes');
});

test('a reported write is priced by the date of the call', () => {
  // 10,000 tokens on neon at $3/M: $0.03, then $0.0375.
  near(estimateCost('gemini-4-neon', { ...none, cacheWrite: 10_000 }, BEFORE), 0.03);
  near(estimateCost('gemini-4-neon', { ...none, cacheWrite: 10_000 }, AFTER), 0.0375);
});

test('an unreported write is shown as a possible extra cost, not added to the total', () => {
  // 8,000 unread tokens on neon: $0.024, plus at most a quarter of that.
  const report = costBreakdown(run(AFTER, 'gemini-4-neon', { input: 8000, cacheRead: 2000 }));
  near(report.totalCostUsd, 0.024 + 0.0003);
  near(report.possibleCacheWriteUsd, 0.006);
  assert.match(formatCostBreakdown(report), /up to \$0\.006000 more/);
  const both = aggregateCostBreakdown([report, report]);
  near(both.possibleCacheWriteUsd, 0.012);
  assert.match(formatAggregateCostBreakdown(both), /up to \$0\.012000 more/);
});

test('no extra cost is suggested where there cannot be one', () => {
  const extra = (at: number, model: string, tokens: Partial<typeof none>): number =>
    costBreakdown(run(at, model, tokens)).possibleCacheWriteUsd;
  assert.equal(extra(BEFORE, 'gemini-4-neon', { input: 8000 }), 0, 'before the change');
  assert.equal(extra(AFTER, 'gemini-4-neon', { input: 4000 }), 0, 'below the 4,096-token minimum');
  assert.equal(extra(AFTER, 'gemini-4-neon', { input: 8000, cacheWrite: 5000 }), 0, 'the write was reported');
  assert.equal(extra(AFTER, 'gemini-3.8-flash', { input: 8000 }), 0, 'Gemini 3');
  assert.equal(extra(AFTER, 'claude-opus-5-6', { input: 8000 }), 0, 'Anthropic reports its writes');
  const clean = formatCostBreakdown(costBreakdown(run(BEFORE, 'gemini-4-neon', { input: 8000 })));
  assert.doesNotMatch(clean, /more/);
});
