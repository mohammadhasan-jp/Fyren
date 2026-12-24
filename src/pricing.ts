/**
 * Model pricing, USD per 1M tokens.
 *
 * Kept as plain data so it is trivial to update — pricing changes more often
 * than code does.
 *
 * ── Why cache multipliers live PER MODEL, not as module constants ──────────
 *
 * They used to be two constants (1.25x write, 0.1x read) because Anthropic was
 * the only provider. That is wrong the moment a second provider exists:
 *
 *   Anthropic                  write 1.25x   read 0.1x
 *   OpenAI GPT-5.6 and later   write 1.25x   read 0.1x
 *   OpenAI GPT-5.5 and earlier write 1x      read 0.1x
 *   OpenAI GPT-4.1 family      write 1x      read 0.25x
 *   Newest Claude and GPT-6.x  write 1.25x   read 0.05x (Fable 5.1+: 0.025x)
 *   Gemini                     write 1x*     read 0.1x
 *   Gemini 4                   write 1x      read 0.05x (write 1.25x from 2027-01-12)
 *
 * (*Gemini explicit `cachedContents` bills storage per hour of TTL instead of
 * a per-write token charge — a time-based cost this token-based model cannot
 * represent, so it is not counted here. See `storagePerHour` below.)
 *
 * Verified against provider docs 2026-12-23, except the rows marked otherwise.
 * A wrong multiplier silently misreports every cost figure downstream, so these
 * are data, not assumptions.
 *
 * `thinking` tokens are deliberately absent: they are billed as part of
 * `output`, so they are already covered by the output rate.
 */

export interface ModelRate {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /**
   * Multiplier on `input` for a token served FROM cache. Provider-specific —
   * 0.1 (90% off) on most current models, 0.25 on OpenAI's GPT-4.1 family.
   */
  cacheReadMultiplier: number;
  /**
   * Multiplier on `input` for a token WRITTEN to cache — the whole price of
   * that token, not a surcharge on top of it. `1` means caching it added
   * nothing: true for every OpenAI model before GPT-5.6, and for Gemini (which
   * charges storage-time instead). It is not `0`: the token was still input.
   */
  cacheWriteMultiplier: number;
  /**
   * Which provider's pricing this row describes. Informational — used by
   * reports to explain *why* a cache figure looks the way it does.
   */
  provider: 'anthropic' | 'openai' | 'gemini';
  /**
   * USD per 1M cached tokens per hour of retention, for providers that bill
   * cache STORAGE by time rather than by write (Gemini explicit caching).
   * Absent everywhere else. Not included in `estimateCost` — it needs a
   * duration this library does not track — but recorded so a report can say
   * the number is incomplete rather than silently omitting a real cost.
   */
  storagePerHour?: number;
  /**
   * Some models price differently above a context-length threshold (Gemini
   * Pro: one rate at <=200k prompt tokens, a higher one above). When present,
   * `estimateCost` switches to `aboveThreshold` once total input exceeds it.
   */
  contextThreshold?: {
    tokens: number;
    aboveThreshold: Pick<ModelRate, 'input' | 'output'>;
  };
  /**
   * A price change the provider has already announced. Applied by the date of
   * the CALL, so upgrading fyren (or just letting time pass) never re-prices
   * runs that were billed at the old rate.
   */
  scheduledChange?: Partial<Pick<ModelRate, 'input' | 'output' | 'cacheWriteMultiplier'>> & { from: string };
}

/** Writes 1.25x, reads 0.1x: most Claude models, and OpenAI from GPT-5.6. */
const PAID_WRITE_CACHE = { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 } as const;
/** Same writes, deeper read discount: Claude 5.5/5.6 and the later GPT-6.x models. */
const DEEP_READ_CACHE = { cacheReadMultiplier: 0.05, cacheWriteMultiplier: 1.25 } as const;
/** Claude Fable/Mythos 5.1 and 5.2. */
const DEEPEST_READ_CACHE = { cacheReadMultiplier: 0.025, cacheWriteMultiplier: 1.25 } as const;
/** OpenAI before GPT-5.6, and Gemini: reads discounted, writes at the plain input rate. */
const FREE_WRITE_CACHE = { cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1 } as const;
/** Gemini 4, whose writes stop being free on 2027-01-12. */
const GEMINI_4_CACHE = {
  cacheReadMultiplier: 0.05,
  cacheWriteMultiplier: 1,
  scheduledChange: { from: '2027-01-12T00:00:00Z', cacheWriteMultiplier: 1.25 },
} as const;
/** GPT-4.1 family, o3, o4-mini. */
const QUARTER_READ_CACHE = { cacheReadMultiplier: 0.25, cacheWriteMultiplier: 1 } as const;
/** GPT-4o family. */
const HALF_READ_CACHE = { cacheReadMultiplier: 0.5, cacheWriteMultiplier: 1 } as const;
/** Models with no published cached-input price: a cached token costs a full one. */
const NO_CACHE_DISCOUNT = { cacheReadMultiplier: 1, cacheWriteMultiplier: 1 } as const;

/** OpenAI's long-context rate covers the whole request once input passes 272k tokens. */
const above272k = (input: number, output: number) => ({
  contextThreshold: { tokens: 272_000, aboveThreshold: { input, output } },
});

export const PRICING: Record<string, ModelRate> = {
  /* ---- Anthropic ---- */
  'claude-fable-5-2': { input: 8, output: 40, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-mythos-5-2': { input: 8, output: 40, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-fable-5-1': { input: 10, output: 50, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-mythos-5-1': { input: 10, output: 50, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-fable-5': { input: 10, output: 50, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-mythos-5': { input: 10, output: 50, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-5-6': { input: 4, output: 20, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-opus-5-5': { input: 4, output: 20, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-opus-5': { input: 5, output: 25, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4-8': { input: 5, output: 25, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4-7': { input: 5, output: 25, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4-6': { input: 5, output: 25, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4-5': { input: 5, output: 25, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4-1': { input: 15, output: 75, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-opus-4': { input: 15, output: 75, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-sonnet-5-6': { input: 2, output: 10, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-sonnet-5-5': { input: 2, output: 10, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-sonnet-5': { input: 2, output: 10, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-sonnet-4-6': { input: 3, output: 15, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-sonnet-4-5': { input: 3, output: 15, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-sonnet-4': { input: 3, output: 15, provider: 'anthropic', ...PAID_WRITE_CACHE },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    provider: 'anthropic',
    ...PAID_WRITE_CACHE,
    contextThreshold: { tokens: 100_000, aboveThreshold: { input: 0.5, output: 2.5 } },
  },
  'claude-haiku-4-5': { input: 1, output: 5, provider: 'anthropic', ...PAID_WRITE_CACHE },

  /* Fast mode is a premium rate, not a suffix to ignore. */
  'claude-fable-5-2-fast': { input: 16, output: 80, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-mythos-5-2-fast': { input: 16, output: 80, provider: 'anthropic', ...DEEPEST_READ_CACHE },
  'claude-opus-5-6-fast': { input: 8, output: 40, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-opus-5-5-fast': { input: 8, output: 40, provider: 'anthropic', ...DEEP_READ_CACHE },
  'claude-opus-5-fast': { input: 10, output: 50, provider: 'anthropic', ...PAID_WRITE_CACHE },

  /* ---- OpenAI. Note the cache-write split at GPT-5.6. ---- */
  'gpt-6.3-astra': { input: 8, output: 40, provider: 'openai', ...DEEP_READ_CACHE, ...above272k(16, 60) },
  'gpt-6.2-astra': { input: 8, output: 40, provider: 'openai', ...DEEP_READ_CACHE, ...above272k(16, 60) },
  'gpt-6-astra': { input: 10, output: 50, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(20, 75) },
  'gpt-6.2-sol': { input: 2, output: 10, provider: 'openai', ...DEEP_READ_CACHE, ...above272k(4, 15) },
  'gpt-6.1-sol': { input: 2, output: 10, provider: 'openai', ...DEEP_READ_CACHE, ...above272k(4, 15) },
  'gpt-6-sol': { input: 2, output: 10, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(4, 15) },
  'gpt-6.1-terra': { input: 1, output: 5, provider: 'openai', ...DEEP_READ_CACHE, ...above272k(2, 7.5) },
  'gpt-6-luna': { input: 0.1, output: 0.5, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(0.2, 0.75) },
  'gpt-5.6-sol': { input: 5, output: 30, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(10, 45) },
  'gpt-5.6-terra': { input: 2, output: 12, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(4, 18) },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, provider: 'openai', ...PAID_WRITE_CACHE, ...above272k(0.4, 1.8) },
  'gpt-5.5': { input: 5, output: 30, provider: 'openai', ...FREE_WRITE_CACHE, ...above272k(10, 45) },
  'gpt-5.5-pro': { input: 30, output: 180, provider: 'openai', ...NO_CACHE_DISCOUNT },
  'gpt-5.4': { input: 2.5, output: 15, provider: 'openai', ...FREE_WRITE_CACHE, ...above272k(5, 22.5) },
  'gpt-5.4-pro': { input: 30, output: 180, provider: 'openai', ...NO_CACHE_DISCOUNT },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5.4-nano': { input: 0.2, output: 1.25, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5.3-codex': { input: 1.75, output: 14, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5.2': { input: 1.75, output: 14, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5.2-pro': { input: 21, output: 168, provider: 'openai', ...NO_CACHE_DISCOUNT },
  'gpt-5.1': { input: 1.25, output: 10, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5': { input: 1.25, output: 10, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5-mini': { input: 0.25, output: 2, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5-nano': { input: 0.05, output: 0.4, provider: 'openai', ...FREE_WRITE_CACHE },
  'gpt-5-pro': { input: 15, output: 120, provider: 'openai', ...NO_CACHE_DISCOUNT },
  'gpt-4.1': { input: 2, output: 8, provider: 'openai', ...QUARTER_READ_CACHE },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, provider: 'openai', ...QUARTER_READ_CACHE },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, provider: 'openai', ...QUARTER_READ_CACHE },
  'gpt-4o': { input: 2.5, output: 10, provider: 'openai', ...HALF_READ_CACHE },
  'gpt-4o-mini': { input: 0.15, output: 0.6, provider: 'openai', ...HALF_READ_CACHE },
  'o4-mini': { input: 1.1, output: 4.4, provider: 'openai', ...QUARTER_READ_CACHE },

  /* ---- Google Gemini. Rates are for text; audio input costs more on some. ---- */
  'gemini-4-carbon': { input: 4, output: 20, provider: 'gemini', ...GEMINI_4_CACHE },
  'gemini-4-neon': { input: 3, output: 15, provider: 'gemini', ...GEMINI_4_CACHE },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, provider: 'gemini', ...GEMINI_4_CACHE },
  'gemini-helium': { input: 1.5, output: 7.5, provider: 'gemini', ...GEMINI_4_CACHE },
  'gemini-3.8-flash': {
    input: 0.75,
    output: 3.75,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    scheduledChange: { from: '2027-01-01T00:00:00Z', input: 1.5, output: 7.5 },
  },
  'gemini-3.6-flash': {
    input: 0.75,
    output: 3.75,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    scheduledChange: { from: '2027-01-01T00:00:00Z', input: 1.5, output: 7.5 },
  },
  // No longer on Google's pricing page: 3.7-flash and the two 2.5 models below
  // (flash, pro) keep the rate verified in 2026-08.
  'gemini-3.7-flash': {
    input: 0.75,
    output: 3.75,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 0.5,
  },
  'gemini-3.5-flash-lite': {
    input: 0.3,
    output: 2.5,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 1,
  },
  'gemini-3.1-pro-preview': {
    input: 2,
    output: 12,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 4.5,
    contextThreshold: { tokens: 200_000, aboveThreshold: { input: 4, output: 18 } },
  },
  'gemini-3.1-flash-lite': {
    input: 0.25,
    output: 1.5,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 1,
  },
  // This and 2.5-flash-lite were read from a summary of Google's page, not its text.
  'gemini-3-flash-preview': {
    input: 0.5,
    output: 3,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 1,
  },
  'gemini-2.5-flash': {
    input: 0.3,
    output: 2.5,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 1,
  },
  'gemini-2.5-flash-lite': {
    input: 0.1,
    output: 0.4,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    storagePerHour: 1,
  },
  'gemini-2.5-pro': {
    input: 1.25,
    output: 10,
    provider: 'gemini',
    ...FREE_WRITE_CACHE,
    contextThreshold: { tokens: 200_000, aboveThreshold: { input: 2.5, output: 15 } },
  },
};

/**
 * Strip everything around a model id that does not change which model it is:
 * gateway and cloud prefixes (`anthropic/`, Bedrock's `us.anthropic.`,
 * Gemini's `models/`), release dates, Bedrock's `-v1:0`, and `-latest`.
 *
 * Bedrock and Vertex may charge a regional premium on top; the figure here is
 * the provider's own list price.
 */
function canonicalModelId(model: string): string {
  const id = model
    .toLowerCase()
    .replace(/^(?:models|anthropic|google|openai|vertex_ai|bedrock)\//, '')
    .replace(/^(?:[a-z]+\.)?anthropic\./, '')
    // Bedrock puts the revision after the date, Vertex before it.
    .replace(/(?:-v\d+(?::\d+)?|[-@](?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest))+$/, '');

  // Gateways write "claude-sonnet-4.5" for Anthropic's "claude-sonnet-4-5".
  if (id.startsWith('claude-')) return id.replace(/(\d)\.(\d)/, '$1-$2');
  // Gemini's stable revisions: "gemini-2.5-flash-001".
  if (id.startsWith('gemini-')) return id.replace(/-0\d\d$/, '');
  return id;
}

/**
 * Resolve a model id to the rate in force at `at` (epoch ms, default now).
 *
 * After normalising, the match is EXACT. This used to fall back to the longest
 * matching prefix, which priced `gpt-5-mini` as `gpt-5` (5x too high) and every
 * new model as whichever older sibling its name started with. "Unknown" is
 * reported to the user; a confident wrong price is not.
 */
export function rateFor(model: string | null | undefined, at: number = Date.now()): ModelRate | null {
  if (!model) return null;
  const id = canonicalModelId(model);
  const rate = Object.hasOwn(PRICING, id) ? PRICING[id]! : null;

  const change = rate?.scheduledChange;
  if (rate && change && at >= Date.parse(change.from)) {
    const { from: _from, ...changed } = change;
    return { ...rate, ...changed };
  }
  return rate;
}

/** What a provider requires before a repeated prefix can be served from cache. */
export interface CacheLimits {
  /** Shorter prefixes are processed uncached, without an error, even when marked. */
  minTokens: number;
  /** How long an entry lives by default, counted from the start of the request that last used it. */
  lifetimeMs: number;
}

/** Anthropic's documented minimums, where they differ from the 512 of the 5.x models. */
const ANTHROPIC_MIN_CACHEABLE_TOKENS: Record<string, number> = {
  'claude-opus-4-8': 1024,
  'claude-opus-4-7': 2048,
  'claude-opus-4-6': 4096,
  'claude-opus-4-5': 4096,
  'claude-opus-4-1': 1024,
  'claude-sonnet-5': 1024,
  'claude-sonnet-4-6': 1024,
  'claude-haiku-4-5': 4096,
  // No longer in the documented table; not re-verified there.
  'claude-opus-4': 1024,
  'claude-sonnet-4-5': 1024,
  'claude-sonnet-4': 1024,
};

/** The lowest minimum any provider documents: below it, nothing is cacheable anywhere. */
const LOWEST_MIN_CACHEABLE_TOKENS = 512;

const MINUTE_MS = 60_000;

/**
 * Where a provider gives a range or promises nothing (older OpenAI models,
 * Gemini's implicit cache), the lifetime is the short end: reporting a saving
 * the caller could not have had is worse than missing one.
 */
export function cacheLimitsFor(model: string | null | undefined): CacheLimits {
  const id = model ? canonicalModelId(model).replace(/-fast$/, '') : '';
  const rate = Object.hasOwn(PRICING, id) ? PRICING[id]! : null;
  const lifetimeMs = 5 * MINUTE_MS;

  if (rate?.provider === 'openai') {
    // OpenAI charges for writes from GPT-5.6 on, the same models that promise 30 minutes.
    return { minTokens: 1024, lifetimeMs: rate.cacheWriteMultiplier > 1 ? 30 * MINUTE_MS : lifetimeMs };
  }
  if (rate?.provider === 'gemini') {
    return { minTokens: id.startsWith('gemini-2.5') ? 2048 : 4096, lifetimeMs };
  }
  return { minTokens: ANTHROPIC_MIN_CACHEABLE_TOKENS[id] ?? LOWEST_MIN_CACHEABLE_TOKENS, lifetimeMs };
}

/**
 * The most this call may have cost beyond `estimateCost`, because of cache
 * writes its provider bills but does not report.
 *
 * Gemini 4 charges 1.25x for writes from 2027-01-12, writes by default, and has
 * no usage field for them. A request can also opt out, and batch jobs are
 * exempt, so any figure between 0 and this one is possible.
 */
export function possibleUnreportedWriteCost(
  model: string | null | undefined,
  tokens: CostInput,
  at: number = Date.now(),
): number {
  const rate = rateFor(model, at);
  if (rate?.provider !== 'gemini' || rate.cacheWriteMultiplier <= 1 || tokens.cacheWrite > 0) return 0;

  const totalInput = tokens.input + tokens.cacheRead;
  if (totalInput < cacheLimitsFor(model).minTokens) return 0;
  return (tokens.input * effectiveRate(rate, totalInput).input * (rate.cacheWriteMultiplier - 1)) / 1_000_000;
}

export interface CostInput {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * The input/output rates that actually apply to a call, after resolving any
 * context-length tier. Exported because the analysis layer prices per segment
 * and must use the same tier the run as a whole fell into.
 */
export function effectiveRate(rate: ModelRate, totalInputTokens: number): Pick<ModelRate, 'input' | 'output'> {
  const tier = rate.contextThreshold;
  if (tier && totalInputTokens > tier.tokens) return tier.aboveThreshold;
  return { input: rate.input, output: rate.output };
}

/** Estimated cost in USD. Returns 0 for unknown models rather than throwing. */
export function estimateCost(
  model: string | null | undefined,
  tokens: CostInput,
  at: number = Date.now(),
): number {
  const rate = rateFor(model, at);
  if (!rate) return 0;

  const totalInput = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const { input, output } = effectiveRate(rate, totalInput);

  const usd =
    (tokens.input * input +
      tokens.output * output +
      tokens.cacheWrite * input * rate.cacheWriteMultiplier +
      tokens.cacheRead * input * rate.cacheReadMultiplier) /
    1_000_000;

  return usd;
}

/** True when we have no price for this model, so callers can flag "cost unknown". */
export function isPricingKnown(model: string | null | undefined): boolean {
  return rateFor(model) !== null;
}
