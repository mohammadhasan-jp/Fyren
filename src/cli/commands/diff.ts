/**
 * `fyren diff --before <name> --after <name>` — analysis #3, on the terminal.
 *
 * The two sides are selected by run NAME, because that is the only grouping
 * the data model has: there is no first-class `version` field, deliberately
 * (see DECISIONS.md § "Version Diff groups before/after by caller-supplied
 * selector"). Giving each prompt version its own run name is the documented
 * way to use this, so the flags say `--before <name>` rather than pretending
 * a version concept exists.
 *
 * In CI both branches usually run the same agent under the same name, so
 * `--before-db` lets the "before" side come from another database instead.
 *
 * With `--fail-over` the exit code is a verdict: 0 within the limit, 2 over it,
 * 1 when there is none (bad arguments, or figures that cannot be compared).
 */

import { existsSync } from 'node:fs';
import path from 'node:path';

import type { CliContext } from '../index.ts';
import type { Profiler } from '../../profiler.ts';
import { selectorFor, withProfiler } from '../session.ts';
import {
  checkCostGate,
  diffVersions,
  formatCostGate,
  formatVersionDiff,
  type VersionDiffResult,
} from '../../analysis/version-diff.ts';
import type { RunNode } from '../../types.ts';

const OVER_LIMIT_EXIT_CODE = 2;

export async function diffCommand(ctx: CliContext): Promise<number> {
  const beforeDb = ctx.beforeDb ?? ctx.dbPath;
  const before = ctx.before ?? ctx.name;
  const after = ctx.after ?? ctx.name;
  const sameDb = path.resolve(beforeDb) === path.resolve(ctx.dbPath);

  if (sameDb && (ctx.before === undefined || ctx.after === undefined)) {
    ctx.err('fyren: diff needs both --before <name> and --after <name>.');
    ctx.err('');
    ctx.err('Each names a set of runs to compare, e.g.:');
    ctx.err('  fyren diff --before agent-v1 --after agent-v2');
    ctx.err('Or compare two databases:');
    ctx.err('  fyren diff --before-db main.db --db pr.db');
    ctx.err('');
    ctx.err('Run `fyren doctor` to list the run names in this database.');
    return 1;
  }
  if (sameDb && before === after && ctx.failOver !== undefined) {
    ctx.err('fyren: --before and --after select the same runs, so the cost gate could never fail.');
    return 1;
  }
  // Opening a database creates it, which would turn a typo into an empty baseline.
  if (!sameDb && !existsSync(beforeDb)) {
    ctx.err(`fyren: no database at ${beforeDb} (--before-db).`);
    return 1;
  }

  const beforeTrees = await treesFrom(ctx, beforeDb, before);
  const afterTrees = await treesFrom(ctx, ctx.dbPath, after);
  const pricing = { priceAs: ctx.priceAs };
  const diff = diffVersions(beforeTrees, afterTrees, { before: pricing, after: pricing });
  const gate = ctx.failOver === undefined ? null : checkCostGate(diff, ctx.failOver);

  if (ctx.json) {
    ctx.out(JSON.stringify(gate === null ? diff : { ...diff, gate }, null, 2));
  } else if (diff.before.runCount === 0 || diff.after.runCount === 0) {
    reportMissingRuns(ctx, diff, { before, after, beforeDb });
    return 1;
  } else {
    ctx.out(formatVersionDiff(diff));
  }

  if (gate === null) return 0;
  const verdict = formatCostGate(diff, gate);
  if (gate.status === 'inconclusive') {
    ctx.err(`fyren: ${verdict}`);
    return 1;
  }
  if (!ctx.json) ctx.out(`\n${verdict}`);
  return gate.status === 'fail' ? OVER_LIMIT_EXIT_CODE : 0;
}

function treesFrom(ctx: CliContext, dbPath: string, name: string | undefined): Promise<RunNode[][]> {
  return withProfiler({ ...ctx, dbPath }, (profiler: Profiler) => {
    const runs = profiler.listRuns(selectorFor({ ...ctx, name }));
    const trees = profiler.getTrees(runs.map((run) => run.id));
    return runs.map((run) => trees.get(run.id) ?? []);
  });
}

function reportMissingRuns(
  ctx: CliContext,
  diff: VersionDiffResult,
  selected: { before: string | undefined; after: string | undefined; beforeDb: string },
): void {
  const describe = (side: 'before' | 'after', dbPath: string): string =>
    `--${side}${selected[side] === undefined ? '' : ` "${selected[side]}"`} in ${dbPath}`;
  const missing: string[] = [];
  if (diff.before.runCount === 0) missing.push(describe('before', selected.beforeDb));
  if (diff.after.runCount === 0) missing.push(describe('after', ctx.dbPath));
  ctx.err(`fyren: no runs found for ${missing.join(' or ')}.`);
  ctx.err('Run `fyren doctor` to list the run names in a database.');
}
