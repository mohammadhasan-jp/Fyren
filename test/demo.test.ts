/**
 * `fyren demo`: a full report for someone who has not recorded anything yet.
 * It must never touch the user's own database or look like their real spend.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli/index.ts';

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['--no-color', ...args], { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const leftovers = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('fyren-demo-'));

test('demo shows the breakdown, the waste and the fix, labelled as sample data', async () => {
  const result = await cli(['demo']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /SAMPLE DATA/);
  assert.match(result.out, /system prompt/);
  assert.match(result.out, /total avoidable/);
  assert.match(result.out, /cost per run/);
  assert.match(result.out, /wrapAnthropic/, 'ends with how to record a real run');
});

test('demo writes nothing to the database it was pointed at, and cleans up after itself', async () => {
  const before = leftovers();
  const dir = mkdtempSync(path.join(tmpdir(), 'fyren-test-'));
  try {
    const db = path.join(dir, 'mine.db');
    assert.equal((await cli(['demo', '--db', db])).code, 0);
    assert.equal(existsSync(db), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(leftovers(), before);
});

test('the avoidable amount is what the cached version of the same agent actually saves', async () => {
  const { waste, diff } = JSON.parse((await cli(['demo', '--json'])).out);
  const saved = diff.before.totalCostUsd - diff.after.totalCostUsd;
  assert.ok(saved > 0);
  assert.ok(Math.abs(waste.totalAvoidableCostUsd - saved) < 1e-9, `${waste.totalAvoidableCostUsd} vs ${saved}`);
});

test('the numbers are the same on every run', async () => {
  const totals = async (): Promise<number> => JSON.parse((await cli(['demo', '--json'])).out).waste.totalAvoidableCostUsd;
  assert.equal(await totals(), await totals());
});

test('an empty database points at the demo', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fyren-test-'));
  try {
    assert.match((await cli(['--db', path.join(dir, 'empty.db')])).out, /fyren demo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
