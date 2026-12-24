/**
 * `fyren demo` — the reports, on sample data, before the user has recorded
 * anything. `--ui` opens the same data in the web UI.
 *
 * The runs go to a temporary database that is deleted afterwards. Writing them
 * to the user's own would mix invented spend into their real totals.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CliContext } from '../index.ts';
import { howToRecord, printJson, withProfiler } from '../session.ts';
import { heading, pct, usd } from '../format.ts';
import { CACHED_AGENT, UNCACHED_AGENT, writeDemoRuns } from '../demo-data.ts';
import { formatAggregateCostBreakdown } from '../../analysis/cost-breakdown.ts';
import { formatAggregateWasteReport } from '../../analysis/waste-detection.ts';
import { uiCommand } from './ui.ts';

export async function demoCommand(ctx: CliContext): Promise<number> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fyren-demo-'));
  try {
    const dbPath = path.join(dir, 'demo.db');
    writeDemoRuns(dbPath);
    const demoCtx: CliContext = { ...ctx, dbPath, name: undefined, priceAs: undefined };

    if (ctx.ui) {
      ctx.out(sampleDataNotice(ctx));
      return await uiCommand(demoCtx);
    }
    return await withProfiler(demoCtx, (profiler) => {
      const uncached = { name: UNCACHED_AGENT };
      const breakdown = profiler.aggregateCostBreakdown(uncached);
      const waste = profiler.aggregateWasteReport(uncached);
      const diff = profiler.versionDiff({ before: uncached, after: { name: CACHED_AGENT } });
      if (ctx.json) return printJson(ctx, { sampleData: true, breakdown, waste, diff });

      const { palette } = ctx;
      ctx.out(sampleDataNotice(ctx));
      ctx.out('');
      ctx.out(heading('WHERE THE TOKENS WENT', palette));
      ctx.out(formatAggregateCostBreakdown(breakdown));
      ctx.out('');
      ctx.out(heading('WHAT YOU DID NOT HAVE TO PAY', palette));
      ctx.out(formatAggregateWasteReport(waste));
      ctx.out('');
      ctx.out(heading('AFTER ONE CACHE BREAKPOINT', palette));
      ctx.out(
        `  cost per run  ${usd(diff.beforeCostPerRun)} → ${palette.green(usd(diff.afterCostPerRun))}` +
          `  (${pct(diff.costPerRunDeltaPct ?? 0)})`,
      );
      ctx.out('');
      ctx.out(`See it in the browser: ${palette.bold('fyren demo --ui')}`);
      ctx.out('');
      ctx.out(howToRecord());
      return 0;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function sampleDataNotice(ctx: CliContext): string {
  return `${ctx.palette.yellow('SAMPLE DATA')} — an invented support agent. No API was called and nothing is saved.`;
}
