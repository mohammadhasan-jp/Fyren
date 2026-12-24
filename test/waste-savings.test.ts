/**
 * Waste Detection, pattern #1: is the reported saving one the caller could
 * actually have had? Expected dollar figures are worked by hand from the
 * providers' published rates, never derived from the code under test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { detectWaste, aggregateWaste, formatWasteReport } from '../src/analysis/waste-detection.ts';
import type { StaticContentWasteFinding } from '../src/analysis/waste-detection.ts';
import type { RunNode, SegmentSizes } from '../src/index.ts';

const MINUTE = 60_000;

interface Call {
  at: number;
  /** How long the call took; the next call can only read its cache after that. */
  took?: number;
  model?: string;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  sizes: Partial<SegmentSizes>;
}

function run(calls: Call[]): RunNode[] {
  const base = {
    rootId: 'run', status: 'ok' as const, durationMs: 1, costUsd: 0, provider: 'anthropic',
    cacheSupported: true, error: null, metadata: {}, inputComposition: null,
  };
  const none = { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 };
  return [
    { ...base, id: 'run', parentId: null, type: 'run', name: 'agent', model: null, startedAt: 0, endedAt: 1, tokens: none },
    ...calls.map((call, i): RunNode => ({
      ...base,
      id: `call-${i}`,
      parentId: 'run',
      type: 'llm_call',
      name: 'call',
      model: call.model ?? 'claude-opus-5',
      startedAt: call.at,
      endedAt: call.at + (call.took ?? 1000),
      tokens: { ...none, input: call.input ?? 0, cacheRead: call.cacheRead ?? 0, cacheWrite: call.cacheWrite ?? 0 },
      inputComposition: {
        chars: { toolDefs: 0, system: 0, history: 0, toolResults: 0, latest: 0, ...call.sizes },
        tokens: null,
        source: 'chars',
      },
    })),
  ];
}

const plain = (at: number, system: number, extra: Partial<Call> = {}): Call => ({
  at, input: system, sizes: { system }, ...extra,
});
const statics = (tree: RunNode[], priceAs?: string): StaticContentWasteFinding[] =>
  detectWaste(tree, priceAs ? { priceAs } : {}).findings.filter(
    (f): f is StaticContentWasteFinding => f.type === 'uncached_static_content',
  );
const near = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('a prompt below the model\'s minimum is not waste: no provider would have cached it', () => {
  const short = run([0, 1, 2, 3, 4].map((i) => plain(i * 2000, 100)));
  assert.deepEqual(statics(short), []);
});

test('the minimum is the model\'s own: 2,000 tokens cache on Opus 5 but not on Haiku 4.5', () => {
  const calls = (model: string) => run([plain(0, 2000, { model }), plain(2000, 2000, { model })]);
  assert.equal(statics(calls('claude-opus-5')).length, 1);
  assert.deepEqual(statics(calls('claude-haiku-4-5')), []);
});

test('priceAs applies the minimum of the model being priced', () => {
  const local = run([plain(0, 2000, { model: 'qwen2.5:3b' }), plain(2000, 2000, { model: 'qwen2.5:3b' })]);
  assert.deepEqual(statics(local, 'claude-haiku-4-5'), []);
  assert.equal(statics(local, 'claude-opus-5').length, 1);
});

test('tools and system reach the minimum together, since one breakpoint covers both', () => {
  const call = (at: number): Call => ({ at, input: 600, sizes: { toolDefs: 300, system: 300 } });
  const tree = run([call(0), call(2000)]);
  assert.deepEqual(statics(tree).map((f) => f.segment), ['toolDefs', 'system']);
  assert.equal(detectWaste(tree).belowCacheMinimum, null, 'the tools were counted, so no "too short" note');
});

test('the saving is net of the 1.25x write the first call would have paid', () => {
  // 5,000 tokens twice at $5/M: $0.05 as billed; write + read is $0.03125 + $0.0025.
  const [finding] = statics(run([plain(0, 5000), plain(2000, 5000)]));
  near(finding!.avoidableCostUsd, 0.01625);
  assert.equal(finding!.wastedTokens, 5000);
});

test('calls further apart than the cache lifetime could not have shared a cache', () => {
  assert.deepEqual(statics(run([plain(0, 5000), plain(6 * MINUTE, 5000)])), []);
  assert.equal(statics(run([plain(0, 5000), plain(4 * MINUTE, 5000)])).length, 1);
});

test('the lifetime runs from the start of the request, and each use renews it', () => {
  // The first response took 4 minutes, so 90 seconds after it ends the entry is gone.
  assert.deepEqual(statics(run([plain(0, 5000, { took: 4 * MINUTE }), plain(5.5 * MINUTE, 5000)])), []);
  const chain = statics(run([plain(0, 5000), plain(4 * MINUTE, 5000), plain(8 * MINUTE, 5000)]));
  assert.equal(chain[0]!.uncachedRecurrences, 2);
});

test('OpenAI keeps an entry 30 minutes from GPT-5.6 on', () => {
  const calls = (model: string) => run([plain(0, 5000, { model }), plain(20 * MINUTE, 5000, { model })]);
  assert.equal(statics(calls('gpt-6-sol')).length, 1);
  assert.deepEqual(statics(calls('gpt-5')), []);
});

test('parallel calls cannot read a cache the first of them is still writing', () => {
  const parallel = run([0, 1, 2].map((i) => plain(i, 5000, { took: 3000 })));
  assert.deepEqual(statics(parallel), []);
});

test('two models never share a cache', () => {
  assert.deepEqual(
    statics(run([plain(0, 5000), plain(2000, 5000, { model: 'claude-sonnet-5' })])),
    [],
  );
});

test('a system prompt cannot be read from cache once the tools before it change', () => {
  const call = (at: number, toolDefs: number): Call => ({ at, input: toolDefs + 5000, sizes: { toolDefs, system: 5000 } });
  assert.deepEqual(statics(run([call(0, 1000), call(2000, 1200)])), []);
});

test('unchanged tools still count when only the system prompt changes', () => {
  const call = (at: number, system: number): Call => ({ at, input: 2000 + system, sizes: { toolDefs: 2000, system } });
  assert.deepEqual(statics(run([call(0, 1000), call(2000, 1200)])).map((f) => f.segment), ['toolDefs']);
});

test('a cache rewritten on every call and never read is waste, and says so', () => {
  // 10,000 tokens at $5/M: a rewrite is $0.0625, a read $0.005.
  const tree = run([0, 1, 2].map((i) => ({ at: i * 2000, cacheWrite: 10_000, sizes: { system: 10_000 } })));
  const [finding] = statics(tree);
  near(finding!.avoidableCostUsd, 2 * (0.0625 - 0.005));
  assert.equal(finding!.rewrittenTokens, 20_000);
  assert.match(formatWasteReport(detectWaste(tree)), /written to the cache again/);
});

test('a well-cached run is clean even when the character split is slightly off', () => {
  // The real static prefix is 5,000 tokens; characters estimate it at 5,454.
  const call = (at: number, usage: Partial<Call>): Call => ({ at, input: 1000, sizes: { system: 10_000, latest: 1000 }, ...usage });
  assert.deepEqual(statics(run([call(0, { cacheWrite: 5000 }), call(2000, { cacheRead: 5000 })])), []);
});

test('a read that outlived the default lifetime is not charged as a miss', () => {
  const calls: Call[] = [
    { at: 0, cacheWrite: 5000, sizes: { system: 5000 } },
    { at: 30 * MINUTE, cacheRead: 5000, sizes: { system: 5000 } },
  ];
  assert.deepEqual(statics(run(calls)), []);
});

test('no finding when caching would have cost more than it saved', () => {
  // One hit saves 0.9x; four expired entries cost 0.25x each to write again.
  const at = [0, 1, 11, 21, 31].map((m) => m * MINUTE);
  assert.deepEqual(statics(run(at.map((t) => plain(t, 5000)))), []);
});

test('a model with no cached-input price has nothing to save', () => {
  const model = 'gpt-5-pro';
  assert.deepEqual(statics(run([plain(0, 5000, { model }), plain(2000, 5000, { model })])), []);
});

test('repeated content that is too short is mentioned, not counted', () => {
  const report = detectWaste(run([plain(0, 2000), plain(2000, 2000)]), { priceAs: 'claude-haiku-4-5' });
  assert.deepEqual(report.belowCacheMinimum, { prefixTokens: 2000, minimumTokens: 4096 });
  assert.equal(report.totalAvoidableCostUsd, 0);
  assert.match(formatWasteReport(report), /no waste detected[\s\S]*2,000 tokens[\s\S]*4,096/);
});

test('the roll-up keeps the rewritten tokens', () => {
  const tree = run([0, 1].map((i) => ({ at: i * 2000, cacheWrite: 10_000, sizes: { system: 10_000 } })));
  const [finding] = aggregateWaste([detectWaste(tree), detectWaste(tree)]).findings;
  assert.ok(finding?.type === 'uncached_static_content');
  assert.equal(finding.totalRewrittenTokens, 20_000);
});
