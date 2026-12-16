import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStores } from './createStores';
import { createFakeRealtime } from './FakeRealtimeStore';
import {
  chatCanStartVoiceCall,
  createVoiceCallStore,
  deriveVoiceUrl,
} from './voiceCallStore';
import {
  createMockServer,
  MockWebSocket,
  setActiveMockServer,
} from '../ws/MockWebSocket';
import {
  AjentifyError,
  type AjentifyProxyRequest,
  type FilteredContextMessage,
} from '../types';

/** The conversation as the server has it (what `get_context` returns). */
const SERVER_MESSAGES: FilteredContextMessage[] = [
  { sender: 'human', message: 'hi' },
  { sender: 'ai', message: 'hello!' },
  { sender: 'human', message: 'what is the weather' },
  { type: 'tool_call', tool_call_id: 'tc_1', tool_name: 'get_weather', tool_input: { city: 'Melbourne' } },
  { type: 'tool_response', tool_call_id: 'tc_1', tool_name: 'get_weather', tool_output: 'sunny' },
  { sender: 'ai', message: 'It is sunny.' },
];

type ProxyOverrides = Partial<
  Record<AjentifyProxyRequest['type'], (req: AjentifyProxyRequest) => unknown>
>;

function makeProxy(overrides: ProxyOverrides = {}) {
  const defaults: Record<AjentifyProxyRequest['type'], (req: AjentifyProxyRequest) => unknown> = {
    create_context: () => ({ context_id: 'ctx_new', agent_id: 'a1', client_id: 'cln_1' }),
    generate_access_token: () => ({ token: 'tok_voice' }),
    get_context: () => ({
      context_id: 'ctx_new',
      agent_id: 'a1',
      client_id: 'cln_1',
      messages: SERVER_MESSAGES,
      context_percentage: 12,
      total_cost: 0.5,
    }),
    get_context_history: () => ({ contexts: [] }),
    delete_context: () => ({ success: true }),
  };
  const merged = { ...defaults, ...overrides };
  return vi.fn((req: AjentifyProxyRequest) => merged[req.type](req));
}

function setup(
  opts: {
    proxy?: ReturnType<typeof makeProxy>;
    enabled?: boolean;
    supported?: boolean;
    reconnect?: { maxAttempts?: number; baseDelayMs?: number };
    websocketUrl?: string;
    voiceUrl?: string;
  } = {}
) {
  const proxy = opts.proxy ?? makeProxy();
  const server = createMockServer();
  // Reply to connect_to_context; everything else on /ws is fire-and-forget.
  const record = server.onSend;
  server.onSend = (raw: string) => {
    record(raw);
    const msg = JSON.parse(raw) as { method: string; id?: string };
    if (msg.method === 'connect_to_context' && msg.id) {
      server.push({
        id: msg.id,
        result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' } },
      });
    }
  };
  const realtime = createFakeRealtime();
  const errors: AjentifyError[] = [];
  const stores = createStores({
    onAjentifyProxyRequest: proxy,
    storage: null,
    websocketUrl: opts.websocketUrl,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    reconnect: opts.reconnect ?? { maxAttempts: 0 },
    onError: (err) => errors.push(err),
    voice: {
      enabled: opts.enabled ?? true,
      url: opts.voiceUrl,
      createRealtimeStore: realtime.factory,
      isSupported: () => opts.supported ?? true,
    },
  });
  const frames = (method?: string) =>
    server.sent
      .map((raw) => JSON.parse(raw) as { method: string; id?: string; params: Record<string, unknown> })
      .filter((f) => !method || f.method === method);
  const proxyCalls = (type: AjentifyProxyRequest['type']) =>
    proxy.mock.calls.filter(([req]) => req.type === type).length;
  return {
    stores,
    chat: stores.currentContext,
    voice: stores.voiceCall,
    server,
    realtime,
    proxy,
    errors,
    frames,
    proxyCalls,
  };
}

type Ctx = ReturnType<typeof setup>;

/** A text conversation with one finished turn: [human 'hi', ai 'hello!']. */
async function connectedConversation(ctx: Ctx) {
  await ctx.chat.getState().startNewContext();
  await ctx.chat.getState().sendMessage('hi');
  ctx.server.push({ method: 'on_message_start', params: { response_id: 'r1' } });
  ctx.server.push({ method: 'on_token', params: { response_id: 'r1', token: 'hello!' } });
  ctx.server.push({ method: 'on_stop_token', params: { response_id: 'r1' } });
  ctx.server.push({ method: 'on_turn_complete', params: {} });
  expect(ctx.chat.getState().status).toBe('connected');
  expect(texts(ctx)).toEqual(['human: hi', 'ai: hello!']);
}

/** A running call on a connected text conversation. */
async function activeCall(ctx: Ctx) {
  await connectedConversation(ctx);
  await ctx.voice.getState().start();
  expect(ctx.voice.getState().status).toBe('active');
  return ctx.realtime.last();
}

function texts(ctx: Ctx): string[] {
  return ctx.chat.getState().messages.map((m) =>
    m.kind === 'text'
      ? `${m.sender}: ${m.content}`
      : m.kind === 'tool_call'
        ? `tool: ${m.toolName}${m.toolOutput !== undefined ? ` -> ${m.toolOutput}` : ''}`
        : `tool_response: ${m.toolOutput}`
  );
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  setActiveMockServer(null);
});

describe('voiceCall store: start()', () => {
  it('from a connected text conversation: /ws closes and stays closed, status in_call, messages kept', async () => {
    // Auto-reconnect is ON here (fast backoff) to prove the call keeps it off.
    const ctx = setup({ reconnect: { maxAttempts: 5, baseDelayMs: 1 } });
    await connectedConversation(ctx);
    const textSocket = ctx.server.client!;
    expect(textSocket.readyState).toBe(MockWebSocket.OPEN);
    const messagesBefore = ctx.chat.getState().messages;

    await ctx.voice.getState().start();

    expect(ctx.voice.getState()).toMatchObject({ status: 'active', isMuted: false, error: null });
    // The realtime client got the chat's context and the minted client token.
    expect(ctx.proxyCalls('generate_access_token')).toBe(2); // one for /ws, one for the call
    expect(ctx.realtime.instances).toHaveLength(1);
    expect(ctx.realtime.last().initializeCalls).toEqual([
      { contextId: 'ctx_new', accessToken: 'tok_voice' },
    ]);
    // /ws is closed; the conversation is untouched.
    expect(textSocket.readyState).toBe(MockWebSocket.CLOSED);
    expect(ctx.chat.getState().status).toBe('in_call');
    expect(ctx.chat.getState().contextId).toBe('ctx_new');
    expect(ctx.chat.getState().messages).toBe(messagesBefore);
    expect(ctx.chat.getState().error).toBeNull();

    // ...and it stays closed: no reconnect, and the late close event of the
    // old socket does not overwrite 'in_call'.
    await tick(40);
    expect(ctx.server.client).toBe(textSocket);
    expect(ctx.frames('connect_to_context')).toHaveLength(1);
    expect(ctx.chat.getState().status).toBe('in_call');
    expect(ctx.errors).toEqual([]);
  });

  it('from a draft: the context is created without a message being sent and without opening /ws', async () => {
    const ctx = setup();
    await ctx.chat.getState().startNewContext({ user_defined: { source: 'web' } });
    expect(ctx.chat.getState().isDraft).toBe(true);

    await ctx.voice.getState().start();

    // Same request the first sendMessage() would have used.
    expect(ctx.proxy.mock.calls.filter(([r]) => r.type === 'create_context')).toEqual([
      [{ type: 'create_context', request: { user_defined: { source: 'web' } } }],
    ]);
    expect(ctx.server.client).toBeNull(); // no /ws socket was ever opened
    expect(ctx.frames()).toEqual([]); // so no add_message either
    expect(ctx.chat.getState()).toMatchObject({
      contextId: 'ctx_new',
      isDraft: false,
      draftRequest: null,
      creating: false,
      status: 'in_call',
      messages: [],
    });
    expect(ctx.stores.contexts.getState().contextId).toBe('ctx_new');
    expect(ctx.realtime.last().initializeCalls).toEqual([
      { contextId: 'ctx_new', accessToken: 'tok_voice' },
    ]);
    expect(ctx.voice.getState().status).toBe('active');
  });

  it('from a draft, when create_context fails: error reported, still a draft, text chat still works', async () => {
    let fail = true;
    const proxy = makeProxy({
      create_context: () => {
        if (fail) throw new Error('Proxy create_context failed: 500');
        return { context_id: 'ctx_new', agent_id: 'a1' };
      },
    });
    const ctx = setup({ proxy });
    await ctx.chat.getState().startNewContext();

    await ctx.voice.getState().start();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.voice.getState().error).toBe(
      'The voice call could not be started: Proxy create_context failed: 500'
    );
    expect(ctx.errors).toHaveLength(1);
    expect(ctx.errors[0]).toBeInstanceOf(AjentifyError);
    expect(ctx.errors[0]!.code).toBe('callback');
    expect(ctx.chat.getState()).toMatchObject({
      contextId: null,
      isDraft: true,
      creating: false,
      status: 'draft',
    });
    expect(ctx.realtime.instances).toHaveLength(0);

    // The draft is intact: a first message materializes it as usual.
    fail = false;
    await ctx.chat.getState().sendMessage('hi');
    expect(ctx.chat.getState().contextId).toBe('ctx_new');
    expect(ctx.frames('add_message')).toHaveLength(1);
  });

  it('microphone refused: back to text mode with /ws reconnected and a readable error', async () => {
    const ctx = setup();
    await connectedConversation(ctx);
    const textSocket = ctx.server.client!;
    const messagesBefore = ctx.chat.getState().messages;
    const denied = new DOMException('Permission denied', 'NotAllowedError');
    ctx.realtime.nextInitialize = { reject: denied };

    await ctx.voice.getState().start();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.voice.getState().error).toMatch(/^Microphone access was denied\./);
    expect(ctx.errors).toHaveLength(1);
    expect(ctx.errors[0]).toBeInstanceOf(AjentifyError);
    expect(ctx.errors[0]!.message).toMatch(/^Microphone access was denied\./);
    expect(ctx.errors[0]!.cause).toBe(denied);
    expect(ctx.realtime.last().store.getState().isConnected).toBe(false);

    // Text mode again: a fresh /ws socket on the same context, list untouched
    // (nothing reached the conversation, so there is no reload).
    expect(textSocket.readyState).toBe(MockWebSocket.CLOSED);
    expect(ctx.server.client).not.toBe(textSocket);
    expect(ctx.server.client!.readyState).toBe(MockWebSocket.OPEN);
    expect(ctx.frames('connect_to_context').map((f) => f.params.context_id)).toEqual([
      'ctx_new',
      'ctx_new',
    ]);
    expect(ctx.proxyCalls('get_context')).toBe(0);
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new', error: null });
    expect(ctx.chat.getState().messages).toBe(messagesBefore);

    // And the chat really is usable: the next message goes out on /ws.
    await ctx.chat.getState().sendMessage('still here');
    expect(ctx.frames('add_message').map((f) => f.params.message)).toEqual(['hi', 'still here']);
  });

  it('microphone refused on a draft: the new context is connected over /ws', async () => {
    const ctx = setup();
    await ctx.chat.getState().startNewContext();
    ctx.realtime.nextInitialize = { reject: new DOMException('denied', 'NotAllowedError') };

    await ctx.voice.getState().start();

    expect(ctx.voice.getState()).toMatchObject({ status: 'idle' });
    expect(ctx.voice.getState().error).toMatch(/Microphone/);
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new', isDraft: false });
    expect(ctx.frames('connect_to_context')).toHaveLength(1);
  });

  it('server refusal and unreachable server read as sentences', async () => {
    const ctx = setup();
    await connectedConversation(ctx);

    ctx.realtime.nextInitialize = {
      reject: new Error(
        'Error in response to connect_to_realtime_context: The agent\'s voice model is no longer available.'
      ),
    };
    await ctx.voice.getState().start();
    expect(ctx.voice.getState().error).toBe(
      "The voice call could not be started: The agent's voice model is no longer available."
    );
    expect(ctx.chat.getState().status).toBe('connected');

    ctx.realtime.nextInitialize = { reject: new Error('WebSocket connection failed') };
    await ctx.voice.getState().start();
    expect(ctx.voice.getState().error).toMatch(/^Could not reach the voice server\./);
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.voice.getState().status).toBe('idle');
  });

  it('token mint fails on a connected conversation: /ws is never closed', async () => {
    let mintFails = false;
    const proxy = makeProxy({
      generate_access_token: () => {
        if (mintFails) throw new Error('Proxy generate_access_token failed: 401');
        return { token: 'tok_voice' };
      },
    });
    const ctx = setup({ proxy });
    await connectedConversation(ctx);
    const textSocket = ctx.server.client!;
    mintFails = true;

    await ctx.voice.getState().start();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.voice.getState().error).toBe(
      'The voice call could not be started: Proxy generate_access_token failed: 401'
    );
    expect(ctx.server.client).toBe(textSocket);
    expect(textSocket.readyState).toBe(MockWebSocket.OPEN);
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.realtime.instances).toHaveLength(0);
  });

  it('only starts from idle, on a ready chat, with voice enabled and a capable browser', async () => {
    // Not while a text turn is running.
    const busy = setup();
    await busy.chat.getState().startNewContext();
    await busy.chat.getState().sendMessage('hi');
    expect(busy.chat.getState().status).toBe('streaming');
    await busy.voice.getState().start();
    expect(busy.voice.getState().status).toBe('idle');
    expect(busy.realtime.instances).toHaveLength(0);
    // Not while waiting on client-side tool responses.
    busy.chat.setState({ status: 'awaiting_tool_responses' });
    await busy.voice.getState().start();
    expect(busy.realtime.instances).toHaveLength(0);
    busy.chat.getState().disconnect();

    // Not twice.
    const twice = setup();
    await activeCall(twice);
    await twice.voice.getState().start();
    expect(twice.realtime.instances).toHaveLength(1);
    expect(twice.realtime.last().initializeCalls).toHaveLength(1);

    // Not when voice is not enabled: nothing happens at all.
    const off = setup({ enabled: false });
    await connectedConversation(off);
    await off.voice.getState().start();
    expect(off.voice.getState()).toMatchObject({ enabled: false, status: 'idle', error: null });
    expect(off.chat.getState().status).toBe('connected');
    expect(off.realtime.instances).toHaveLength(0);
    off.chat.getState().disconnect();

    // Not in a browser without WebRTC / a microphone API.
    const old = setup({ supported: false });
    await connectedConversation(old);
    await old.voice.getState().start();
    expect(old.voice.getState().status).toBe('idle');
    expect(old.voice.getState().error).toBe('Voice calls are not supported in this browser.');
    expect(old.chat.getState().status).toBe('connected');
    expect(old.realtime.instances).toHaveLength(0);
  });
});

describe('voiceCall store: during a call', () => {
  it('transcripts and tool rows land in the chat message list', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);

    // The agent's reply can arrive BEFORE the user's transcript for the same
    // turn: shown in arrival order, the reload at hang-up fixes it.
    await call.emit('on_agent_transcript', { transcript: ' Sure, let me check. ' });
    await call.emit('on_user_transcript', { transcript: 'what is the weather' });
    await call.emit('on_user_transcript', { transcript: '   ' }); // empty: ignored
    await call.emit('on_tool_call', {
      tool_call_id: 'tc_1',
      tool_name: 'get_weather',
      tool_input: { city: 'Melbourne' },
    });
    // Same id again (e.g. a retransmit): de-duplicated like on /ws.
    await call.emit('on_tool_call', {
      tool_call_id: 'tc_1',
      tool_name: 'get_weather',
      tool_input: { city: 'Melbourne' },
    });
    expect(texts(ctx).slice(2)).toEqual([
      'ai: Sure, let me check.',
      'human: what is the weather',
      'tool: get_weather',
    ]);
    await call.emit('on_tool_response', {
      tool_call_id: 'tc_1',
      tool_name: 'get_weather',
      tool_output: 'sunny',
    });
    await call.emit('on_agent_transcript', { transcript: 'It is sunny.' });

    const messages = ctx.chat.getState().messages.slice(2);
    expect(messages).toMatchObject([
      { kind: 'text', sender: 'ai', content: 'Sure, let me check.' },
      { kind: 'text', sender: 'human', content: 'what is the weather' },
      {
        kind: 'tool_call',
        toolCallId: 'tc_1',
        toolName: 'get_weather',
        toolInput: { city: 'Melbourne' },
        toolOutput: 'sunny',
        clientSide: false,
      },
      { kind: 'text', sender: 'ai', content: 'It is sunny.' },
    ]);
    for (const m of messages) {
      expect(typeof m.localId).toBe('string');
      expect(typeof m.createdAt).toBe('number');
    }
    // Nothing "waiting", nothing streaming: the status never left in_call.
    expect(ctx.chat.getState()).toMatchObject({ status: 'in_call', pendingResponse: null });
  });

  it('a client-side tool call is dispatched and answered over the voice socket', async () => {
    const ctx = setup();
    const toolCalls: unknown[] = [];
    ctx.stores.clientSideTools.getState().setClientSideToolHandler((name, input, { toolCallId }) => {
      toolCalls.push({ name, input, toolCallId });
      return { ok: true, path: input.path };
    });
    ctx.stores.clientSideTools.getState().setPageDataGetter(() => ({
      data: { page: 'orders' },
      actions: {},
    }));
    const call = await activeCall(ctx);
    const wsFramesBefore = ctx.frames().length;

    await call.emit('on_client_side_tool_calls', {
      tool_calls: [
        { tool_call_id: 'cs_1', tool_name: 'navigate', tool_input: { path: '/orders' } },
        { tool_call_id: 'cs_2', tool_name: 'get_page_state', tool_input: {} },
      ],
    });

    expect(toolCalls).toEqual([
      { name: 'navigate', input: { path: '/orders' }, toolCallId: 'cs_1' },
    ]);
    // Answered on the voice socket, with the same payload shape /ws uses...
    expect(call.sent).toEqual([
      {
        method: 'client_side_tool_responses',
        params: {
          tool_responses: [
            { tool_call_id: 'cs_1', response: '{"ok":true,"path":"/orders"}' },
            { tool_call_id: 'cs_2', response: '{"state":{"page":"orders"}}' },
          ],
        },
      },
    ]);
    // ...and not on /ws (it is closed).
    expect(ctx.frames()).toHaveLength(wsFramesBefore);
    expect(ctx.chat.getState().messages.slice(2)).toMatchObject([
      {
        kind: 'tool_call',
        toolCallId: 'cs_1',
        toolName: 'navigate',
        clientSide: true,
        toolOutput: '{"ok":true,"path":"/orders"}',
      },
      {
        kind: 'tool_call',
        toolCallId: 'cs_2',
        toolName: 'get_page_state',
        clientSide: true,
        toolOutput: '{"state":{"page":"orders"}}',
      },
    ]);
    // Unlike on /ws there is no 'awaiting_tool_responses' status in a call.
    expect(ctx.chat.getState().status).toBe('in_call');
    expect(ctx.errors).toEqual([]);
  });

  it('a client-side tool that finishes after hang-up is not answered and reports nothing', async () => {
    const ctx = setup();
    let finishTool: (value: string) => void = () => {};
    ctx.stores.clientSideTools.getState().setClientSideToolHandler(
      () => new Promise<string>((resolve) => { finishTool = resolve; })
    );
    const call = await activeCall(ctx);

    const round = call.emit('on_client_side_tool_calls', {
      tool_calls: [{ tool_call_id: 'cs_1', tool_name: 'slow', tool_input: {} }],
    });
    await tick();
    await ctx.voice.getState().end();
    finishTool('late');
    await round;

    expect(call.sent).toEqual([]);
    expect(ctx.errors).toEqual([]);
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', error: null });
  });

  it('a typed message goes out as add_message on the voice socket and appears once', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);
    const wsFramesBefore = ctx.frames().length;

    await ctx.chat.getState().sendMessage('  my order number is 42  ');

    expect(call.sent).toEqual([
      { method: 'add_message', params: { message: 'my order number is 42' } },
    ]);
    expect(ctx.frames()).toHaveLength(wsFramesBefore);
    expect(texts(ctx)).toEqual(['human: hi', 'ai: hello!', 'human: my order number is 42']);
    // No typing indicator state: the agent answers aloud.
    expect(ctx.chat.getState()).toMatchObject({ status: 'in_call', pendingResponse: null });

    // The spoken answer arrives as a transcript; the typed text is still there once.
    await call.emit('on_agent_transcript', { transcript: 'Got it, 42.' });
    expect(texts(ctx)).toEqual([
      'human: hi',
      'ai: hello!',
      'human: my order number is 42',
      'ai: Got it, 42.',
    ]);

    // There is no text turn to cancel during a call.
    await expect(ctx.chat.getState().cancel()).resolves.toEqual({ success: false, cancelled: false });
    expect(ctx.chat.getState().status).toBe('in_call');
  });

  it('a typed message while the call is still connecting is rejected and not shown', async () => {
    const ctx = setup();
    await connectedConversation(ctx);
    ctx.realtime.nextInitialize = 'manual';
    const starting = ctx.voice.getState().start();
    await tick();
    expect(ctx.voice.getState().status).toBe('connecting');
    expect(ctx.chat.getState().status).toBe('in_call');

    await expect(ctx.chat.getState().sendMessage('too early')).rejects.toThrow(
      /not connected yet/
    );
    expect(texts(ctx)).toEqual(['human: hi', 'ai: hello!']);
    expect(ctx.realtime.last().sent).toEqual([]);
    expect(ctx.chat.getState().status).toBe('in_call');

    // Dismissing that error must not knock the chat out of the call.
    ctx.chat.getState().clearError();
    expect(ctx.chat.getState()).toMatchObject({ status: 'in_call', error: null });

    ctx.realtime.last().resolveInitialize();
    await starting;
    expect(ctx.voice.getState().status).toBe('active');
    await ctx.chat.getState().sendMessage('now');
    expect(ctx.realtime.last().sent).toEqual([
      { method: 'add_message', params: { message: 'now' } },
    ]);
  });

  it('sub-agent progress feeds the existing subagentRuns map', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);

    await call.emit('on_subagent_event', {
      parent_tool_call_id: 'tc_parent',
      child_context_id: 'ctx_child',
      event: { type: 'tool_call', tool_call_id: 'c1', tool_name: 'search', tool_input: {} },
    });
    expect(ctx.chat.getState().subagentRuns.tc_parent).toMatchObject({
      childContextId: 'ctx_child',
      status: 'running',
      toolCalls: [{ toolCallId: 'c1', toolName: 'search', state: 'running' }],
    });

    await call.emit('on_subagent_complete', {
      parent_tool_call_id: 'tc_parent',
      child_context_id: 'ctx_child',
      status: 'complete',
    });
    expect(ctx.chat.getState().subagentRuns.tc_parent).toMatchObject({
      status: 'complete',
      toolCalls: [{ toolCallId: 'c1', state: 'complete' }],
    });
  });

  it('toggleMute mirrors the realtime client', async () => {
    const ctx = setup();
    ctx.voice.getState().toggleMute(); // no call: nothing
    expect(ctx.voice.getState().isMuted).toBe(false);

    const call = await activeCall(ctx);
    ctx.voice.getState().toggleMute();
    expect(call.store.getState().isMuted).toBe(true);
    expect(ctx.voice.getState().isMuted).toBe(true);
    ctx.voice.getState().toggleMute();
    expect(ctx.voice.getState().isMuted).toBe(false);

    ctx.voice.getState().toggleMute();
    await ctx.voice.getState().end();
    expect(ctx.voice.getState().isMuted).toBe(false);
  });
});

describe('voiceCall store: end()', () => {
  it('reconnects /ws to the same context and rehydrates from the server (server order wins)', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);
    const textSocketBefore = ctx.server.client!;
    // Live order: the agent's reply first, the user's transcript after, and
    // a typed message last (so the list on screen ends with a human message).
    await call.emit('on_agent_transcript', { transcript: 'It is sunny.' });
    await call.emit('on_user_transcript', { transcript: 'what is the weather' });
    await ctx.chat.getState().sendMessage('thanks');
    expect(texts(ctx).slice(2)).toEqual([
      'ai: It is sunny.',
      'human: what is the weather',
      'human: thanks',
    ]);

    const ending = ctx.voice.getState().end();
    expect(ctx.voice.getState().status).toBe('ending');
    expect(call.store.getState().isConnected).toBe(false);
    await ending;

    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', isMuted: false, error: null });
    expect(call.disconnectCalls).toBeGreaterThanOrEqual(1);
    // A new /ws socket, connected to the same context.
    expect(ctx.server.client).not.toBe(textSocketBefore);
    expect(ctx.server.client!.readyState).toBe(MockWebSocket.OPEN);
    expect(ctx.frames('connect_to_context').map((f) => f.params.context_id)).toEqual([
      'ctx_new',
      'ctx_new',
    ]);
    expect(ctx.proxy.mock.calls.filter(([r]) => r.type === 'get_context')).toEqual([
      [{ type: 'get_context', contextId: 'ctx_new' }],
    ]);
    // The list is the server's, in the server's order, tool pair merged.
    expect(texts(ctx)).toEqual([
      'human: hi',
      'ai: hello!',
      'human: what is the weather',
      'tool: get_weather -> sunny',
      'ai: It is sunny.',
    ]);
    // Exactly the state "opened from history" leaves behind.
    expect(ctx.chat.getState()).toMatchObject({
      contextId: 'ctx_new',
      status: 'connected',
      error: null,
      pendingResponse: null,
      isDraft: false,
      subagentRuns: {},
      usage: { contextPercentage: 12, totalCost: 0.5, lastInvocationCost: null },
    });
    expect(ctx.chat.getState().agent).toMatchObject({ agent_name: 'Bot' });
    expect(ctx.errors).toEqual([]);

    // Text chat carries on over /ws, with streaming as before.
    await ctx.chat.getState().sendMessage('and tomorrow?');
    expect(ctx.frames('add_message').map((f) => f.params.message)).toEqual(['hi', 'and tomorrow?']);
    expect(ctx.chat.getState().status).toBe('streaming');
    ctx.server.push({ method: 'on_turn_complete', params: {} });
    expect(ctx.chat.getState().status).toBe('connected');

    // Late events of the finished call are ignored.
    await call.emit('on_agent_transcript', { transcript: 'ghost' });
    expect(texts(ctx)).not.toContain('ai: ghost');

    // A second call can start, on a fresh realtime client.
    await ctx.voice.getState().start();
    expect(ctx.voice.getState().status).toBe('active');
    expect(ctx.realtime.instances).toHaveLength(2);
  });

  it('does not leave the typing indicator state on when the list ends with a human message', async () => {
    // The server's list ends with the user's last words (the agent had not
    // answered yet when the user hung up).
    const proxy = makeProxy({
      get_context: () => ({
        context_id: 'ctx_new',
        agent_id: 'a1',
        messages: [...SERVER_MESSAGES, { sender: 'human', message: 'bye' }],
      }),
    });
    const ctx = setup({ proxy });
    const call = await activeCall(ctx);
    await call.emit('on_user_transcript', { transcript: 'bye' });

    await ctx.voice.getState().end();

    expect(texts(ctx)[texts(ctx).length - 1]).toBe('human: bye');
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', pendingResponse: null });
  });

  it('when get_context fails: /ws is reconnected anyway, the live list stays, the error is reported', async () => {
    const proxy = makeProxy({
      get_context: () => {
        throw new Error('Proxy get_context failed: 500');
      },
    });
    const ctx = setup({ proxy });
    const call = await activeCall(ctx);
    await call.emit('on_agent_transcript', { transcript: 'Hello from the call.' });

    await ctx.voice.getState().end();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.voice.getState().error).toBe(
      'The call ended, but the conversation could not be reloaded from the server.'
    );
    expect(ctx.errors.map((e) => e.message)).toEqual([
      'The call ended, but the conversation could not be reloaded from the server.',
    ]);
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
    expect(ctx.frames('connect_to_context')).toHaveLength(2);
    expect(texts(ctx)).toEqual(['human: hi', 'ai: hello!', 'ai: Hello from the call.']);
  });

  it('when /ws cannot reconnect: the chat is in its normal error state, the call is over', async () => {
    const ctx = setup();
    await activeCall(ctx);
    // The server now refuses connect_to_context.
    ctx.server.onSend = (raw: string) => {
      const msg = JSON.parse(raw) as { method: string; id?: string };
      if (msg.method === 'connect_to_context' && msg.id) {
        ctx.server.push({ id: msg.id, result: { error: 'Context not found' } });
      }
    };

    await ctx.voice.getState().end();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.chat.getState()).toMatchObject({
      status: 'error',
      error: 'Context not found',
      contextId: 'ctx_new',
    });
    expect(ctx.errors.map((e) => e.message)).toContain('Context not found');
    // The messages are still on screen.
    expect(texts(ctx)).toEqual(['human: hi', 'ai: hello!']);
  });

  it('while the call is still connecting: cleans up whatever the realtime client opens afterwards', async () => {
    const ctx = setup();
    await connectedConversation(ctx);
    ctx.realtime.nextInitialize = 'manual';
    const starting = ctx.voice.getState().start();
    await tick();
    const call = ctx.realtime.last();
    expect(ctx.voice.getState().status).toBe('connecting');

    await ctx.voice.getState().end();

    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', error: null });
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.frames('connect_to_context')).toHaveLength(2);
    expect(ctx.proxyCalls('get_context')).toBe(0); // nothing was said: no reload

    // The core cannot abort initialize(): the microphone prompt may still be
    // answered after the hang-up. The stream must be stopped at once.
    const stop = vi.fn();
    call.store.setState({
      _localStream: { getTracks: () => [{ stop }] } as unknown as MediaStream,
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(call.store.getState()._localStream).toBeUndefined();

    // ...and when initialize() finally settles, nothing comes back to life.
    call.resolveInitialize();
    await starting;
    await tick();
    expect(call.store.getState().isConnected).toBe(false);
    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.errors).toEqual([]);
  });

  it('while a draft is still being created: the new context ends up connected over /ws', async () => {
    let created: (value: unknown) => void = () => {};
    const proxy = makeProxy({
      create_context: () => new Promise((resolve) => { created = resolve; }),
    });
    const ctx = setup({ proxy });
    await ctx.chat.getState().startNewContext();
    const starting = ctx.voice.getState().start();
    await tick();
    expect(ctx.voice.getState().status).toBe('connecting');
    expect(ctx.chat.getState().creating).toBe(true);

    const ending = ctx.voice.getState().end();
    expect(ctx.voice.getState().status).toBe('ending');
    created({ context_id: 'ctx_new', agent_id: 'a1' });
    await Promise.all([starting, ending]);

    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', error: null });
    expect(ctx.realtime.instances).toHaveLength(0);
    expect(ctx.chat.getState()).toMatchObject({
      contextId: 'ctx_new',
      status: 'connected',
      isDraft: false,
      creating: false,
    });
  });

  it('while the token is still being minted on a connected conversation: /ws is never touched', async () => {
    let minted: (value: unknown) => void = () => {};
    let hold = false;
    const proxy = makeProxy({
      generate_access_token: () =>
        hold ? new Promise((resolve) => { minted = resolve; }) : { token: 'tok_voice' },
    });
    const ctx = setup({ proxy });
    await connectedConversation(ctx);
    const textSocket = ctx.server.client!;
    hold = true;
    const starting = ctx.voice.getState().start();
    await tick();
    expect(ctx.voice.getState().status).toBe('connecting');
    expect(ctx.chat.getState().status).toBe('connected'); // /ws still up

    const ending = ctx.voice.getState().end();
    minted({ token: 'tok_voice' });
    await Promise.all([starting, ending]);

    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', error: null });
    expect(ctx.realtime.instances).toHaveLength(0);
    expect(ctx.server.client).toBe(textSocket);
    expect(textSocket.readyState).toBe(MockWebSocket.OPEN);
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.frames('connect_to_context')).toHaveLength(1);
    // Text chat works straight away.
    await ctx.chat.getState().sendMessage('text');
    expect(ctx.frames('add_message').map((f) => f.params.message)).toEqual(['hi', 'text']);
  });

  it('is a no-op when idle', async () => {
    const ctx = setup();
    await connectedConversation(ctx);
    await ctx.voice.getState().end();
    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.frames('connect_to_context')).toHaveLength(1);
  });
});

describe('voiceCall store: a call that drops by itself', () => {
  it('socket closed (the realtime client disconnects itself): ends cleanly with an error', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);
    await call.emit('on_agent_transcript', { transcript: 'Hello from the call.' });

    call.drop();

    expect(ctx.voice.getState()).toMatchObject({
      status: 'ending',
      error: 'The voice call was disconnected.',
    });
    await ctx.voice.getState().end(); // resolves with the teardown in flight

    expect(ctx.voice.getState()).toMatchObject({
      status: 'idle',
      isMuted: false,
      error: 'The voice call was disconnected.',
    });
    expect(ctx.errors).toHaveLength(1);
    expect(ctx.errors[0]).toBeInstanceOf(AjentifyError);
    expect(ctx.errors[0]!.message).toBe('The voice call was disconnected.');
    // Same clean-up as end(): /ws back on the same context, list reloaded.
    expect(ctx.chat.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
    expect(ctx.frames('connect_to_context')).toHaveLength(2);
    expect(ctx.proxyCalls('get_context')).toBe(1);
    expect(texts(ctx)).toHaveLength(5);

    // The next call starts clean.
    await ctx.voice.getState().start();
    expect(ctx.voice.getState()).toMatchObject({ status: 'active', error: null });
  });

  it('peer connection failed: ends cleanly with an error', async () => {
    const ctx = setup();
    const call = await activeCall(ctx);

    call.failPeerConnection();
    await ctx.voice.getState().end();

    expect(ctx.voice.getState()).toMatchObject({
      status: 'idle',
      error: 'The voice connection was lost.',
    });
    expect(call.store.getState().isConnected).toBe(false);
    expect(ctx.chat.getState().status).toBe('connected');
    expect(ctx.errors.map((e) => e.message)).toEqual(['The voice connection was lost.']);
  });
});

describe('voiceCall store: anything that changes the current context ends the call first', () => {
  const cases: Array<[string, (ctx: Ctx) => unknown, Record<string, unknown>]> = [
    [
      'new chat',
      (ctx) => ctx.chat.getState().startNewContext(),
      { status: 'draft', contextId: null, isDraft: true },
    ],
    [
      'connect() to another context',
      (ctx) => ctx.chat.getState().connect('ctx_other'),
      { status: 'connected', contextId: 'ctx_other' },
    ],
    ['disconnect()', (ctx) => ctx.chat.getState().disconnect(), { status: 'disconnected' }],
    ['clear()', (ctx) => ctx.chat.getState().clear(), { status: 'idle', contextId: null }],
  ];

  for (const [name, change, expected] of cases) {
    it(name, async () => {
      const ctx = setup();
      const call = await activeCall(ctx);
      let callWasUpWhenChatChanged: boolean | null = null;
      const unsubscribe = ctx.chat.subscribe(() => {
        // The first thing the chat changes: the call must be gone by then.
        callWasUpWhenChatChanged ??= call.store.getState().isConnected;
      });

      await change(ctx);
      unsubscribe();

      expect(callWasUpWhenChatChanged).toBe(false);
      expect(call.store.getState().isConnected).toBe(false);
      expect(ctx.voice.getState()).toMatchObject({ status: 'idle', isMuted: false, error: null });
      expect(ctx.chat.getState()).toMatchObject(expected);
      // Torn down only: no reload of the context being left, no error.
      expect(ctx.proxyCalls('get_context')).toBe(0);
      expect(ctx.errors).toEqual([]);
      // Events of the dead call no longer reach the (new) chat.
      const before = ctx.chat.getState().messages;
      await call.emit('on_agent_transcript', { transcript: 'ghost' });
      expect(ctx.chat.getState().messages).toBe(before);
      // Typed text goes to /ws again (or fails like any disconnected chat).
      if (ctx.chat.getState().status === 'connected') {
        await ctx.chat.getState().sendMessage('text again');
        expect(call.sent).toEqual([]);
      }
      ctx.chat.getState().disconnect();
    });
  }

  it('also while the call is still being set up', async () => {
    const ctx = setup();
    await connectedConversation(ctx);
    ctx.realtime.nextInitialize = 'manual';
    const starting = ctx.voice.getState().start();
    await tick();
    expect(ctx.voice.getState().status).toBe('connecting');

    ctx.chat.getState().clear();

    expect(ctx.voice.getState().status).toBe('idle');
    ctx.realtime.last().resolveInitialize();
    await starting;
    await tick();
    expect(ctx.realtime.last().store.getState().isConnected).toBe(false);
    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.chat.getState()).toMatchObject({ status: 'idle', contextId: null });
  });

  it('"new chat" ends a call even when nothing has been said yet (the idempotency guard does not apply)', async () => {
    const ctx = setup();
    await ctx.chat.getState().startNewContext();
    await ctx.voice.getState().start();
    const call = ctx.realtime.last();
    // An empty connected conversation: in text mode "new chat" is a no-op here.
    expect(ctx.chat.getState()).toMatchObject({ status: 'in_call', contextId: 'ctx_new', messages: [] });

    await ctx.chat.getState().startNewContext();

    expect(call.store.getState().isConnected).toBe(false);
    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', error: null });
    expect(ctx.chat.getState()).toMatchObject({ status: 'draft', contextId: null, isDraft: true });
    expect(ctx.errors).toEqual([]);

    // Without a call the guard is what it was: a fresh draft stays put.
    const draftRequest = ctx.chat.getState().draftRequest;
    await ctx.chat.getState().startNewContext({ user_defined: { ignored: true } });
    expect(ctx.chat.getState().draftRequest).toBe(draftRequest);
  });

  it('"new chat" while the call is still creating its context ends the call and leaves a clean draft', async () => {
    let created: (value: unknown) => void = () => {};
    const proxy = makeProxy({
      create_context: () => new Promise((resolve) => { created = resolve; }),
    });
    const ctx = setup({ proxy });
    await ctx.chat.getState().startNewContext();
    const starting = ctx.voice.getState().start();
    await tick();
    expect(ctx.voice.getState().status).toBe('connecting');
    expect(ctx.chat.getState()).toMatchObject({ isDraft: true, creating: true });

    await ctx.chat.getState().startNewContext();

    expect(ctx.voice.getState().status).toBe('idle');
    expect(ctx.chat.getState()).toMatchObject({ status: 'draft', isDraft: true, creating: false, contextId: null });

    // The request that was in flight lands: its context is not adopted,
    // neither by the chat nor as the contexts store's current one.
    created({ context_id: 'ctx_orphan', agent_id: 'a1' });
    await starting;
    await tick();
    expect(ctx.realtime.instances).toHaveLength(0);
    expect(ctx.voice.getState()).toMatchObject({ status: 'idle', error: null });
    expect(ctx.chat.getState()).toMatchObject({ status: 'draft', isDraft: true, creating: false, contextId: null });
    expect(ctx.stores.contexts.getState().contextId).toBeNull();
    expect(ctx.errors).toEqual([]);
  });

  it('startNewContext(req, { eager }) overrides agentSpeaksFirst for one call', async () => {
    const proxy = makeProxy();
    const server = createMockServer();
    const record = server.onSend;
    server.onSend = (raw: string) => {
      record(raw);
      const msg = JSON.parse(raw) as { method: string; id?: string };
      if (msg.method === 'connect_to_context' && msg.id) {
        server.push({ id: msg.id, result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' } } });
      }
    };
    const stores = createStores({
      onAjentifyProxyRequest: proxy,
      storage: null,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      reconnect: { maxAttempts: 0 },
      agentSpeaksFirst: true,
    });
    const chat = stores.currentContext;

    // eager: false → a draft, although the provider is "agent speaks first".
    await chat.getState().startNewContext({ user_defined: { a: 1 } }, { eager: false });
    expect(chat.getState()).toMatchObject({
      status: 'draft',
      isDraft: true,
      contextId: null,
      draftRequest: { user_defined: { a: 1 } },
    });
    expect(proxy).not.toHaveBeenCalled();
    expect(server.sent).toEqual([]);

    // No option → the provider's setting, as before.
    chat.getState().clear();
    await chat.getState().startNewContext();
    expect(chat.getState()).toMatchObject({ status: 'connected', isDraft: false, contextId: 'ctx_new' });
    chat.getState().disconnect();
  });
});

describe('voice URL', () => {
  it('is derived from the chat websocket URL by removing a trailing /ws', () => {
    expect(deriveVoiceUrl()).toBe('wss://connect.ajentify.com');
    expect(deriveVoiceUrl('wss://connect.staging.ajentify.com/ws')).toBe(
      'wss://connect.staging.ajentify.com'
    );
    expect(deriveVoiceUrl('wss://connect.staging.ajentify.com/ws/')).toBe(
      'wss://connect.staging.ajentify.com'
    );
    expect(deriveVoiceUrl('ws://localhost:8000/ws')).toBe('ws://localhost:8000');
    // Only a trailing path segment named exactly "ws" is removed.
    expect(deriveVoiceUrl('wss://example.com/aws')).toBe('wss://example.com/aws');
    expect(deriveVoiceUrl('wss://example.com/chat')).toBe('wss://example.com/chat');
  });

  it('reaches the realtime client: derived by default, voice.url when given', async () => {
    const derived = setup({ websocketUrl: 'wss://connect.staging.ajentify.com/ws' });
    await derived.chat.getState().startNewContext();
    await derived.voice.getState().start();
    expect(derived.realtime.last().options).toEqual({
      tokenStreamingServerUrl: 'wss://connect.staging.ajentify.com',
    });
    await derived.voice.getState().end();

    const explicit = setup({
      websocketUrl: 'wss://connect.staging.ajentify.com/ws',
      voiceUrl: 'wss://voice.example.com',
    });
    await explicit.chat.getState().startNewContext();
    await explicit.voice.getState().start();
    expect(explicit.realtime.last().options).toEqual({
      tokenStreamingServerUrl: 'wss://voice.example.com',
    });
    await explicit.voice.getState().end();

    const fallback = setup();
    await fallback.chat.getState().startNewContext();
    await fallback.voice.getState().start();
    expect(fallback.realtime.last().options).toEqual({
      tokenStreamingServerUrl: 'wss://connect.ajentify.com',
    });
    await fallback.voice.getState().end();
  });
});

describe('chatCanStartVoiceCall', () => {
  const base = { contextId: null, isDraft: false, creating: false } as const;
  it('allows a draft and an idle context, nothing else', () => {
    expect(chatCanStartVoiceCall({ ...base, status: 'draft', isDraft: true })).toBe(true);
    // A draft has no socket, so its status does not matter: `disconnect()`
    // (the provider's clean-up, run once after mount by React StrictMode)
    // leaves a draft 'disconnected'.
    expect(chatCanStartVoiceCall({ ...base, status: 'disconnected', isDraft: true })).toBe(true);
    expect(chatCanStartVoiceCall({ ...base, status: 'connected', contextId: 'c' })).toBe(true);
    // /ws down but the conversation exists: a call does not need /ws.
    expect(chatCanStartVoiceCall({ ...base, status: 'disconnected', contextId: 'c' })).toBe(true);
    expect(chatCanStartVoiceCall({ ...base, status: 'error', contextId: 'c' })).toBe(true);

    expect(chatCanStartVoiceCall({ ...base, status: 'idle' })).toBe(false);
    expect(chatCanStartVoiceCall({ ...base, status: 'error' })).toBe(false);
    expect(chatCanStartVoiceCall({ ...base, status: 'draft', isDraft: true, creating: true })).toBe(false);
    for (const status of ['connecting', 'streaming', 'awaiting_tool_responses', 'in_call'] as const) {
      expect(chatCanStartVoiceCall({ ...base, status, contextId: 'c' })).toBe(false);
    }
  });
});

describe('createVoiceCallStore', () => {
  it('is off by default and never builds a realtime client', async () => {
    const realtime = createFakeRealtime();
    const { chat, stores } = setup();
    const voice = createVoiceCallStore({
      currentContextStore: chat,
      contextsStore: stores.contexts,
      createRealtimeStore: realtime.factory,
      isSupported: () => true,
    });
    await chat.getState().startNewContext();

    expect(voice.getState().enabled).toBe(false);
    await voice.getState().start();
    await voice.getState().end();
    voice.getState().toggleMute();

    expect(voice.getState()).toMatchObject({ status: 'idle', isMuted: false, error: null });
    expect(realtime.instances).toHaveLength(0);
    expect(chat.getState().status).toBe('draft');
  });
});
