/**
 * Google Gemini, via the Generative Language API (`generateContent`).
 *
 * Same contract as the other providers: presents an `AnthropicLike` client so
 * `wrapAnthropic` instruments it unchanged, and only this file knows Gemini's
 * wire format exists.
 *
 * Unlike OpenAI and Ollama, Gemini does NOT speak the OpenAI-compatible chat
 * shape, so none of `providers/openai-compat.ts` applies. Its format differs
 * on every axis that matters:
 *
 *   messages          `contents[]` with `role: "user" | "model"` (not "assistant")
 *   text              `parts[].text` rather than a content string or block list
 *   system prompt     top-level `systemInstruction`, not a message
 *   tools             `tools[].functionDeclarations[]`, schema under `parameters`
 *   tool call         `parts[].functionCall = { name, args }` — `args` is a real
 *                     OBJECT, not OpenAI's JSON-encoded string
 *   tool result       `parts[].functionResponse = { name, response }`, and it is
 *                     keyed by tool NAME. Newer models also issue an `id`
 *                     that must be echoed; older ones do not, so the
 *                     `tool_use` id is synthesized. What Gemini needs back
 *                     (`gemini_id`, `thought_signature`) rides on the content
 *                     blocks, which is why an agent loop must append
 *                     `response.content` unmodified — as it does for Anthropic.
 *
 * ── Caching: two systems, one field ──────────────────────────────────────
 *
 * Verified against ai.google.dev (2026-08). Gemini has two distinct caching
 * mechanisms that both report through the SAME usage field:
 *
 *   1. EXPLICIT (`cachedContents`) — genuinely unlike Anthropic. You must
 *      POST to a separate `/cachedContents` endpoint FIRST, get back a
 *      resource name, then pass it as `cachedContent` on the generate call.
 *      Billed as discounted cached tokens PLUS storage per hour of TTL.
 *   2. IMPLICIT — automatic on Gemini 2.5+, no storage cost, no hit
 *      guarantee. Prefix-sensitive like OpenAI's. Minimum ~2,048 tokens
 *      (2.5 Flash/Pro) or ~4,096 (newer models).
 *
 * Both surface as `usageMetadata.cachedContentTokenCount` and are otherwise
 * indistinguishable in the response. This client only uses implicit caching
 * (it never creates `cachedContents` resources), so any cache hit reported
 * here is implicit — but `usedExplicitCache` is recorded in metadata anyway,
 * keyed off whether the request carried a `cachedContent` name, so the
 * distinction survives if explicit caching is added later.
 *
 * The storage-per-hour cost of explicit caching is NOT included in any cost
 * figure fyren reports — it is time-based, and this library only models
 * token-based cost. `ModelRate.storagePerHour` records the rate so a report
 * can say the number is incomplete rather than silently omitting a real cost.
 *
 * Like OpenAI (and unlike Anthropic), `cachedContentTokenCount` is a SUBSET of
 * `promptTokenCount`, so fresh input is the difference. See
 * `tokensFromGeminiUsage`.
 */

import type {
  AnthropicCreateParams,
  AnthropicLike,
  AnthropicMessageLike,
} from './anthropic.ts';
import type { TokenBreakdown } from '../types.ts';
import {
  functionTools,
  imageSource,
  rejectUntranslatable,
  systemText,
  toolChoice,
  toolResultText,
  unsupported,
} from './translate.ts';

const PROVIDER = 'Gemini';

/* ------------------------------------------------------------------ *
 * Wire types                                                          *
 * ------------------------------------------------------------------ */

export interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response?: unknown };
  /** True on a thought summary, which is not part of the answer. */
  thought?: boolean;
  /** Opaque; must be returned on the same part, or newer models reject the follow-up turn. */
  thoughtSignature?: string;
}

export interface GeminiContent {
  role?: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiRequest {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  tools?: Array<{
    functionDeclarations: Array<{ name: string; description?: string; parameters?: unknown }>;
  }>;
  toolConfig?: {
    functionCallingConfig: { mode: 'AUTO' | 'ANY' | 'NONE'; allowedFunctionNames?: string[] };
  };
  generationConfig?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    stopSequences?: string[];
  };
  /** Explicit-cache resource name (`cachedContents/…`). Unused by this client — see the file header. */
  cachedContent?: string;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  totalTokenCount?: number;
  [key: string]: unknown;
}

export interface GeminiResponse {
  candidates?: Array<{
    content?: GeminiContent;
    finishReason?: string;
  }>;
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
  [key: string]: unknown;
}

/* ------------------------------------------------------------------ *
 * Request translation                                                 *
 * ------------------------------------------------------------------ */

export function toGeminiRequest(params: AnthropicCreateParams): GeminiRequest {
  rejectUntranslatable(PROVIDER, params, ['top_k']);
  const contents: GeminiContent[] = [];
  // Anthropic tool results carry only the call id; Gemini needs the name too.
  const calls = new Map<string, { name: string; geminiId?: string }>();

  for (const raw of Array.isArray(params.messages) ? params.messages : []) {
    const message = raw as { role?: unknown; content?: unknown };
    // Gemini's assistant role is "model"; everything else maps to "user".
    const role: 'user' | 'model' = message.role === 'assistant' ? 'model' : 'user';
    const content = message.content;

    if (typeof content === 'string') {
      if (content) contents.push({ role, parts: [{ text: content }] });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const parts: GeminiPart[] = [];
    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b?.type === 'text' && typeof b.text === 'string') {
        parts.push({ text: b.text, ...signatureOf(b) });
      } else if (b?.type === 'tool_use') {
        const name = String(b.name);
        const geminiId = typeof b.gemini_id === 'string' ? b.gemini_id : undefined;
        calls.set(String(b.id), { name, geminiId });
        parts.push({
          functionCall: {
            ...(geminiId !== undefined ? { id: geminiId } : {}),
            name,
            args: (b.input ?? {}) as Record<string, unknown>,
          },
          ...signatureOf(b),
        });
      } else if (b?.type === 'tool_result') {
        const call = calls.get(String(b.tool_use_id));
        const name = typeof b.name === 'string' ? b.name : call?.name;
        if (name === undefined) {
          throw unsupported(PROVIDER, `a tool_result whose tool_use ("${String(b.tool_use_id)}") is not in messages`);
        }
        parts.push({
          functionResponse: {
            ...(call?.geminiId !== undefined ? { id: call.geminiId } : {}),
            name,
            response: normalizeToolResult(b.content, b.is_error === true),
          },
        });
      } else if (b?.type === 'image') {
        const image = imageSource(PROVIDER, b);
        if (image.kind === 'url') throw unsupported(PROVIDER, 'images by URL; send base64 data');
        parts.push({ inlineData: { mimeType: image.mediaType, data: image.data } });
      } else {
        throw unsupported(PROVIDER, `"${String(b?.type)}" content blocks`);
      }
    }

    if (parts.length > 0) contents.push({ role, parts });
  }

  const request: GeminiRequest = { contents };

  const system = systemText(PROVIDER, params.system);
  if (system) request.systemInstruction = { parts: [{ text: system }] };

  const functionDeclarations = functionTools(PROVIDER, params.tools);
  if (functionDeclarations.length > 0) request.tools = [{ functionDeclarations }];

  const choice = toolChoice(PROVIDER, params.tool_choice);
  if (choice?.disableParallel) throw unsupported(PROVIDER, 'disable_parallel_tool_use');
  if (choice) {
    request.toolConfig = {
      functionCallingConfig:
        choice.type === 'tool'
          ? { mode: 'ANY', allowedFunctionNames: [choice.name!] }
          : { mode: choice.type.toUpperCase() as 'AUTO' | 'ANY' | 'NONE' },
    };
  }

  const generationConfig: NonNullable<GeminiRequest['generationConfig']> = {
    ...(typeof params.max_tokens === 'number' ? { maxOutputTokens: params.max_tokens } : {}),
    ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
    ...(typeof params.top_p === 'number' ? { topP: params.top_p } : {}),
    ...(typeof params.top_k === 'number' ? { topK: params.top_k } : {}),
    ...(Array.isArray(params.stop_sequences) ? { stopSequences: params.stop_sequences as string[] } : {}),
  };
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;

  return request;
}

function signatureOf(block: Record<string, unknown>): { thoughtSignature?: string } {
  return typeof block.thought_signature === 'string' ? { thoughtSignature: block.thought_signature } : {};
}

/** Gemini expects `response` to be a JSON object, so anything else gets wrapped. */
function normalizeToolResult(content: unknown, isError: boolean): unknown {
  if (isError) return { error: toolResultText(PROVIDER, content) };
  if (content === null || content === undefined) return {};
  if (typeof content === 'object' && !Array.isArray(content)) return content;
  return { result: toolResultText(PROVIDER, content) };
}

/* ------------------------------------------------------------------ *
 * Response translation                                                *
 * ------------------------------------------------------------------ */

export function fromGeminiResponse(
  response: GeminiResponse,
  requestedModel: string,
): AnthropicMessageLike {
  const candidate = response.candidates?.[0];
  const content: Array<Record<string, unknown>> = [];
  let sawFunctionCall = false;

  for (const part of candidate?.content?.parts ?? []) {
    if (part.thought) continue;
    const signature = part.thoughtSignature ? { thought_signature: part.thoughtSignature } : {};
    if (typeof part.text === 'string' && part.text) {
      content.push({ type: 'text', text: part.text, ...signature });
    } else if (part.functionCall) {
      sawFunctionCall = true;
      content.push({
        type: 'tool_use',
        // Older models return no call id. Synthesize a stable-enough one so
        // the agent loop (which pairs results to calls by id) still works.
        id: part.functionCall.id ?? `gemini_${part.functionCall.name}_${content.length}`,
        name: part.functionCall.name,
        input: part.functionCall.args ?? {},
        ...(part.functionCall.id !== undefined ? { gemini_id: part.functionCall.id } : {}),
        ...signature,
      });
    }
  }

  return {
    model: response.modelVersion ?? requestedModel,
    stop_reason: sawFunctionCall ? 'tool_use' : stopReason(candidate?.finishReason),
    content,
    usage: geminiUsageToAnthropicShape(response.usageMetadata),
  };
}

function stopReason(finishReason: string | undefined): string {
  if (finishReason === 'MAX_TOKENS') return 'max_tokens';
  if (finishReason === undefined || finishReason === 'STOP') return 'end_turn';
  // SAFETY, RECITATION, MALFORMED_FUNCTION_CALL, ...: the reply was cut off or
  // withheld. Anthropic's closest value; the exact reason has no equivalent.
  return 'refusal';
}

/**
 * Map Gemini usage onto fyren's `TokenBreakdown`.
 *
 * `cachedContentTokenCount` is a SUBSET of `promptTokenCount` (same as
 * OpenAI, opposite of Anthropic), so fresh input is the difference. Gemini
 * reports no cache-WRITE token count at all, so `cacheWrite` is always 0 here.
 * That costs nothing until 2027-01-12, when Gemini 4 starts billing writes;
 * see `possibleUnreportedWriteCost` in pricing.ts.
 *
 * Thinking is the opposite of Anthropic and OpenAI: `candidatesTokenCount`
 * EXCLUDES `thoughtsTokenCount` (the API defines the total as prompt +
 * tool-use prompt + thoughts + candidates) and both are billed at the output
 * rate, so they are added here. Tool-use prompt tokens are likewise input that
 * `promptTokenCount` leaves out.
 */
export function tokensFromGeminiUsage(usage: GeminiUsageMetadata | undefined): TokenBreakdown {
  const prompt = num(usage?.promptTokenCount);
  const cacheRead = num(usage?.cachedContentTokenCount);

  return {
    input: Math.max(0, prompt - cacheRead) + num(usage?.toolUsePromptTokenCount),
    output: num(usage?.candidatesTokenCount) + num(usage?.thoughtsTokenCount),
    // From here on it is a subset of `output`, as on every other provider.
    thinking: num(usage?.thoughtsTokenCount),
    cacheRead,
    cacheWrite: 0,
  };
}

function geminiUsageToAnthropicShape(
  usage: GeminiUsageMetadata | undefined,
): Record<string, number> {
  const tokens = tokensFromGeminiUsage(usage);
  return {
    input_tokens: tokens.input,
    output_tokens: tokens.output,
    cache_read_input_tokens: tokens.cacheRead,
    cache_creation_input_tokens: tokens.cacheWrite,
  };
}

/* ------------------------------------------------------------------ *
 * Client                                                              *
 * ------------------------------------------------------------------ */

export interface GeminiClientOptions {
  apiKey: string;
  /** Default `https://generativelanguage.googleapis.com/v1beta`. */
  baseUrl?: string;
  /** Per-request timeout, ms. Default 2 minutes. */
  timeoutMs?: number;
}

/** Build an `AnthropicLike` client backed by the real Gemini API. */
export function createGeminiClient(options: GeminiClientOptions): AnthropicLike {
  const baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
    /\/+$/,
    '',
  );
  const timeoutMs = options.timeoutMs ?? 120_000;

  const request = async (path: string, body: unknown): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': options.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw connectionError(err, baseUrl);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Gemini request failed (${response.status} ${response.statusText}): ${text || '(no body)'}`,
      );
    }
    return response.json();
  };

  return {
    messages: {
      async create(params: AnthropicCreateParams): Promise<AnthropicMessageLike> {
        const model = normalizeModel(params.model);
        const body = toGeminiRequest(params);
        const json = (await request(
          `/models/${model}:generateContent`,
          body,
        )) as GeminiResponse;
        return fromGeminiResponse(json, model);
      },

      /**
       * Gemini has a real token-counting endpoint, so precise mode works here
       * (unlike Ollama and this OpenAI client). Passing the full
       * `generateContentRequest` — rather than bare `contents` — is what makes
       * the count include system instructions and tool declarations.
       */
      async countTokens(params: AnthropicCreateParams): Promise<{ input_tokens: number }> {
        const model = normalizeModel(params.model);
        const json = (await request(`/models/${model}:countTokens`, {
          generateContentRequest: { ...toGeminiRequest(params), model: `models/${model}` },
        })) as { totalTokens?: number };
        return { input_tokens: num(json.totalTokens) };
      },
    },
  };
}

/** Gemini's REST path wants a bare id; callers may pass `models/gemini-…`. */
function normalizeModel(model: unknown): string {
  return typeof model === 'string' ? model.replace(/^models\//, '') : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function connectionError(err: unknown, baseUrl: string): Error {
  if (err instanceof Error && err.name === 'AbortError') {
    return new Error(`Gemini request timed out against ${baseUrl}.`);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`Could not reach Gemini at ${baseUrl} (${message}).`);
}
