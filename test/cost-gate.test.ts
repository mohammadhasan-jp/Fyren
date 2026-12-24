/**
 * `fyren diff --fail-over`: the cost gate for CI.
 *
 * Exit codes are the contract: 0 within the limit, 2 over it, 1 when no
 * verdict is possible. A gate that cannot tell must never exit 0.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli/index.ts';
import { createProfiler } from '../src/index.ts';

interface Runs {
  name: string;
  /** Input tokens of one run each. Opus 5 input is $5/M, so 1,000 tokens is $0.005. */
  input: number[];
  model?: string;
  crashed?: boolean;
  unfinished?: boolean;
}

function record(dbPath: string, sets: Runs[]): void {
  const profiler = createProfiler({ dbPath });
  for (const { name, input, model = 'claude-opus-5', crashed, unfinished } of sets) {
    for (const tokens of input) {
      const run = profiler.startRun(name);
      run
        .startLlmCall(model, { model })
        .end({ tokens: { input: tokens, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 } });
      if (!unfinished) run.end(crashed ? { error: new Error('boom') } : {});
    }
  }
  profiler.close();
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fyren-gate-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['--no-color', ...args], { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** Records the two sides in one database and gates them. */
async function gate(before: Omit<Runs, 'name'>, after: Omit<Runs, 'name'>, limit: string, extra: string[] = []) {
  let result = { code: -1, out: '', err: '' };
  await withDir(async (dir) => {
    const db = path.join(dir, 'runs.db');
    record(db, [{ name: 'v1', ...before }, { name: 'v2', ...after }]);
    result = await cli(['diff', '--db', db, '--before', 'v1', '--after', 'v2', '--fail-over', limit, ...extra]);
  });
  return result;
}

test('a rise above the limit exits 2 and says by how much', async () => {
  const result = await gate({ input: [1000] }, { input: [1200] }, '15%');
  assert.equal(result.code, 2);
  assert.match(result.out, /cost gate: FAIL/);
  assert.match(result.out, /20\.0%/);
  assert.match(result.out, /limit 15%/);
});

test('a rise within the limit, or a drop, exits 0', async () => {
  const within = await gate({ input: [1000] }, { input: [1100] }, '15%');
  assert.equal(within.code, 0);
  assert.match(within.out, /cost gate: PASS/);
  assert.equal((await gate({ input: [1000] }, { input: [500] }, '0%')).code, 0);
});

test('a rise of exactly the limit is not over it', async () => {
  assert.equal((await gate({ input: [1000] }, { input: [1150] }, '15%')).code, 0);
});

test('cost is compared per run, so more runs is not a regression', async () => {
  assert.equal((await gate({ input: [1000] }, { input: [1000, 1000, 1000] }, '5%')).code, 0);
});

test('the limit can be an amount per run', async () => {
  // +1,000 tokens is +$0.005.
  assert.equal((await gate({ input: [1000] }, { input: [2000] }, '0.004usd')).code, 2);
  assert.equal((await gate({ input: [1000] }, { input: [2000] }, '0.006usd')).code, 0);
});

test('a limit without a unit is refused rather than guessed', async () => {
  // "$0.01" is refused too: a shell expands $0 before fyren sees it.
  for (const bad of ['15', '', '%', '-5%', '$0.01', 'abc%', '1e999%']) {
    const result = await cli(['diff', '--before', 'a', '--after', 'b', `--fail-over=${bad}`]);
    assert.equal(result.code, 1, `"${bad}" should be refused`);
    assert.match(result.err, /--fail-over/);
  }
});

test('--fail-over on a command that cannot gate is an error, not silently ignored', async () => {
  const result = await cli(['waste', '--fail-over', '5%']);
  assert.equal(result.code, 1);
  assert.match(result.err, /only.*diff/);
});

test('no verdict, no green build', async () => {
  const one = { input: [1000] };
  const cases: Array<[string, Omit<Runs, 'name'>, Omit<Runs, 'name'>, RegExp]> = [
    ['no price for the model', one, { input: [1000], model: 'mystery-model' }, /no price/],
    ['no usage reported', one, { input: [0] }, /no token usage/],
    ['no runs recorded', one, { input: [] }, /no runs/],
    ['a crashed run looks cheap', one, { input: [100], crashed: true }, /did not finish/],
    ['a run still going looks cheap', one, { input: [100], unfinished: true }, /did not finish/],
  ];
  for (const [label, before, after, reason] of cases) {
    const result = await gate(before, after, '15%');
    assert.equal(result.code, 1, label);
    assert.match(result.err, reason, label);
    assert.doesNotMatch(result.out, /PASS/, label);
  }
});

test('runs without a single model call have no cost to compare', async () => {
  await withDir(async (dir) => {
    const db = path.join(dir, 'runs.db');
    record(db, [{ name: 'v1', input: [1000] }]);
    const profiler = createProfiler({ dbPath: db });
    profiler.startRun('v2').end();
    profiler.close();
    const result = await cli(['diff', '--db', db, '--before', 'v1', '--after', 'v2', '--fail-over', '15%']);
    assert.equal(result.code, 1);
    assert.match(result.err, /no model calls/);
  });
});

test('comparing a set of runs with itself is refused', async () => {
  await withDir(async (dir) => {
    const db = path.join(dir, 'runs.db');
    record(db, [{ name: 'v1', input: [1000] }]);
    const result = await cli(['diff', '--db', db, '--before', 'v1', '--after', 'v1', '--fail-over', '15%']);
    assert.equal(result.code, 1);
    assert.match(result.err, /same runs/);
  });
});

test('--before-db compares two databases, where both branches use one run name', async () => {
  await withDir(async (dir) => {
    const main = path.join(dir, 'main.db');
    const pr = path.join(dir, 'pr.db');
    record(main, [{ name: 'agent', input: [1000] }]);
    record(pr, [{ name: 'agent', input: [1500] }]);

    const all = await cli(['diff', '--before-db', main, '--db', pr, '--fail-over', '15%']);
    assert.equal(all.code, 2, all.err);
    assert.match(all.out, /50\.0%/);
    const named = await cli(['diff', '--before-db', main, '--db', pr, '--name', 'agent', '--fail-over', '60%']);
    assert.equal(named.code, 0, named.err);
  });
});

test('a mistyped --before-db is reported, not created', async () => {
  await withDir(async (dir) => {
    const pr = path.join(dir, 'pr.db');
    const typo = path.join(dir, 'typo.db');
    record(pr, [{ name: 'agent', input: [1000] }]);
    const result = await cli(['diff', '--before-db', typo, '--db', pr]);
    assert.equal(result.code, 1);
    assert.match(result.err, /typo\.db/);
    assert.equal(existsSync(typo), false);
  });
});

test('--json carries the verdict and keeps the exit code', async () => {
  const over = await gate({ input: [1000] }, { input: [1200] }, '15%', ['--json']);
  assert.equal(over.code, 2);
  assert.equal(JSON.parse(over.out).gate.status, 'fail');

  const unknown = await gate({ input: [1000] }, { input: [] }, '15%', ['--json']);
  assert.equal(unknown.code, 1);
  assert.equal(JSON.parse(unknown.out).gate.status, 'inconclusive');
});

test('without --fail-over, diff never fails on a rise', async () => {
  await withDir(async (dir) => {
    const db = path.join(dir, 'runs.db');
    record(db, [{ name: 'v1', input: [1000] }, { name: 'v2', input: [9000] }]);
    const result = await cli(['diff', '--db', db, '--before', 'v1', '--after', 'v2']);
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.out, /cost gate/);
  });
});
