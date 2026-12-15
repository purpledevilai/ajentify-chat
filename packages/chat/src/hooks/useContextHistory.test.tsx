import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import * as React from 'react';
import { AjentifyContext } from '../provider/context';
import { createStores } from '../stores/createStores';
import { createMockServer, MockWebSocket, setActiveMockServer } from '../ws/MockWebSocket';
import type { FilteredContext } from '../types';
import { useChat } from './useChat';
import { useContextHistory } from './useContextHistory';

function setup(getContext: (contextId: string) => FilteredContext | Promise<FilteredContext>) {
  const server = createMockServer();
  const orig = server.onSend;
  server.onSend = (raw: string) => {
    orig(raw);
    const msg = JSON.parse(raw) as { method: string; id?: string };
    if (msg.method === 'connect_to_context' && msg.id) {
      server.push({ id: msg.id, result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' } } });
    }
  };
  const stores = createStores({
    onAjentifyProxyRequest: (req) => {
      if (req.type === 'create_context') return { context_id: 'ctx_new', agent_id: 'a1', client_api_key: 'k' };
      if (req.type === 'generate_access_token') return { token: 't' };
      if (req.type === 'get_context') return getContext(req.contextId);
      return {};
    },
    storage: null,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    reconnect: { maxAttempts: 0 },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <AjentifyContext.Provider value={{ stores, config: { onAjentifyProxyRequest: () => ({}) } }}>
      {children}
    </AjentifyContext.Provider>
  );
  const hook = renderHook(() => ({ history: useContextHistory(), chat: useChat() }), { wrapper });
  return { stores, server, hook };
}

/** Send on the current draft and receive a usage frame for that turn. */
async function chatWithUsage({ stores, server }: ReturnType<typeof setup>) {
  await act(async () => {
    await stores.currentContext.getState().startNewContext();
    await stores.currentContext.getState().sendMessage('hi');
    server.push({
      method: 'on_context_usage',
      params: { context_percentage: 42, total_cost: 0.13, invocation_cost: 0.01 },
    });
    server.push({ method: 'on_turn_complete', params: {} });
  });
  expect(stores.currentContext.getState().usage).not.toBeNull();
}

afterEach(() => {
  cleanup();
  setActiveMockServer(null);
});

describe('useChat().usage', () => {
  it('is null until known, then mirrors the store', async () => {
    const ctx = setup(() => ({ context_id: 'ctx_old', agent_id: 'a1', messages: [] }));
    expect(ctx.hook.result.current.chat.usage).toBeNull();

    await chatWithUsage(ctx);

    expect(ctx.hook.result.current.chat.usage).toEqual({
      contextPercentage: 42,
      totalCost: 0.13,
      lastInvocationCost: 0.01,
    });
    ctx.stores.currentContext.getState().disconnect();
  });
});

describe('useContextHistory().switchTo and usage', () => {
  it('seeds usage from the get_context result', async () => {
    const ctx = setup(() => ({
      context_id: 'ctx_old',
      agent_id: 'a1',
      messages: [{ sender: 'human', message: 'earlier' }],
      context_percentage: 63.2,
      total_cost: 1.25,
    }));
    await chatWithUsage(ctx);

    await act(async () => {
      await ctx.hook.result.current.history.switchTo('ctx_old');
    });

    const state = ctx.stores.currentContext.getState();
    expect(state.contextId).toBe('ctx_old');
    expect(state.messages).toHaveLength(1);
    expect(state.usage).toEqual({
      contextPercentage: 63.2,
      totalCost: 1.25,
      lastInvocationCost: null,
    });
    expect(ctx.hook.result.current.chat.usage).toEqual(state.usage);
    state.disconnect();
  });

  it('resets usage as soon as the switch starts, before get_context resolves', async () => {
    let resolveContext: (c: FilteredContext) => void = () => {};
    const ctx = setup(
      () =>
        new Promise<FilteredContext>((resolve) => {
          resolveContext = resolve;
        })
    );
    await chatWithUsage(ctx);
    expect(ctx.stores.currentContext.getState().usage).not.toBeNull();

    let switching: Promise<void> = Promise.resolve();
    act(() => {
      switching = ctx.hook.result.current.history.switchTo('ctx_old');
    });
    // The previous conversation's figures must not linger on the new one.
    expect(ctx.stores.currentContext.getState().contextId).toBe('ctx_old');
    expect(ctx.stores.currentContext.getState().usage).toBeNull();

    await act(async () => {
      resolveContext({
        context_id: 'ctx_old',
        agent_id: 'a1',
        messages: [],
        context_percentage: 5,
        total_cost: null,
      });
      await switching;
    });

    expect(ctx.stores.currentContext.getState().usage).toEqual({
      contextPercentage: 5,
      totalCost: null,
      lastInvocationCost: null,
    });
    ctx.stores.currentContext.getState().disconnect();
  });

  it('leaves usage null when the loaded context has neither field (older API)', async () => {
    const ctx = setup(() => ({ context_id: 'ctx_old', agent_id: 'a1', messages: [] }));
    await chatWithUsage(ctx);

    await act(async () => {
      await ctx.hook.result.current.history.switchTo('ctx_old');
    });

    expect(ctx.stores.currentContext.getState().contextId).toBe('ctx_old');
    expect(ctx.stores.currentContext.getState().usage).toBeNull();
    ctx.stores.currentContext.getState().disconnect();
  });

  it('createNew() and clearCurrent() reset usage', async () => {
    const ctx = setup(() => ({ context_id: 'ctx_old', agent_id: 'a1', messages: [] }));
    await chatWithUsage(ctx);

    await act(async () => {
      await ctx.hook.result.current.history.createNew();
    });
    expect(ctx.stores.currentContext.getState().isDraft).toBe(true);
    expect(ctx.stores.currentContext.getState().usage).toBeNull();

    await chatWithUsage(ctx);
    act(() => {
      ctx.hook.result.current.history.clearCurrent();
    });
    expect(ctx.stores.currentContext.getState().usage).toBeNull();
  });
});
