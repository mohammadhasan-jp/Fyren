/**
 * Recording must survive the conditions real programs run under: several
 * processes on one database, read-only filesystems, odd metadata, and scripts
 * that simply end without calling close().
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createProfiler } from '../src/index.ts';
import { DatabaseSync } from '../src/sqlite.ts';
import { runCli } from '../src/cli/index.ts';

const LIB = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fyren-reliability-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function runScript(source: string, ...args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-', ...args]);
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(source);
  });
}

test('several processes sharing one database lose nothing', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'runs.db'); // not created up front: they also race to create it
    const worker = `
      import { createProfiler } from '${LIB}';
      const p = createProfiler({ dbPath: process.argv[2], flushIntervalMs: 5 });
      for (let i = 0; i < 60; i++) {
        const run = p.startRun('w');
        run.startLlmCall('m').end({ tokens: { input: 1 } });
        run.end();
        await new Promise((r) => setTimeout(r, 2));
      }
      p.close();`;
    const results = await Promise.all(Array.from({ length: 4 }, () => runScript(worker, dbPath)));
    for (const result of results) assert.deepEqual(result, { code: 0, stderr: '' });

    const profiler = createProfiler({ dbPath });
    const runs = profiler.listRuns({ limit: 1000 });
    assert.equal(runs.length, 240);
    assert.ok(runs.every((r) => r.status === 'ok'));
    profiler.close();
  });
});

test('a script that ends without close() still keeps its last events', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'runs.db');
    const result = await runScript(
      `import { createProfiler } from '${LIB}';
       await createProfiler({ dbPath: process.argv[2] }).run('forgot-to-close', () => {});`,
      dbPath,
    );
    assert.equal(result.code, 0);

    const profiler = createProfiler({ dbPath });
    assert.deepEqual(profiler.listRuns().map((r) => [r.name, r.status]), [['forgot-to-close', 'ok']]);
    profiler.close();
  });
});

test('an unusable database path disables recording instead of crashing the program', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'a-file');
    writeFileSync(file, '');
    const dbPath = path.join(file, 'runs.db'); // a directory cannot live under a file

    const errors: unknown[] = [];
    const profiler = createProfiler({ dbPath, onError: (err) => errors.push(err) });
    const answer = await profiler.run('agent', () => 42);
    assert.equal(answer, 42);
    assert.equal(errors.length, 1, 'reported once, not per write');
    assert.deepEqual(profiler.listRuns(), []);
    profiler.close();

    // The CLI is the opposite case: there the database IS the program.
    const err: string[] = [];
    const code = await runCli(['runs', '--db', dbPath], { out: () => {}, err: (text) => err.push(text) });
    assert.equal(code, 1);
    assert.match(err.join('\n'), /fyren: /);
  });
});

test('enabled:false never touches the filesystem', async () => {
  await withTempDir((dir) => {
    const file = path.join(dir, 'a-file');
    writeFileSync(file, '');
    const errors: unknown[] = [];
    const profiler = createProfiler({
      dbPath: path.join(file, 'runs.db'),
      enabled: false,
      onError: (err) => errors.push(err),
    });
    profiler.startRun('agent').end();
    assert.deepEqual(errors, []);
    profiler.close();
  });
});

test('metadata JSON cannot represent is stored as best it can, and never costs other runs', () => {
  const errors: unknown[] = [];
  const profiler = createProfiler({ dbPath: ':memory:', onError: (err) => errors.push(err) });
  profiler.startRun('good').end();

  const circular: Record<string, unknown> = { id: 1 };
  circular.self = circular;
  const bad = profiler.startRun('bad');
  bad.end({ metadata: { label: 'kept', big: 10n, node: circular } });

  assert.deepEqual(profiler.listRuns().map((r) => r.name).sort(), ['bad', 'good']);
  assert.deepEqual(profiler.getTree(bad.id)[0]!.metadata, {
    label: 'kept',
    big: '10',
    node: { id: 1, self: '[Circular]' },
  });
  assert.deepEqual(errors, []);
  profiler.close();
});

test('one event SQLite rejects does not take the rest of its batch with it', () => {
  const errors: unknown[] = [];
  const profiler = createProfiler({ dbPath: ':memory:', onError: (err) => errors.push(err) });
  profiler.startRun('before').end();
  profiler.startRun('broken').end({ tokens: { input: {} as unknown as number } });
  profiler.startRun('after').end();

  const status = new Map(profiler.listRuns().map((r) => [r.name, r.status]));
  assert.equal(status.get('before'), 'ok');
  assert.equal(status.get('after'), 'ok');
  assert.equal(status.get('broken'), 'running', 'started, but its end could not be stored');
  assert.equal(errors.length, 1);
  profiler.close();
});

test('events written while another process holds the lock are kept, then stored', async () => {
  await withTempDir((dir) => {
    const dbPath = path.join(dir, 'runs.db');
    const errors: unknown[] = [];
    const profiler = createProfiler({ dbPath, onError: (err) => errors.push(err) });
    const other = new DatabaseSync(dbPath);

    other.exec('BEGIN IMMEDIATE');
    profiler.startRun('patient').end();
    profiler.flush();
    other.exec('COMMIT');
    other.close();

    assert.deepEqual(profiler.listRuns().map((r) => [r.name, r.status]), [['patient', 'ok']]);
    assert.deepEqual(errors, []);
    profiler.close();
  });
});

test('a throwing onError handler does not reach the caller', () => {
  const profiler = createProfiler({
    dbPath: ':memory:',
    onError: () => {
      throw new Error('handler bug');
    },
  });
  profiler.startRun('broken').end({ tokens: { input: {} as unknown as number } });
  assert.doesNotThrow(() => profiler.flush());
  profiler.close();
});
