/**
 * The agent behind `fyren demo`: invented, but priced and analysed by the same
 * code as a real one. A support bot answers three tickets, first with nothing
 * cached, then with one cache breakpoint after its system prompt.
 *
 * Rows are written through Storage rather than the Profiler, because the demo
 * needs plausible durations without making anyone wait for them.
 */

import { randomUUID } from 'node:crypto';

import { estimateCost } from '../pricing.ts';
import { Storage } from '../storage.ts';
import { emptyTokens } from '../types.ts';
import type { InputComposition, NodeType, RunNode, TokenBreakdown, WriteOp } from '../types.ts';

export const UNCACHED_AGENT = 'support-agent';
export const CACHED_AGENT = 'support-agent-cached';

const MODEL = 'claude-opus-5-6';
const MINUTE_MS = 60_000;
/** Longer than the 5-minute cache lifetime, so each run writes its own cache entry. */
const RUN_GAP_MS = 12 * MINUTE_MS;
const CHARS_PER_TOKEN = 4;

const TOOL_DEFS = 1800;
const SYSTEM = 2400;

/** Tokens per call. The conversation grows while tools and system prompt stay the same. */
const TICKET_CALLS = [
  { history: 0, toolResults: 0, latest: 60, output: 90 },
  { history: 150, toolResults: 900, latest: 0, output: 110 },
  { history: 260, toolResults: 1700, latest: 0, output: 320 },
] as const;
const TOOLS_BETWEEN_CALLS = ['lookup_order', 'search_help_center'] as const;

export function writeDemoRuns(dbPath: string, now: number = Date.now()): void {
  const agents = [
    { name: UNCACHED_AGENT, cached: false },
    { name: CACHED_AGENT, cached: true },
  ];
  const runs = agents.flatMap((agent) => TICKET_CALLS.map(() => agent));

  const storage = new Storage(dbPath);
  try {
    runs.forEach(({ name, cached }, index) => {
      storage.applyBatch(ticketRun(name, cached, now - (runs.length - index) * RUN_GAP_MS));
    });
  } finally {
    storage.close();
  }
}

function ticketRun(name: string, cached: boolean, startedAt: number): WriteOp[] {
  const runId = randomUUID();
  const children: WriteOp[] = [];
  let clock = startedAt;

  const add = (type: NodeType, nodeName: string, tookMs: number, call?: Partial<RunNode>): void => {
    children.push(
      ...finished({ ...node(type, nodeName, clock), parentId: runId, rootId: runId, ...call }, clock + tookMs),
    );
    clock += tookMs;
  };

  TICKET_CALLS.forEach((call, index) => {
    const prefix = TOOL_DEFS + SYSTEM;
    const rest = call.history + call.toolResults + call.latest;
    const usage = !cached
      ? { input: prefix + rest }
      : index === 0
        ? { input: rest, cacheWrite: prefix }
        : { input: rest, cacheRead: prefix };
    const tokens: TokenBreakdown = { ...emptyTokens(), ...usage, output: call.output };
    const inputComposition: InputComposition = {
      chars: {
        toolDefs: TOOL_DEFS * CHARS_PER_TOKEN,
        system: SYSTEM * CHARS_PER_TOKEN,
        history: call.history * CHARS_PER_TOKEN,
        toolResults: call.toolResults * CHARS_PER_TOKEN,
        latest: call.latest * CHARS_PER_TOKEN,
      },
      tokens: null,
      source: 'chars',
    };
    add('llm_call', MODEL, 1400 + call.output * 12, {
      provider: 'anthropic',
      model: MODEL,
      tokens,
      costUsd: estimateCost(MODEL, tokens, clock),
      inputComposition,
    });

    const tool = TOOLS_BETWEEN_CALLS[index];
    if (tool) add('tool_call', tool, 240);
  });

  const run = { ...node('run', name, startedAt), id: runId, rootId: runId };
  return [...finished(run, clock), ...children];
}

function node(type: NodeType, name: string, startedAt: number): RunNode {
  const id = randomUUID();
  return {
    id,
    parentId: null,
    rootId: id,
    type,
    name,
    status: 'running',
    startedAt,
    endedAt: null,
    durationMs: null,
    tokens: emptyTokens(),
    costUsd: 0,
    provider: null,
    model: null,
    cacheSupported: true,
    error: null,
    metadata: {},
    inputComposition: null,
  };
}

function finished(running: RunNode, endedAt: number): WriteOp[] {
  const { id, tokens, costUsd, provider, model, cacheSupported, error, metadata, inputComposition } = running;
  return [
    { kind: 'insert', node: running },
    {
      kind: 'finish',
      status: 'ok',
      id,
      endedAt,
      tokens,
      costUsd,
      provider,
      model,
      cacheSupported,
      error,
      metadata,
      inputComposition,
    },
  ];
}
