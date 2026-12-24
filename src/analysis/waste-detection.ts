/**
 * Analysis #2 — Waste Detection.
 *
 * Per PROJECT_CONTEXT.md §4c, this analysis has three planned patterns:
 *   1. context تکراری که هر بار دوباره فرستاده می‌شود (repeated context resent every call) — done
 *   2. خروجی tool که هرگز استفاده نشد (tool output that was never used) — THIS FILE, second half
 *   3. retry ها و هزینه‌شان (retries and their cost)
 *
 * `WasteFinding` is a discriminated union, one member per pattern, meant to
 * grow rather than be redesigned as #3 gets built.
 *
 * ── Pattern #1: uncached static content ─────────────────────────────────
 *
 * `system` and tool definitions are meant to be identical call after call. When
 * a run sends them again and pays for them again, that is waste, but only if a
 * cache could really have served them. So the report compares what was billed
 * with what the same calls would have cost with ONE default-lifetime cache
 * breakpoint after the static content:
 *
 *   - a call reads the prefix if an earlier call with the same model and the same
 *     prefix had finished before it started, and was started within the lifetime
 *     (`cacheLimitsFor`). Parallel calls therefore cannot read each other's entry.
 *   - any other call pays the WRITE price, which on most models is above plain
 *     input. The saving is net of that, and can come out as nothing at all.
 *   - a prefix below the model's minimum cannot be cached, so it is not waste.
 *
 * The same comparison catches a cache that is written on every call and never
 * read, which costs MORE than not caching (`rewrittenTokens`).
 *
 * Only system and tools are compared. Uncached conversation history and content
 * repeated across separate runs can also be avoidable, and are not reported.
 *
 * fyren stores segment SIZES, never text, so "the same" means "the same size".
 * A prompt whose size changes is a different prompt; an edit that keeps the
 * exact size is misread as unchanged.
 *
 * On a provider with no caching at all (Ollama) the figures are what a caching
 * provider would save.
 *
 * ── Pattern #2: orphaned tool calls ────────────────────────────────────
 *
 * "Tool output that was never used" cannot mean "the model ignored the
 * content" — fyren never stores tool result TEXT (only sizes, same reason as
 * above), so there is no content to check semantic use against. What IS
 * fully detectable from the tree alone: a `tool_call` whose result was fetched
 * but never had the CHANCE to reach the model, because no `llm_call` anywhere
 * later in the run ever ran again. Concretely: a tool_call in a run that has
 * FINISHED (not still `running`) with no llm_call starting after it ends.
 *
 * Real causes this catches: hitting a tool-loop iteration cap while the model
 * still wanted to call more tools (see MAX_TOOL_ITERATIONS in
 * examples/doc-qa-agent.ts — exactly this bug, left in on purpose there),
 * an early-exit or crash path that drops the accumulated tool result, or a
 * genuine logic error that forgets to loop back after a tool call.
 *
 * The check deliberately looks across the WHOLE run, not just the tool
 * call's immediate step — an agent might legitimately end a step right after
 * a tool call and pick up the result in the NEXT step. Only "nothing, in the
 * entire rest of the run, ever called the model again" is unambiguous enough
 * to flag; anything narrower would false-positive on that pattern.
 *
 * Cost is not the parent llm_call's tokens (those paid for something real —
 * deciding to call the tool) — it is any LLM cost the tool call ITSELF
 * incurred (a nested llm_call under the tool_call, e.g. a tool that
 * summarizes its own output — see examples/doc-qa-agent.ts's search tool
 * pattern). A pure-function tool with no nested LLM cost still gets flagged,
 * just at $0: the finding is about wasted WORK, not only wasted dollars.
 *
 * ── Pattern #3: retried calls ──────────────────────────────────────────
 *
 * The same content-blindness that redefined pattern #2 applies here: fyren
 * cannot tell whether two same-named calls carried the same request, so "the
 * caller asked twice" is not by itself a signal — calling tool `search` twice
 * with two different queries is normal multi-step tool use, not a retry.
 * The one signal that IS reliable without content: an explicit `status:
 * 'error'`, reported by the caller, not inferred. A retry is therefore
 * defined as: an `llm_call` or `tool_call` that ended in `error`, followed by
 * another call of the SAME type and name under the SAME parent, started
 * after it ended. That later call's mere existence — succeeded or not —
 * proves the failed attempt's cost was thrown away and redone; a failed
 * attempt with no successor (the caller just gave up) is not retried, so it
 * is not flagged — there was nothing to duplicate.
 *
 * Unlike patterns #1/#2, the wasted cost here is the FULL cost of every
 * flagged failed attempt (its own tokens, plus any nested llm_call cost — a
 * tool that calls a model before failing) — nothing about a failed attempt
 * produced a usable result, so none of its cost is legitimate spend.
 */

import { cacheLimitsFor, rateFor, effectiveRate, estimateCost, type ModelRate } from '../pricing.ts';
import {
  attributeCall,
  cacheSupportOf,
  aggregatePricingModeOf,
  type PricingMode,
  type AggregatePricingMode,
  type CostBreakdownOptions,
} from './cost-breakdown.ts';
import { SEGMENT_LABELS, compositionWeights, type InputSegment, type RunNode } from '../types.ts';

/** The segments meant to stay constant within one run, in the order they sit in the prompt. */
const STATIC_SEGMENTS = ['toolDefs', 'system'] as const;
type StaticSegment = (typeof STATIC_SEGMENTS)[number];

/**
 * How much of a prefix may look unread on a call that DID read its cache.
 * Providers round cached counts (OpenAI to 128), and splitting a call by
 * characters misplaces some tokens because JSON is denser than prose. Without
 * this, a perfectly cached run is reported as slightly wasteful.
 */
const ROUNDING_TOLERANCE_TOKENS = 128;
const CHAR_ESTIMATE_TOLERANCE = 0.2;

export interface StaticContentWasteFinding {
  type: 'uncached_static_content';
  segment: InputSegment;
  label: string;
  /** This segment's token count when first sent. */
  baselineTokens: number;
  /** Later calls that sent the same content again. */
  recurrences: number;
  /** Of those, how many could have read it from cache but were billed for it. */
  uncachedRecurrences: number;
  /** Tokens those calls were billed for instead of reading from cache. */
  wastedTokens: number;
  /** The part of `wastedTokens` billed as cache WRITES: a cache rebuilt instead of read. */
  rewrittenTokens: number;
  /** Net of the cache writes that caching would have added. 0 when the rate is unknown. */
  avoidableCostUsd: number;
}

export interface OrphanedToolCallFinding {
  type: 'orphaned_tool_call';
  toolName: string;
  /** How many times this tool's result was fetched but never reached another model call in this run. */
  occurrences: number;
  /** Sum of any LLM cost the orphaned tool calls incurred on their own (e.g. a summarizing sub-call). 0 for a pure-function tool — the finding still stands; it just cost nothing extra beyond the wasted call itself. */
  avoidableCostUsd: number;
}

export interface RetriedCallFinding {
  type: 'retried_call';
  nodeType: 'llm_call' | 'tool_call';
  name: string;
  /** Failed attempts that were superseded by a later same-name attempt under the same parent — the ones whose cost was wasted. */
  wastedAttempts: number;
  /** Full cost of the wasted attempt(s): their own tokens plus any nested llm_call cost. */
  avoidableCostUsd: number;
}

/** A discriminated union, one member per Waste Detection pattern — see the file header. */
export type WasteFinding = StaticContentWasteFinding | OrphanedToolCallFinding | RetriedCallFinding;

export interface RunWasteReport {
  runId: string;
  name: string;
  llmCallCount: number;
  cacheSupport: 'yes' | 'no' | 'mixed';
  pricingMode: PricingMode;
  pricedAsModel: string | null;
  findings: WasteFinding[];
  /** Static content that was repeated but is too short for the model to cache. Not counted as waste. */
  belowCacheMinimum: { prefixTokens: number; minimumTokens: number } | null;
  totalAvoidableCostUsd: number;
}

/** Build the waste report for one run tree (as returned by `profiler.getTree`). */
export function detectWaste(tree: readonly RunNode[], options: CostBreakdownOptions = {}): RunWasteReport {
  const root = tree.find((node) => node.type === 'run') ?? tree[0];
  const calls = tree.filter((node) => node.type === 'llm_call');

  const hypotheticalRate = options.priceAs ? rateFor(options.priceAs) : null;
  const resolveRate = (call: RunNode): ModelRate | null =>
    options.priceAs ? hypotheticalRate : rateFor(call.model, call.startedAt);

  let sawCacheSupported = false;
  let sawCacheUnsupported = false;
  for (const call of calls) {
    if (call.cacheSupported) sawCacheSupported = true;
    else sawCacheUnsupported = true;
  }

  const { findings: staticContentFindings, belowCacheMinimum } = detectUncachedStaticContent(
    calls,
    resolveRate,
    options.priceAs,
  );

  const orphanedToolFindings = detectOrphanedToolCalls(tree, root, options.priceAs);
  const retryFindings = detectRetries(tree, options.priceAs);

  const findings: WasteFinding[] = [...staticContentFindings, ...orphanedToolFindings, ...retryFindings];

  return {
    runId: root?.rootId ?? '',
    name: root?.name ?? '',
    llmCallCount: calls.length,
    cacheSupport: cacheSupportOf(sawCacheSupported, sawCacheUnsupported),
    pricingMode: options.priceAs ? 'hypothetical' : 'actual',
    pricedAsModel: options.priceAs ?? null,
    findings,
    belowCacheMinimum,
    totalAvoidableCostUsd: findings.reduce((sum, f) => sum + f.avoidableCostUsd, 0),
  };
}

/** One prompt prefix, and the calls that sent it. */
interface PrefixHistory {
  /** From the first sighting, before growing history skews a character-based estimate. */
  tokens: number;
  uses: RunNode[];
}

/** One segment's repeated content, compared as billed against as cached. */
interface StaticGroup {
  baselineTokens: number;
  sends: number;
  uncachedRecurrences: number;
  wastedTokens: number;
  rewrittenTokens: number;
  savedUsd: number;
  priced: boolean;
}

function detectUncachedStaticContent(
  calls: readonly RunNode[],
  resolveRate: (call: RunNode) => ModelRate | null,
  priceAsModel: string | undefined,
): { findings: StaticContentWasteFinding[]; belowCacheMinimum: RunWasteReport['belowCacheMinimum'] } {
  const prefixes = new Map<string, PrefixHistory>();
  const groups: Record<StaticSegment, Map<string, StaticGroup>> = { toolDefs: new Map(), system: new Map() };
  let belowCacheMinimum: RunWasteReport['belowCacheMinimum'] = null;

  for (const call of calls) {
    const totalInputTokens = call.tokens.input + call.tokens.cacheRead + call.tokens.cacheWrite;
    const attributed = attributeCall(call, totalInputTokens);
    if (!attributed) continue;

    // Matched by stored size (characters unless precise), reported in tokens:
    // a call's token estimate for an unchanged segment drifts as history grows.
    const sizes = compositionWeights(call.inputComposition!);
    const { minTokens, lifetimeMs } = cacheLimitsFor(priceAsModel ?? call.model);
    const model = `${call.provider}:${call.model}`;

    // A cache hit is a prefix match, so system is only readable behind the same tools.
    const keys: Record<StaticSegment, string> = {
      toolDefs: `${model}:${sizes.toolDefs}`,
      system: `${model}:${sizes.toolDefs}:${sizes.system}`,
    };
    const readable: Record<StaticSegment, boolean> = { toolDefs: false, system: false };

    let prefixTokens = 0;
    let tooShortTokens = 0;
    for (const segment of STATIC_SEGMENTS) {
      prefixTokens += attributed.tokens[segment];
      if (sizes[segment] <= 0) continue;

      const id = `${segment}:${keys[segment]}`;
      const prefix = prefixes.get(id) ?? { tokens: prefixTokens, uses: [] };
      prefixes.set(id, prefix);

      if (hasLiveEntry(prefix.uses, call, lifetimeMs)) {
        if (prefix.tokens >= minTokens) {
          readable[segment] = true;
          // One breakpoint after system covers the tools in front of it too.
          if (segment === 'system') readable.toolDefs = sizes.toolDefs > 0;
        } else {
          tooShortTokens = prefix.tokens;
        }
      }
      prefix.uses.push(call);
    }
    if (!readable.toolDefs && !readable.system && tooShortTokens > (belowCacheMinimum?.prefixTokens ?? 0)) {
      belowCacheMinimum = { prefixTokens: tooShortTokens, minimumTokens: minTokens };
    }

    const billed = (segment: StaticSegment): number => attributed.fresh[segment] + attributed.cacheWrite[segment];
    const expected = STATIC_SEGMENTS.filter((segment) => readable[segment]);
    const expectedTokens = expected.reduce((sum, segment) => sum + attributed.tokens[segment], 0);
    const unreadTokens = expected.reduce((sum, segment) => sum + billed(segment), 0);
    const estimated = call.inputComposition!.tokens === null;
    const tolerance = Math.max(ROUNDING_TOLERANCE_TOKENS, estimated ? expectedTokens * CHAR_ESTIMATE_TOLERANCE : 0);
    const wasRead = call.tokens.cacheRead > 0 && unreadTokens <= tolerance;

    const rate = resolveRate(call);
    const inputPrice = rate ? effectiveRate(rate, totalInputTokens).input / 1_000_000 : 0;
    const readMultiplier = rate?.cacheReadMultiplier ?? 0;
    const writeMultiplier = rate?.cacheWriteMultiplier ?? 0;

    for (const segment of STATIC_SEGMENTS) {
      if (sizes[segment] <= 0) continue;

      const group = groups[segment].get(keys[segment]) ?? {
        baselineTokens: attributed.tokens[segment],
        sends: 0,
        uncachedRecurrences: 0,
        wastedTokens: 0,
        rewrittenTokens: 0,
        savedUsd: 0,
        priced: rate !== null,
      };
      groups[segment].set(keys[segment], group);
      group.sends += 1;

      const fresh = attributed.fresh[segment];
      const written = attributed.cacheWrite[segment];

      if (!readable[segment]) {
        // Caching would have turned these fresh tokens into a write here.
        group.savedUsd -= fresh * inputPrice * (writeMultiplier - 1);
      } else if (!wasRead && billed(segment) > 0) {
        group.uncachedRecurrences += 1;
        group.wastedTokens += fresh + written;
        group.rewrittenTokens += written;
        group.savedUsd +=
          inputPrice * (fresh * (1 - readMultiplier) + written * (writeMultiplier - readMultiplier));
      }
    }
  }

  const findings: StaticContentWasteFinding[] = [];
  for (const segment of STATIC_SEGMENTS) {
    // Without a known price the tokens are still worth reporting; with one,
    // content that caching would not have made cheaper is not waste.
    const wasteful = [...groups[segment].values()].filter(
      (group) => group.uncachedRecurrences > 0 && (group.savedUsd > 0 || !group.priced),
    );
    if (wasteful.length === 0) continue;

    const sum = (pick: (group: StaticGroup) => number): number => wasteful.reduce((n, g) => n + pick(g), 0);
    findings.push({
      type: 'uncached_static_content',
      segment,
      label: SEGMENT_LABELS[segment],
      baselineTokens: Math.max(...wasteful.map((group) => group.baselineTokens)),
      recurrences: sum((group) => group.sends - 1),
      uncachedRecurrences: sum((group) => group.uncachedRecurrences),
      wastedTokens: sum((group) => group.wastedTokens),
      rewrittenTokens: sum((group) => group.rewrittenTokens),
      avoidableCostUsd: sum((group) => group.savedUsd),
    });
  }

  return { findings, belowCacheMinimum };
}

/** Whether an earlier use left a cache entry this call could have read. */
function hasLiveEntry(uses: readonly RunNode[], call: RunNode, lifetimeMs: number): boolean {
  // Newest first: in a long run the entry is almost always the previous call's.
  return (
    uses.findLast(
      (use) =>
        use.endedAt !== null && use.endedAt <= call.startedAt && call.startedAt - use.startedAt <= lifetimeMs,
    ) !== undefined
  );
}

/**
 * A tool_call whose result never had the chance to reach the model — see the
 * file header for exactly what this does and does not claim.
 */
function detectOrphanedToolCalls(
  tree: readonly RunNode[],
  root: RunNode | undefined,
  priceAsModel: string | undefined,
): OrphanedToolCallFinding[] {
  // A run still in progress hasn't had its chance yet — flagging its last
  // tool call as "orphaned" would just be catching it mid-flight.
  if (!root || root.status === 'running') return [];

  const toolCalls = tree.filter((node) => node.type === 'tool_call' && node.status !== 'running');
  if (toolCalls.length === 0) return [];

  const llmCalls = tree.filter((node) => node.type === 'llm_call');

  const childrenByParent = buildChildrenByParent(tree);

  /** Position in the tree array — the causal tiebreaker for same-millisecond nodes. */
  const positionOf = new Map(tree.map((node, index) => [node.id, index]));

  const byToolName = new Map<string, { occurrences: number; avoidableCostUsd: number }>();

  for (const tool of toolCalls) {
    const endedAt = tool.endedAt ?? tool.startedAt;

    /*
     * "Ran after this tool" needs TWO signals, because neither alone is
     * enough at millisecond resolution.
     *
     * Timestamps are whole milliseconds, so a model call that genuinely ran
     * after a fast tool routinely starts in the SAME millisecond the tool
     * ended. Caught on real recorded data: a `search` tool ended at ...793
     * and the next llm_call started at ...793, and a strict `>` reported it
     * as orphaned — telling the user they wasted work on a tool whose result
     * demonstrably did reach the model. Any sub-millisecond tool hits this:
     * an in-process lookup, a cache hit, a stub in a test.
     *
     * But loosening to `>=` alone is worse, and swaps the bug rather than
     * fixing it: a model call that ran BEFORE the tool, in that same
     * millisecond, then counts as "after" and hides a genuine orphan. That is
     * exactly the hit-iteration-cap case this pattern exists to catch.
     *
     * So: not-before by timestamp, AND created after the tool in tree order.
     * `tree` is ordered by start time with ties left in insertion order, so
     * position is the causal tiebreaker the clock cannot provide.
     *
     * The tool's OWN nested calls are excluded either way, so a tool that
     * internally calls a model (see doc-qa-agent's search) can never
     * un-orphan itself.
     */
    const ownNested = descendantIdsOf(childrenByParent, tool.id);
    const toolPosition = positionOf.get(tool.id) ?? 0;
    const hadLaterLlmCall = llmCalls.some(
      (call) =>
        !ownNested.has(call.id) &&
        call.startedAt >= endedAt &&
        (positionOf.get(call.id) ?? 0) > toolPosition,
    );
    if (hadLaterLlmCall) continue; // the model got a chance to use it — not orphaned

    const nestedLlmCost = sumDescendantLlmCost(childrenByParent, tool.id, priceAsModel);
    const entry = byToolName.get(tool.name) ?? { occurrences: 0, avoidableCostUsd: 0 };
    entry.occurrences += 1;
    entry.avoidableCostUsd += nestedLlmCost;
    byToolName.set(tool.name, entry);
  }

  return [...byToolName.entries()].map(([toolName, entry]) => ({
    type: 'orphaned_tool_call' as const,
    toolName,
    ...entry,
  }));
}

function buildChildrenByParent(tree: readonly RunNode[]): Map<string, RunNode[]> {
  const childrenByParent = new Map<string, RunNode[]>();
  for (const node of tree) {
    if (!node.parentId) continue;
    const list = childrenByParent.get(node.parentId) ?? [];
    list.push(node);
    childrenByParent.set(node.parentId, list);
  }
  return childrenByParent;
}

/**
 * An llm_call or tool_call that ended in error, superseded by a later call of
 * the same type and name under the same parent — see the file header for why
 * this is the only definition of "retry" a content-blind tree can defend.
 */
function detectRetries(tree: readonly RunNode[], priceAsModel: string | undefined): RetriedCallFinding[] {
  const failed = tree.filter(
    (node) => (node.type === 'llm_call' || node.type === 'tool_call') && node.status === 'error',
  );
  if (failed.length === 0) return [];

  const childrenByParent = buildChildrenByParent(tree);
  const positionOf = new Map(tree.map((node, index) => [node.id, index]));
  const byKey = new Map<
    string,
    { nodeType: 'llm_call' | 'tool_call'; name: string; wastedAttempts: number; avoidableCostUsd: number }
  >();

  for (const call of failed) {
    if (!call.parentId) continue;

    const siblings = childrenByParent.get(call.parentId) ?? [];
    const endedAt = call.endedAt ?? call.startedAt;
    const callPosition = positionOf.get(call.id) ?? 0;

    /*
     * Same millisecond-resolution problem as the orphan check above, in the
     * opposite direction — found by asking whether that bug's CLASS existed
     * elsewhere, not by a failing test.
     *
     * A strict `>` here misses retries rather than inventing them: an
     * immediate retry — `catch { retry() }` with no backoff, which is the
     * most common retry there is — starts in the same millisecond the failed
     * attempt ended, and was silently not counted. That under-reports real
     * waste, which is the gentler failure of the two but still wrong.
     *
     * Same fix, same reasoning: not earlier by the clock, AND created after
     * the failed attempt in tree order, since position is the causal
     * tiebreaker a millisecond clock cannot give.
     */
    const hasSuccessor = siblings.some(
      (sibling) =>
        sibling.id !== call.id &&
        sibling.type === call.type &&
        sibling.name === call.name &&
        sibling.startedAt >= endedAt &&
        (positionOf.get(sibling.id) ?? 0) > callPosition,
    );
    if (!hasSuccessor) continue; // failed and never retried — nothing was duplicated

    const ownCost = estimateCost(priceAsModel ?? call.model, call.tokens, call.startedAt);
    const nestedCost = sumDescendantLlmCost(childrenByParent, call.id, priceAsModel);

    const key = `${call.type}:${call.name}`;
    const entry = byKey.get(key) ?? {
      nodeType: call.type as 'llm_call' | 'tool_call',
      name: call.name,
      wastedAttempts: 0,
      avoidableCostUsd: 0,
    };
    entry.wastedAttempts += 1;
    entry.avoidableCostUsd += ownCost + nestedCost;
    byKey.set(key, entry);
  }

  return [...byKey.values()].map((entry) => ({ type: 'retried_call' as const, ...entry }));
}

/** Sum the cost of every llm_call anywhere under `nodeId` — a tool can nest its own model calls. */
/** Every node under `rootId`, so a tool call cannot be un-orphaned by its own nested work. */
function descendantIdsOf(
  childrenByParent: Map<string | null, RunNode[]>,
  rootId: string,
): Set<string> {
  const ids = new Set<string>();
  const queue = [...(childrenByParent.get(rootId) ?? [])];
  while (queue.length > 0) {
    const node = queue.pop()!;
    if (ids.has(node.id)) continue;
    ids.add(node.id);
    queue.push(...(childrenByParent.get(node.id) ?? []));
  }
  return ids;
}

function sumDescendantLlmCost(
  childrenByParent: Map<string, RunNode[]>,
  nodeId: string,
  priceAsModel: string | undefined,
): number {
  let total = 0;
  const stack = [...(childrenByParent.get(nodeId) ?? [])];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'llm_call') {
      total += estimateCost(priceAsModel ?? node.model, node.tokens, node.startedAt);
    }
    stack.push(...(childrenByParent.get(node.id) ?? []));
  }

  return total;
}

/* ------------------------------------------------------------------ *
 * Across runs                                                         *
 * ------------------------------------------------------------------ */

export type AggregateWasteFinding =
  | {
      type: 'uncached_static_content';
      segment: InputSegment;
      label: string;
      /** How many of the analysed runs had this finding at all. */
      affectedRunCount: number;
      totalWastedTokens: number;
      totalRewrittenTokens: number;
      totalAvoidableCostUsd: number;
    }
  | {
      type: 'orphaned_tool_call';
      toolName: string;
      label: string;
      /** How many of the analysed runs had this finding at all. */
      affectedRunCount: number;
      totalOccurrences: number;
      totalAvoidableCostUsd: number;
    }
  | {
      type: 'retried_call';
      nodeType: 'llm_call' | 'tool_call';
      name: string;
      label: string;
      /** How many of the analysed runs had this finding at all. */
      affectedRunCount: number;
      totalWastedAttempts: number;
      totalAvoidableCostUsd: number;
    };

export interface AggregateWasteReport {
  runCount: number;
  /** Non-empty when every run analysed had the same name. */
  runName: string | null;
  cacheSupport: 'yes' | 'no' | 'mixed';
  pricingMode: AggregatePricingMode;
  pricedAsModel: string | null;
  findings: AggregateWasteFinding[];
  totalAvoidableCostUsd: number;
}

interface StaticContentAccumulator {
  kind: 'uncached_static_content';
  segment: InputSegment;
  affectedRunCount: number;
  totalWastedTokens: number;
  totalRewrittenTokens: number;
  totalAvoidableCostUsd: number;
}
interface OrphanedToolAccumulator {
  kind: 'orphaned_tool_call';
  toolName: string;
  affectedRunCount: number;
  totalOccurrences: number;
  totalAvoidableCostUsd: number;
}
interface RetriedCallAccumulator {
  kind: 'retried_call';
  nodeType: 'llm_call' | 'tool_call';
  name: string;
  affectedRunCount: number;
  totalWastedAttempts: number;
  totalAvoidableCostUsd: number;
}

/** Roll several run waste reports into one, ranked by dollar impact. */
export function aggregateWaste(reports: readonly RunWasteReport[]): AggregateWasteReport {
  const byKey = new Map<string, StaticContentAccumulator | OrphanedToolAccumulator | RetriedCallAccumulator>();

  let sawCacheSupported = false;
  let sawCacheUnsupported = false;
  let sawActualPricing = false;
  let sawHypotheticalPricing = false;
  const pricedAsModels = new Set<string>();
  let totalAvoidableCostUsd = 0;

  for (const report of reports) {
    if (report.cacheSupport === 'yes' || report.cacheSupport === 'mixed') sawCacheSupported = true;
    if (report.cacheSupport === 'no' || report.cacheSupport === 'mixed') sawCacheUnsupported = true;
    if (report.pricingMode === 'hypothetical') {
      sawHypotheticalPricing = true;
      if (report.pricedAsModel) pricedAsModels.add(report.pricedAsModel);
    } else {
      sawActualPricing = true;
    }
    totalAvoidableCostUsd += report.totalAvoidableCostUsd;

    for (const finding of report.findings) {
      if (finding.type === 'uncached_static_content') {
        const key = `static:${finding.segment}`;
        const entry = (byKey.get(key) as StaticContentAccumulator | undefined) ?? {
          kind: 'uncached_static_content',
          segment: finding.segment,
          affectedRunCount: 0,
          totalWastedTokens: 0,
          totalRewrittenTokens: 0,
          totalAvoidableCostUsd: 0,
        };
        entry.affectedRunCount += 1;
        entry.totalWastedTokens += finding.wastedTokens;
        entry.totalRewrittenTokens += finding.rewrittenTokens;
        entry.totalAvoidableCostUsd += finding.avoidableCostUsd;
        byKey.set(key, entry);
      } else if (finding.type === 'orphaned_tool_call') {
        const key = `tool:${finding.toolName}`;
        const entry = (byKey.get(key) as OrphanedToolAccumulator | undefined) ?? {
          kind: 'orphaned_tool_call',
          toolName: finding.toolName,
          affectedRunCount: 0,
          totalOccurrences: 0,
          totalAvoidableCostUsd: 0,
        };
        entry.affectedRunCount += 1;
        entry.totalOccurrences += finding.occurrences;
        entry.totalAvoidableCostUsd += finding.avoidableCostUsd;
        byKey.set(key, entry);
      } else {
        const key = `retry:${finding.nodeType}:${finding.name}`;
        const entry = (byKey.get(key) as RetriedCallAccumulator | undefined) ?? {
          kind: 'retried_call',
          nodeType: finding.nodeType,
          name: finding.name,
          affectedRunCount: 0,
          totalWastedAttempts: 0,
          totalAvoidableCostUsd: 0,
        };
        entry.affectedRunCount += 1;
        entry.totalWastedAttempts += finding.wastedAttempts;
        entry.totalAvoidableCostUsd += finding.avoidableCostUsd;
        byKey.set(key, entry);
      }
    }
  }

  const names = new Set(reports.map((r) => r.name));
  const { pricingMode, pricedAsModel } = aggregatePricingModeOf(
    sawActualPricing,
    sawHypotheticalPricing,
    pricedAsModels,
  );

  const findings: AggregateWasteFinding[] = [...byKey.values()]
    .map((entry): AggregateWasteFinding => {
      if (entry.kind === 'uncached_static_content') {
        return {
          type: 'uncached_static_content',
          segment: entry.segment,
          label: SEGMENT_LABELS[entry.segment],
          affectedRunCount: entry.affectedRunCount,
          totalWastedTokens: entry.totalWastedTokens,
          totalRewrittenTokens: entry.totalRewrittenTokens,
          totalAvoidableCostUsd: entry.totalAvoidableCostUsd,
        };
      }
      if (entry.kind === 'orphaned_tool_call') {
        return {
          type: 'orphaned_tool_call',
          toolName: entry.toolName,
          label: entry.toolName,
          affectedRunCount: entry.affectedRunCount,
          totalOccurrences: entry.totalOccurrences,
          totalAvoidableCostUsd: entry.totalAvoidableCostUsd,
        };
      }
      return {
        type: 'retried_call',
        nodeType: entry.nodeType,
        name: entry.name,
        label: entry.name,
        affectedRunCount: entry.affectedRunCount,
        totalWastedAttempts: entry.totalWastedAttempts,
        totalAvoidableCostUsd: entry.totalAvoidableCostUsd,
      };
    })
    .sort((a, b) => b.totalAvoidableCostUsd - a.totalAvoidableCostUsd);

  return {
    runCount: reports.length,
    runName: names.size === 1 ? ([...names][0] ?? null) : null,
    cacheSupport: cacheSupportOf(sawCacheSupported, sawCacheUnsupported),
    pricingMode,
    pricedAsModel,
    findings,
    totalAvoidableCostUsd,
  };
}

/* ------------------------------------------------------------------ *
 * Terminal output                                                     *
 * ------------------------------------------------------------------ */

export function formatWasteReport(report: RunWasteReport): string {
  const lines: string[] = [];
  lines.push(`run "${report.name}"  ${report.llmCallCount} llm calls  ${report.runId}`);

  const hypothetical = report.pricingMode === 'hypothetical';

  if (report.findings.length === 0) {
    lines.push('  no waste detected', ...belowMinimumNote(report));
    return lines.join('\n');
  }

  if (hypothetical) {
    lines.push(`  ⚠⚠ HYPOTHETICAL COST — priced as ${report.pricedAsModel}, NOT real spend ⚠⚠`);
  }

  for (const finding of report.findings) {
    if (finding.type === 'uncached_static_content') {
      lines.push(
        `  ⚠ uncached static content — "${finding.label}" (${int(finding.baselineTokens)} tok) was resent ` +
          `${finding.recurrences} time(s) after the first send; ${finding.uncachedRecurrences} of those could have ` +
          `read it from cache but were billed for it. ` +
          `${int(finding.wastedTokens)} avoidable tokens, ${usd(finding.avoidableCostUsd)}` +
          `${hypothetical ? ' (hypothetical)' : ''}, net of cache writes.${rewriteHint(finding.rewrittenTokens)}`,
      );
    } else if (finding.type === 'orphaned_tool_call') {
      lines.push(
        `  ⚠ orphaned tool call — "${finding.toolName}" ran ${finding.occurrences} time(s) but its result ` +
          `never reached another model call before the run ended (hit an iteration cap, or an early exit).` +
          (finding.avoidableCostUsd > 0
            ? ` ${usd(finding.avoidableCostUsd)} of that was the tool's own LLM cost${hypothetical ? ' (hypothetical)' : ''}, spent for nothing.`
            : ''),
      );
    } else {
      const kind = finding.nodeType === 'llm_call' ? 'model call' : 'tool call';
      lines.push(
        `  ⚠ retried ${kind} — "${finding.name}" failed ${finding.wastedAttempts} time(s) and was superseded ` +
          `by a later attempt under the same step (status: error, followed by another same-name call).` +
          (finding.avoidableCostUsd > 0
            ? ` ${usd(finding.avoidableCostUsd)} spent on the failed attempt(s)${hypothetical ? ' (hypothetical)' : ''}.`
            : ''),
      );
    }
  }

  lines.push(...belowMinimumNote(report));

  if (report.cacheSupport === 'no') {
    lines.push(
      '  note: this provider has no caching concept at all — the uncached-static-content figures show the ' +
        'POTENTIAL savings on a caching-capable provider, not a fixable bug in your code as written.',
    );
  }

  lines.push(
    `  total avoidable: ${usd(report.totalAvoidableCostUsd)}${hypothetical ? '  (HYPOTHETICAL, priced as ' + report.pricedAsModel + ')' : ''}`,
  );
  return lines.join('\n');
}

export function formatAggregateWasteReport(agg: AggregateWasteReport): string {
  const lines: string[] = [];
  const label = agg.runName ? `"${agg.runName}"` : 'all runs';
  lines.push(`last ${agg.runCount} runs of ${label}`);

  if (agg.pricingMode === 'hypothetical') {
    lines.push(`  ⚠⚠ HYPOTHETICAL COST — priced as ${agg.pricedAsModel}, NOT real spend ⚠⚠`);
  } else if (agg.pricingMode === 'mixed') {
    lines.push(
      '  ⚠⚠ MIXED PRICING BASES — these runs were not all priced the same way — the total below is not ' +
        'meaningful. Re-run with a single, consistent `priceAs`. ⚠⚠',
    );
  }

  if (agg.findings.length === 0) {
    lines.push('  no waste detected');
    return lines.join('\n');
  }

  for (const finding of agg.findings) {
    if (finding.type === 'uncached_static_content') {
      lines.push(
        `  ⚠ "${finding.label}" uncached in ${finding.affectedRunCount} of ${agg.runCount} run(s) — ` +
          `${int(finding.totalWastedTokens)} avoidable tokens, ${usd(finding.totalAvoidableCostUsd)} total.` +
          rewriteHint(finding.totalRewrittenTokens),
      );
    } else if (finding.type === 'orphaned_tool_call') {
      lines.push(
        `  ⚠ "${finding.toolName}" orphaned in ${finding.affectedRunCount} of ${agg.runCount} run(s), ` +
          `${finding.totalOccurrences} occurrence(s) total` +
          (finding.totalAvoidableCostUsd > 0 ? ` — ${usd(finding.totalAvoidableCostUsd)} of wasted LLM cost.` : '.'),
      );
    } else {
      lines.push(
        `  ⚠ "${finding.name}" retried in ${finding.affectedRunCount} of ${agg.runCount} run(s), ` +
          `${finding.totalWastedAttempts} failed attempt(s) total` +
          (finding.totalAvoidableCostUsd > 0 ? ` — ${usd(finding.totalAvoidableCostUsd)} spent on failed attempts.` : '.'),
      );
    }
  }

  if (agg.cacheSupport === 'no') {
    lines.push('  note: none of these runs used a provider with a caching concept — see per-run breakdown.');
  }

  lines.push(
    `  total avoidable: ${usd(agg.totalAvoidableCostUsd)}${agg.pricingMode === 'hypothetical' ? '  (HYPOTHETICAL, priced as ' + agg.pricedAsModel + ')' : ''}`,
  );
  return lines.join('\n');
}

function rewriteHint(rewrittenTokens: number): string {
  if (rewrittenTokens <= 0) return '';
  return (
    ` ${int(rewrittenTokens)} of them were written to the cache again instead of read: look for something that ` +
    'changes near the start of the prompt, such as a timestamp or the order of the tools.'
  );
}

function belowMinimumNote(report: RunWasteReport): string[] {
  const below = report.belowCacheMinimum;
  if (!below) return [];
  return [
    `  note: ${int(below.prefixTokens)} tokens of repeated tools and system prompt were not counted — ` +
      `caching needs at least ${int(below.minimumTokens)} on this model.`,
  ];
}

function int(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function usd(value: number): string {
  return `$${value.toFixed(6)}`;
}
