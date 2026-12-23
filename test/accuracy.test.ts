/**
 * Numbers that used to be wrong while looking right.
 *
 * Every expected value here is a worked example or a figure copied from the
 * provider's own documentation (read 2026-12-23), never re-derived the way the
 * code derives it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createProfiler, formatVersionDiff, formatAggregateCostBreakdown, formatCostBreakdown } from '../src/index.ts';
import type { InputComposition, SegmentSizes, TokenBreakdown } from '../src/index.ts';
import { estimateCost, rateFor } from '../src/pricing.ts';
import { tokensFromGeminiUsage } from '../src/providers/gemini.ts';

function chars(sizes: Partial<SegmentSizes>): InputComposition {
  return {
    chars: { toolDefs: 0, system: 0, history: 0, toolResults: 0, latest: 0, ...sizes },
    tokens: null,
    source: 'chars',
  };
}

type RecordedCall = { model: string; tokens: Partial<TokenBreakdown>; sizes?: Partial<SegmentSizes> };

function recorded(runs: Array<{ name: string; calls: RecordedCall[] }>) {
  const profiler = createProfiler({ dbPath: ':memory:' });
  const ids = runs.map(({ name, calls }) => {
    const run = profiler.startRun(name);
    for (const call of calls) {
      run.startLlmCall(call.model).end({
        model: call.model,
        tokens: call.tokens,
        inputComposition: chars(call.sizes ?? { latest: 1 }),
      });
    }
    run.end();
    return run.id;
  });
  return { profiler, ids };
}

/* ------------------------------ cache split ------------------------------ */

test('cache reads fill the prompt prefix and writes continue after them', () => {
  // The usual multi-turn shape: a 10k system prompt is read from cache, and the
  // 1k history + 1k newest message behind it are written for next time.
  const { profiler, ids } = recorded([
    {
      name: 'multi-turn',
      calls: [
        {
          model: 'claude-sonnet-4-6', // $3 / 1M input
          tokens: { cacheRead: 10_000, cacheWrite: 2_000 },
          sizes: { system: 40_000, history: 4_000, latest: 4_000 },
        },
      ],
    },
  ]);
  const breakdown = profiler.costBreakdown(ids[0]!);
  const of = (name: string) => breakdown.segments.find((s) => s.segment === name)!;

  assert.equal(Math.round(of('system').cacheReadTokens), 10_000);
  assert.equal(Math.round(of('system').cacheWriteTokens), 0);
  assert.equal(of('system').costUsd.toFixed(6), '0.003000'); // 10k * $3 * 0.1
  assert.equal(Math.round(of('history').cacheWriteTokens), 1_000);
  assert.equal(of('history').costUsd.toFixed(6), '0.003750'); // 1k * $3 * 1.25
  assert.equal(of('latest').costUsd.toFixed(6), '0.003750');
  profiler.close();
});

test('WRITING the newest message to cache is normal, so it raises no uncertainty flag', () => {
  const { profiler, ids } = recorded([
    {
      name: 'r',
      calls: [
        { model: 'claude-sonnet-4-6', tokens: { cacheRead: 900, cacheWrite: 100 }, sizes: { system: 900, latest: 100 } },
      ],
    },
  ]);
  assert.equal(profiler.costBreakdown(ids[0]!).cacheBoundaryUncertain, false);
  profiler.close();
});

/* ------------------------------- Gemini ---------------------------------- */

test('Gemini thinking tokens are billed as output', () => {
  // API reference: total = prompt + tool-use prompt + thoughts + candidates.
  const tokens = tokensFromGeminiUsage({
    promptTokenCount: 100,
    toolUsePromptTokenCount: 20,
    candidatesTokenCount: 50,
    thoughtsTokenCount: 950,
    totalTokenCount: 1120,
  });
  assert.equal(tokens.output, 1000);
  assert.equal(tokens.input, 120);
  assert.equal(tokens.thinking, 950);
});

/* ------------------------------- pricing --------------------------------- */

const price = (model: string) => {
  const rate = rateFor(model);
  return rate ? [rate.input, rate.output, rate.cacheReadMultiplier] : null;
};

test('current models carry their published input, output and cache-read rates', () => {
  assert.deepEqual(price('claude-sonnet-5'), [2, 10, 0.1]);
  assert.deepEqual(price('claude-opus-5-6'), [4, 20, 0.05]);
  assert.deepEqual(price('claude-sonnet-5-6'), [2, 10, 0.05]);
  assert.deepEqual(price('claude-fable-5-2'), [8, 40, 0.025]);
  assert.deepEqual(price('claude-haiku-5-5'), [0.1, 0.5, 0.1]);
  assert.deepEqual(price('gpt-6.2-sol'), [2, 10, 0.05]);
  assert.deepEqual(price('gpt-5.4-mini'), [0.75, 4.5, 0.1]);
  assert.deepEqual(price('gpt-5-mini'), [0.25, 2, 0.1]);
  assert.deepEqual(price('gpt-4o-mini'), [0.15, 0.6, 0.5]);
  assert.deepEqual(price('gemini-2.5-flash-lite'), [0.1, 0.4, 0.1]);
  assert.deepEqual(price('gemini-4-neon'), [3, 15, 0.05]);
});

test('a sibling model is never priced by a shorter name it happens to start with', () => {
  assert.equal(rateFor('claude-opus-5-9'), null);
  assert.equal(rateFor('gpt-5-turbo-imaginary'), null);
  assert.equal(rateFor('gemini-2.5-flash-image'), null);
});

test('gateway, Bedrock, Vertex and dated ids all reach the same model', () => {
  const expected = [3, 15, 0.1];
  for (const id of [
    'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-5@20250929',
    'anthropic/claude-sonnet-4-5',
    'anthropic/claude-sonnet-4.5',
    'anthropic.claude-sonnet-4-5-20250929-v1:0',
    'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'claude-sonnet-4-5-v2@20250929',
  ]) {
    assert.deepEqual(price(id), expected, id);
  }
  assert.deepEqual(price('openai/gpt-4.1-2025-04-14'), [2, 8, 0.25]);
});

test('long prompts move to the published long-context rate', () => {
  const cost = (model: string, input: number) =>
    estimateCost(model, { input, output: 0, cacheRead: 0, cacheWrite: 0 }).toFixed(4);
  assert.equal(cost('claude-haiku-5-5', 100_000), '0.0100');
  assert.equal(cost('claude-haiku-5-5', 200_000), '0.1000'); // $0.50 / 1M above 100k
  assert.equal(cost('gpt-6.2-sol', 300_000), '1.2000'); // $4 / 1M above 272k
});

test('an announced price change applies from its date, not before', () => {
  assert.equal(rateFor('gemini-3.8-flash', Date.parse('2026-12-31T00:00:00Z'))?.input, 0.75);
  assert.equal(rateFor('gemini-3.8-flash', Date.parse('2027-01-02T00:00:00Z'))?.input, 1.5);
});

/* ----------------------------- version diff ------------------------------ */

const oneCall = (model = 'claude-sonnet-4-6'): RecordedCall => ({ model, tokens: { input: 1_000 }, sizes: { system: 100 } });

test('identical runs compare as unchanged however many were recorded on each side', () => {
  const { profiler } = recorded([
    ...Array.from({ length: 2 }, () => ({ name: 'v1', calls: [oneCall()] })),
    ...Array.from({ length: 6 }, () => ({ name: 'v2', calls: [oneCall()] })),
  ]);
  const diff = profiler.versionDiff({ before: { name: 'v1' }, after: { name: 'v2' } });

  assert.equal(diff.beforeCostPerRun.toFixed(6), '0.003000');
  assert.equal(diff.afterCostPerRun.toFixed(6), '0.003000');
  assert.ok(Math.abs(diff.costPerRunDelta) < 1e-12);
  assert.ok(Math.abs(diff.costPerRunDeltaPct!) < 1e-9);

  const text = formatVersionDiff(diff);
  assert.match(text, /cost per run: \$0\.003000 → \$0\.003000/);
  assert.doesNotMatch(text, /200\.0%/);
  profiler.close();
});

test('a model with no known price is not reported as a saving', () => {
  const { profiler } = recorded([
    { name: 'v1', calls: [oneCall()] },
    { name: 'v3', calls: [oneCall('some-unknown-model')] },
  ]);
  const diff = profiler.versionDiff({ before: { name: 'v1' }, after: { name: 'v3' } });

  assert.equal(diff.pricingComparable, false);
  assert.equal(diff.after.unpricedCallCount, 1);
  assert.match(formatVersionDiff(diff), /1 call\(s\) used a model with no price on file/);
  assert.match(formatAggregateCostBreakdown(diff.after), /no price on file/);
  profiler.close();
});

test('a side with calls that reported no usage is not reported as cheaper', () => {
  const { profiler } = recorded([
    { name: 'v1', calls: [oneCall(), oneCall()] },
    { name: 'v2', calls: [oneCall(), { model: 'claude-sonnet-4-6', tokens: {} }] },
  ]);
  const diff = profiler.versionDiff({ before: { name: 'v1' }, after: { name: 'v2' } });
  assert.equal(diff.pricingComparable, false);
  assert.match(formatVersionDiff(diff), /1 call\(s\) reported no token usage/);
  profiler.close();
});

test('a successful call that reported no usage is called out, not shown as free', () => {
  const { profiler, ids } = recorded([{ name: 'r', calls: [oneCall(), { model: 'claude-sonnet-4-6', tokens: {} }] }]);
  const breakdown = profiler.costBreakdown(ids[0]!);
  assert.equal(breakdown.missingUsageCallCount, 1);
  assert.match(formatCostBreakdown(breakdown), /1 call\(s\) reported no token usage/);
  profiler.close();
});
