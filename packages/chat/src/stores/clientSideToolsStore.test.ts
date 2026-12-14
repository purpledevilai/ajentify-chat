import { describe, expect, it, vi } from 'vitest';
import { createClientSideToolsStore } from './clientSideToolsStore';

describe('clientSideToolsStore', () => {
  it('dispatches get_page_data through the registered getter', async () => {
    const store = createClientSideToolsStore();
    store.getState().setPageDataGetter(() => ({
      data: { foo: 'bar' },
      actions: { do_thing: { description: 'does a thing' } },
    }));

    const response = await store.getState().handleToolCall({
      tool_call_id: 'c1',
      tool_name: 'get_page_data',
      tool_input: {},
    });
    expect(JSON.parse(response)).toMatchObject({
      data: { foo: 'bar' },
      actions: { do_thing: { description: 'does a thing' } },
    });
  });

  describe('page-read tools', () => {
    const NOTE = 'No useGetPageData hook is mounted on the current page.';
    const page = {
      data: { foo: 'bar' },
      actions: { do_thing: { description: 'does a thing' } },
    };
    const read = (
      store: ReturnType<typeof createClientSideToolsStore>,
      tool_name: string
    ) =>
      store
        .getState()
        .handleToolCall({ tool_call_id: `c-${tool_name}`, tool_name, tool_input: {} })
        .then((r) => JSON.parse(r) as unknown);

    it('get_page_state returns only the state', async () => {
      const store = createClientSideToolsStore();
      store.getState().setPageDataGetter(() => page);
      expect(await read(store, 'get_page_state')).toEqual({ state: page.data });
    });

    it('get_page_actions returns only the actions', async () => {
      const store = createClientSideToolsStore();
      store.getState().setPageDataGetter(() => page);
      expect(await read(store, 'get_page_actions')).toEqual({ actions: page.actions });
    });

    it('get_page_data still returns both in one result', async () => {
      const store = createClientSideToolsStore();
      store.getState().setPageDataGetter(() => page);
      expect(await read(store, 'get_page_data')).toEqual({
        data: page.data,
        actions: page.actions,
      });
    });

    it('falls back to an empty page plus a note when no getter is mounted', async () => {
      const store = createClientSideToolsStore();
      expect(await read(store, 'get_page_state')).toEqual({ state: {}, _note: NOTE });
      expect(await read(store, 'get_page_actions')).toEqual({ actions: {}, _note: NOTE });
      expect(await read(store, 'get_page_data')).toEqual({
        data: {},
        actions: {},
        _note: NOTE,
      });
    });

    it('awaits an async getter', async () => {
      const store = createClientSideToolsStore();
      store.getState().setPageDataGetter(async () => {
        await Promise.resolve();
        return page;
      });
      expect(await read(store, 'get_page_state')).toEqual({ state: page.data });
      expect(await read(store, 'get_page_actions')).toEqual({ actions: page.actions });
      expect(await read(store, 'get_page_data')).toEqual(page);
    });

    it('substitutes {} for a missing data or actions field', async () => {
      const store = createClientSideToolsStore();
      // A JS caller (or a loose cast) can omit either half of PageData.
      store.getState().setPageDataGetter(() => ({}) as never);
      expect(await read(store, 'get_page_state')).toEqual({ state: {} });
      expect(await read(store, 'get_page_actions')).toEqual({ actions: {} });
      expect(await read(store, 'get_page_data')).toEqual({ data: {}, actions: {} });
    });

    it('calls the getter fresh on every read', async () => {
      const store = createClientSideToolsStore();
      let count = 0;
      store.getState().setPageDataGetter(() => ({ data: { count: ++count }, actions: {} }));
      expect(await read(store, 'get_page_state')).toEqual({ state: { count: 1 } });
      expect(await read(store, 'get_page_state')).toEqual({ state: { count: 2 } });
    });

    it('never reach the custom client-side tool handler', async () => {
      const custom = vi.fn().mockResolvedValue('custom');
      const store = createClientSideToolsStore();
      store.getState().setClientSideToolHandler(custom);

      // With no getter mounted…
      for (const name of ['get_page_data', 'get_page_state', 'get_page_actions']) {
        await read(store, name);
      }
      // …and with one mounted.
      store.getState().setPageDataGetter(() => page);
      for (const name of ['get_page_data', 'get_page_state', 'get_page_actions']) {
        await read(store, name);
      }
      expect(custom).not.toHaveBeenCalled();
    });

    it('fires onToolCall with ok: true, with and without a getter', async () => {
      const onToolCall = vi.fn();
      const store = createClientSideToolsStore({ onToolCall });

      await read(store, 'get_page_state');
      await read(store, 'get_page_actions');
      store.getState().setPageDataGetter(() => page);
      await read(store, 'get_page_state');
      await read(store, 'get_page_actions');
      await read(store, 'get_page_data');

      expect(onToolCall).toHaveBeenCalledTimes(5);
      expect(onToolCall.mock.calls.map(([info]) => [info.toolName, info.ok])).toEqual([
        ['get_page_state', true],
        ['get_page_actions', true],
        ['get_page_state', true],
        ['get_page_actions', true],
        ['get_page_data', true],
      ]);
      expect(onToolCall.mock.calls[0]![0]).toMatchObject({
        toolName: 'get_page_state',
        toolInput: {},
        toolCallId: 'c-get_page_state',
        ok: true,
        error: undefined,
      });
    });

    it('reports a throwing getter as a failed call, via handleToolCalls as an error response', async () => {
      const onToolCall = vi.fn();
      const store = createClientSideToolsStore({ onToolCall });
      store.getState().setPageDataGetter(() => {
        throw new Error('boom');
      });

      const [res] = await store
        .getState()
        .handleToolCalls([{ tool_call_id: 'x', tool_name: 'get_page_state', tool_input: {} }]);
      expect(JSON.parse(res!.response)).toEqual({ error: 'boom' });
      expect(onToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: 'get_page_state', ok: false })
      );
    });
  });

  it('dispatches do_page_action with action_key + arguments', async () => {
    const store = createClientSideToolsStore();
    const handler = vi.fn().mockResolvedValue({ ok: true });
    store.getState().setPageActionHandler(handler);

    await store.getState().handleToolCall({
      tool_call_id: 'c2',
      tool_name: 'do_page_action',
      tool_input: { action_key: 'refund', arguments: { amount: 5 } },
    });
    expect(handler).toHaveBeenCalledWith('refund', { amount: 5 });
  });

  it('routes unknown tools through the client-side tool handler', async () => {
    const store = createClientSideToolsStore();
    store.getState().setClientSideToolHandler(async (name) => `handled:${name}`);
    const response = await store.getState().handleToolCall({
      tool_call_id: 'c3',
      tool_name: 'show_dialog',
      tool_input: {},
    });
    expect(response).toBe('handled:show_dialog');
  });

  it('throws when do_page_action has no handler mounted', async () => {
    const store = createClientSideToolsStore();
    await expect(
      store.getState().handleToolCall({
        tool_call_id: 'c4',
        tool_name: 'do_page_action',
        tool_input: { action_key: 'x' },
      })
    ).rejects.toThrow();
  });

  it('handleToolCalls bundles responses preserving tool_call_id order', async () => {
    const store = createClientSideToolsStore();
    store.getState().setClientSideToolHandler(async (_n, _a, ctx) => `ok:${ctx.toolCallId}`);
    const result = await store.getState().handleToolCalls([
      { tool_call_id: 'a', tool_name: 'x', tool_input: {} },
      { tool_call_id: 'b', tool_name: 'y', tool_input: {} },
    ]);
    expect(result.map((r) => r.tool_call_id)).toEqual(['a', 'b']);
    expect(result[0]!.response).toBe('ok:a');
    expect(result[1]!.response).toBe('ok:b');
  });
});
