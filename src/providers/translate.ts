/**
 * Pieces shared by every adapter that translates Anthropic-shaped params into
 * another provider's request.
 *
 * The rule they enforce: a request field is translated or refused, never
 * dropped. A silently missing system prompt or image still produces a
 * plausible answer, so the caller has no way to notice.
 */

import type { AnthropicCreateParams } from './anthropic.ts';

const COMMON_PARAMS = [
  'model',
  'system',
  'messages',
  'tools',
  'tool_choice',
  'max_tokens',
  'temperature',
  'top_p',
  'stop_sequences',
];

/** Anthropic-only bookkeeping and routing: leaving these out does not change what is being asked. */
const IGNORABLE_PARAMS = ['metadata', 'service_tier', 'cache_control', 'inference_geo', 'betas'];

export function rejectUntranslatable(
  provider: string,
  params: AnthropicCreateParams,
  alsoSupported: readonly string[] = [],
): void {
  const known = new Set([...COMMON_PARAMS, ...IGNORABLE_PARAMS, ...alsoSupported]);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || known.has(key)) continue;
    if (key === 'stream' && value === false) continue;
    throw unsupported(provider, `the "${key}" parameter`);
  }
}

export function unsupported(provider: string, what: string): Error {
  return new Error(`fyren's ${provider} client does not support ${what}.`);
}

/** `system` is either a string or an array of text blocks (the form that carries `cache_control`). */
export function systemText(provider: string, system: unknown): string {
  if (system === undefined || system === null) return '';
  return blocksToText(provider, system, 'system prompt');
}

/** Tool output as text. Non-block payloads (a plain object) are kept as JSON. */
export function toolResultText(provider: string, content: unknown): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  const looksLikeBlocks =
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => typeof (block as { type?: unknown } | null)?.type === 'string');
  return looksLikeBlocks ? blocksToText(provider, content, 'tool_result') : JSON.stringify(content);
}

function blocksToText(provider: string, content: unknown, where: string): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw unsupported(provider, `this ${where} format`);
  return content
    .map((block: unknown) => {
      const b = block as { type?: unknown; text?: unknown } | null;
      if (b?.type === 'text' && typeof b.text === 'string') return b.text;
      throw unsupported(provider, `"${String(b?.type)}" blocks inside a ${where}`);
    })
    .join('\n');
}

export type ImageSource =
  | { kind: 'base64'; mediaType: string; data: string }
  | { kind: 'url'; url: string };

export function imageSource(provider: string, block: Record<string, unknown>): ImageSource {
  const source = block.source as Record<string, unknown> | undefined;
  if (source?.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string') {
    return { kind: 'base64', mediaType: source.media_type, data: source.data };
  }
  if (source?.type === 'url' && typeof source.url === 'string') return { kind: 'url', url: source.url };
  throw unsupported(provider, `images from a "${String(source?.type)}" source`);
}

export interface FunctionTool {
  name: string;
  description?: string;
  parameters: unknown;
}

/** Custom tools only — Anthropic's server-side tools (web search, bash, ...) run on Anthropic. */
export function functionTools(provider: string, tools: unknown): FunctionTool[] {
  if (!Array.isArray(tools)) return [];
  return (tools as Array<Record<string, unknown>>).map((tool) => {
    if (tool.type !== undefined && tool.type !== 'custom') {
      throw unsupported(provider, `the built-in tool "${String(tool.type)}"`);
    }
    return {
      name: String(tool.name),
      description: typeof tool.description === 'string' ? tool.description : undefined,
      parameters: tool.input_schema,
    };
  });
}

export interface ToolChoice {
  type: 'auto' | 'any' | 'none' | 'tool';
  name?: string;
  disableParallel: boolean;
}

export function toolChoice(provider: string, value: unknown): ToolChoice | null {
  if (value === undefined || value === null) return null;
  const choice = value as { type?: unknown; name?: unknown; disable_parallel_tool_use?: unknown };
  const disableParallel = choice.disable_parallel_tool_use === true;
  switch (choice.type) {
    case 'auto':
    case 'any':
    case 'none':
      return { type: choice.type, disableParallel };
    case 'tool':
      return { type: 'tool', name: String(choice.name), disableParallel };
    default:
      throw unsupported(provider, `tool_choice "${String(choice.type)}"`);
  }
}
