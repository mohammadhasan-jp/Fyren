/**
 * What the adapters send must be what the caller asked for: everything in the
 * request is either translated or refused, never silently dropped. And a call
 * that streams must record what it cost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createOllamaClient,
  createOpenAiClient,
  createProfiler,
  fromGeminiResponse,
  fromOpenAiCompatResponse,
  fyrenMiddleware,
  toGeminiRequest,
  toOpenAiCompatRequest,
  wrapAnthropic,
} from '../src/index.ts';
import type { AnthropicLike } from '../src/index.ts';

const HI = [{ role: 'user', content: 'hi' }];
const CACHED_SYSTEM = [
  { type: 'text', text: 'Rule one.', cache_control: { type: 'ephemeral' } },
  { type: 'text', text: 'Rule two.' },
];
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } };

/* --------------------------- OpenAI-compatible --------------------------- */

test('OpenAI: a system prompt given as text blocks is sent, not dropped', () => {
  const body = toOpenAiCompatRequest({ model: 'm', system: CACHED_SYSTEM, messages: HI });
  assert.deepEqual(body.messages[0], { role: 'system', content: 'Rule one.\nRule two.' });
});

test('OpenAI: sampling, stop and tool-choice settings are translated', () => {
  const body = toOpenAiCompatRequest({
    model: 'm',
    messages: HI,
    temperature: 0,
    top_p: 0.9,
    stop_sequences: ['END'],
    tool_choice: { type: 'tool', name: 'search', disable_parallel_tool_use: true },
  });
  assert.equal(body.temperature, 0);
  assert.equal(body.top_p, 0.9);
  assert.deepEqual(body.stop, ['END']);
  assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'search' } });
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(toOpenAiCompatRequest({ model: 'm', messages: HI, tool_choice: { type: 'any' } }).tool_choice, 'required');
});

test('OpenAI: images become image_url parts next to the text', () => {
  const body = toOpenAiCompatRequest({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, IMAGE] }],
  });
  assert.deepEqual(body.messages[0]!.content, [
    { type: 'text', text: 'what is this?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } },
  ]);
});

test('OpenAI: tool results made of text blocks arrive as text', () => {
  const body = toOpenAiCompatRequest({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'OK' }] }] }],
  });
  assert.deepEqual(body.messages, [{ role: 'tool', tool_call_id: 'c1', content: 'OK' }]);
});

test('what cannot be translated is refused by name', () => {
  for (const translate of [toOpenAiCompatRequest, toGeminiRequest]) {
    assert.throws(() => translate({ model: 'm', messages: HI, stream: true }), /stream/);
    assert.throws(() => translate({ model: 'm', messages: HI, thinking: { type: 'enabled' } }), /thinking/);
    assert.throws(() => translate({ model: 'm', messages: [{ role: 'user', content: [{ type: 'document' }] }] }), /document/);
    assert.throws(() => translate({ model: 'm', messages: HI, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }), /web_search/);
    // Settings that change nothing about the answer are fine to leave out.
    assert.doesNotThrow(() => translate({ model: 'm', messages: HI, metadata: { user_id: 'u' }, stream: false }));
  }
});

test('a truncated reply reports max_tokens, not a normal end of turn', () => {
  assert.equal(fromOpenAiCompatResponse({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }, 'm').stop_reason, 'max_tokens');
  assert.equal(fromGeminiResponse({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' }] }, 'm').stop_reason, 'max_tokens');
});

test('OpenAI itself gets max_completion_tokens; compatible servers keep max_tokens', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ choices: [], usage: {} }), { status: 200 });
  });
  const params = { model: 'm', max_tokens: 50, messages: HI };
  await createOpenAiClient({ apiKey: 'test' }).messages.create(params);
  await createOpenAiClient({ apiKey: 'test', baseUrl: 'http://gateway.test/v1' }).messages.create(params);
  await createOllamaClient().messages.create(params);

  assert.deepEqual(bodies.map((b) => [b.max_completion_tokens, b.max_tokens]), [
    [50, undefined],
    [undefined, 50],
    [undefined, 50],
  ]);
});

/* --------------------------------- Gemini -------------------------------- */

test('Gemini: system blocks, sampling, stop, tool choice and images are translated', () => {
  const body = toGeminiRequest({
    model: 'gemini-2.5-flash',
    system: CACHED_SYSTEM,
    max_tokens: 10,
    temperature: 0,
    top_p: 0.9,
    top_k: 5,
    stop_sequences: ['END'],
    tool_choice: { type: 'tool', name: 'search' },
    messages: [{ role: 'user', content: [IMAGE] }],
  });
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'Rule one.\nRule two.' }] });
  assert.deepEqual(body.generationConfig, {
    maxOutputTokens: 10,
    temperature: 0,
    topP: 0.9,
    topK: 5,
    stopSequences: ['END'],
  });
  assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['search'] } });
  assert.deepEqual(body.contents[0]!.parts, [{ inlineData: { mimeType: 'image/png', data: 'aGk=' } }]);
});

test('Gemini: a tool round trip keeps the function name, call id and thought signature', () => {
  const reply = fromGeminiResponse(
    {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'fc_1', name: 'search', args: { q: 'x' } }, thoughtSignature: 'SIG' }],
          },
          finishReason: 'STOP',
        },
      ],
    },
    'gemini-3.8-flash',
  );
  const [call] = reply.content as Array<{ id: string }>;

  // Exactly what an Anthropic-style agent loop sends next: no `name` on the result.
  const body = toGeminiRequest({
    model: 'gemini-3.8-flash',
    messages: [
      ...HI,
      { role: 'assistant', content: reply.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call!.id, content: 'boom', is_error: true }] },
    ],
  });
  assert.deepEqual(body.contents[1]!.parts, [
    { functionCall: { id: 'fc_1', name: 'search', args: { q: 'x' } }, thoughtSignature: 'SIG' },
  ]);
  assert.deepEqual(body.contents[2]!.parts, [
    { functionResponse: { id: 'fc_1', name: 'search', response: { error: 'boom' } } },
  ]);
});

/* ------------------------- Anthropic raw streaming ----------------------- */

// Event shapes from the Messages streaming reference: input usage arrives in
// message_start, cumulative output usage in message_delta.
const EVENTS = [
  {
    type: 'message_start',
    message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 25, cache_read_input_tokens: 1000, output_tokens: 1 } },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } },
  { type: 'message_stop' },
];

/** Same outline as the SDK's Stream: `iterator` is a field, `asyncIterator` delegates to it. */
class SdkStream {
  iterator: () => AsyncIterator<unknown>;
  constructor(iterator: () => AsyncIterator<unknown>) {
    this.iterator = iterator;
  }
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.iterator();
  }
}

function streamingClient(failWith?: Error) {
  const messages = {
    async create() {
      return new SdkStream(async function* () {
        yield* EVENTS.slice(0, failWith ? 3 : undefined);
        if (failWith) throw failWith;
      });
    },
  };
  return { messages, beta: { messages } } as unknown as AnthropicLike;
}

async function recordStream(client: AnthropicLike, consume: (stream: SdkStream) => Promise<void>, beta = false) {
  const profiler = createProfiler({ dbPath: ':memory:' });
  const run = profiler.startRun('r');
  const wrapped = wrapAnthropic(client, run) as AnthropicLike & { beta: AnthropicLike };
  const target = beta ? wrapped.beta : wrapped;
  const stream = await target.messages.create({ model: 'claude-sonnet-4-6', stream: true, messages: HI });
  assert.ok(stream instanceof SdkStream, 'the caller still gets the SDK object');
  await consume(stream as unknown as SdkStream);
  const call = profiler.getTree(run.id).find((n) => n.type === 'llm_call')!;
  profiler.close();
  return call;
}

for (const beta of [false, true]) {
  test(`create({ stream: true }) records usage from the events${beta ? ' on client.beta too' : ''}`, async () => {
    const seen: unknown[] = [];
    const call = await recordStream(
      streamingClient(),
      async (stream) => {
        for await (const event of stream) seen.push(event);
      },
      beta,
    );
    assert.deepEqual(seen, EVENTS);
    assert.equal(call.status, 'ok');
    assert.deepEqual([call.tokens.input, call.tokens.cacheRead, call.tokens.output], [25, 1000, 15]);
    assert.equal(call.metadata.stop_reason, 'end_turn');
    assert.equal(call.metadata.streamed, true);
    assert.equal(call.metadata.stream_incomplete, undefined);
  });
}

test('precise counting also runs for raw streams', async () => {
  const client = streamingClient();
  client.messages.countTokens = async () => ({ input_tokens: 9 });
  const profiler = createProfiler({ dbPath: ':memory:' });
  const run = profiler.startRun('r');
  const stream = await wrapAnthropic(client, run, { precise: true }).messages.create({
    model: 'claude-sonnet-4-6',
    stream: true,
    messages: HI,
  });
  for await (const _event of stream as unknown as SdkStream);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const call = profiler.getTree(run.id).find((n) => n.type === 'llm_call')!;
  assert.equal(call.inputComposition?.source, 'count_tokens');
  profiler.close();
});

test('a raw stream abandoned early keeps the input it was billed for and says it is incomplete', async () => {
  const call = await recordStream(streamingClient(), async (stream) => {
    for await (const _event of stream) break;
  });
  assert.equal(call.tokens.input, 25);
  assert.equal(call.metadata.stream_incomplete, true);
});

test('a raw stream that fails midway is an error, and the caller sees the original one', async () => {
  const original = new Error('overloaded');
  const call = await recordStream(streamingClient(original), async (stream) => {
    const thrown = await (async () => {
      for await (const _event of stream);
    })().catch((err: unknown) => err);
    assert.equal(thrown, original);
  });
  assert.equal(call.status, 'error');
  assert.equal(call.tokens.input, 25, 'tokens reported before the failure were still billed');
});

test('an AI SDK stream cancelled before its usage arrives is marked incomplete', async () => {
  const profiler = createProfiler({ dbPath: ':memory:' });
  const run = profiler.startRun('r');
  const { stream } = await fyrenMiddleware(run).wrapStream({
    params: { prompt: [] },
    model: { modelId: 'claude-sonnet-4-6', provider: 'anthropic' },
    doStream: async () => ({
      stream: new ReadableStream({ pull: (c) => c.enqueue({ type: 'text-delta', delta: 'x' }) }),
    }),
  });
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setImmediate(resolve));

  const call = profiler.getTree(run.id).find((n) => n.type === 'llm_call')!;
  assert.equal(call.status, 'ok');
  assert.equal(call.metadata.stream_incomplete, true);
  profiler.close();
});
