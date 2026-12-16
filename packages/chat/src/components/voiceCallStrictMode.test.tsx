/**
 * Voice calls through the REAL `<AjentifyProvider>` (not a hand-wired
 * context), with and without `<React.StrictMode>`.
 *
 * StrictMode matters because the provider calls `disconnect()` in an effect
 * clean-up, and in development React runs every clean-up once right after
 * mount: a new chat created during that first mount is then a draft whose
 * `status` is `'disconnected'`.
 *
 * The provider builds its own stores, so the realtime client is swapped for
 * the fake by mocking its module, and the browser capability check is
 * satisfied with stub globals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import * as React from 'react';
import { AjentifyProvider, type AjentifyConfig } from '../provider/AjentifyProvider';
import { AjentifyContext } from '../provider/context';
import { createFakeRealtime, type FakeRealtime } from '../stores/FakeRealtimeStore';
import type { AjentifyStores } from '../stores/types';
import { createMockServer, MockWebSocket, setActiveMockServer } from '../ws/MockWebSocket';
import type { AjentifyProxyRequest } from '../types';
import { useChat } from '../hooks/useChat';
import { useContextHistory } from '../hooks/useContextHistory';
import { useVoiceCall } from '../hooks/useVoiceCall';
import { ChatView } from './ChatView';

const holder = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../stores/realtimeStore', () => ({
  createRealtimeStore: (options: { tokenStreamingServerUrl?: string }) =>
    (holder.fake as FakeRealtime).factory(options),
}));

let realtime: FakeRealtime;
let server: ReturnType<typeof createMockServer>;
let proxyCalls: AjentifyProxyRequest[];
let stores: AjentifyStores | null;

function frames(method: string) {
  return server.sent
    .map((raw) => JSON.parse(raw) as { method: string; params: Record<string, unknown> })
    .filter((f) => f.method === method);
}

function config(extra: Partial<AjentifyConfig> = {}): AjentifyConfig {
  return {
    onAjentifyProxyRequest: (req) => {
      proxyCalls.push(req);
      if (req.type === 'create_context') return { context_id: 'ctx_new', agent_id: 'a1' };
      if (req.type === 'generate_access_token') return { token: 't' };
      if (req.type === 'get_context') {
        return {
          context_id: req.contextId,
          agent_id: 'a1',
          messages: [{ sender: 'ai', message: 'from the server' }],
        };
      }
      return {};
    },
    storage: null,
    disableStyleInject: true,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    reconnect: { maxAttempts: 0 },
    voice: { enabled: true },
    ...extra,
  };
}

function Capture() {
  stores = React.useContext(AjentifyContext)!.stores;
  return null;
}

/** The real provider, optionally inside StrictMode. */
function tree(strict: boolean, cfg: AjentifyConfig, children: React.ReactNode) {
  const app = (
    <AjentifyProvider config={cfg}>
      <Capture />
      {children}
    </AjentifyProvider>
  );
  return strict ? <React.StrictMode>{app}</React.StrictMode> : app;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const startButton = () =>
  screen.queryByRole('button', { name: 'Start voice call' }) as HTMLButtonElement | null;
const endButton = () => screen.queryByRole('button', { name: 'End voice call' });

beforeEach(() => {
  realtime = createFakeRealtime();
  holder.fake = realtime;
  proxyCalls = [];
  stores = null;
  server = createMockServer();
  const record = server.onSend;
  server.onSend = (raw: string) => {
    record(raw);
    const msg = JSON.parse(raw) as { method: string; id?: string };
    if (msg.method === 'connect_to_context' && msg.id) {
      server.push({
        id: msg.id,
        result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' }, agent_speaks_first: true },
      });
    }
  };
  // jsdom has neither; the real capability check needs both.
  vi.stubGlobal('RTCPeerConnection', class {});
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({}) },
  });
});

afterEach(() => {
  cleanup();
  setActiveMockServer(null);
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

describe.each([
  ['React.StrictMode', true],
  ['no StrictMode', false],
])('real provider, %s', (_label, strict) => {
  it('headless: a new chat created on mount can take a call', async () => {
    function useHeadless() {
      const history = useContextHistory();
      const chat = useChat();
      const voice = useVoiceCall();
      const { createNew } = history;
      // What a headless host does: make sure there is a chat on mount.
      React.useEffect(() => {
        void createNew();
      }, [createNew]);
      return { chat, voice };
    }
    const { result } = renderHook(() => useHeadless(), {
      wrapper: ({ children }) => tree(strict, config(), children),
    });
    await settle();

    expect(result.current.chat.isDraft).toBe(true);
    expect(result.current.voice).toMatchObject({
      enabled: true,
      supported: true,
      available: true,
      status: 'idle',
    });

    await act(async () => {
      await result.current.voice.start();
    });
    expect(result.current.voice).toMatchObject({ status: 'active', error: null });
    expect(result.current.chat).toMatchObject({ status: 'in_call', isDraft: false });
    expect(realtime.instances).toHaveLength(1);
    expect(realtime.last().initializeCalls).toEqual([{ contextId: 'ctx_new', accessToken: 't' }]);
  });

  it('ChatView: the call button is available on a new chat, and a call from that draft works', async () => {
    render(tree(strict, config(), <ChatView />));
    await settle();

    expect(stores!.currentContext.getState().isDraft).toBe(true);
    expect(startButton()).toBeTruthy();
    expect(startButton()!.disabled).toBe(false);

    fireEvent.click(startButton()!);
    await settle();

    expect(stores!.voiceCall.getState()).toMatchObject({ status: 'active', error: null });
    expect(stores!.currentContext.getState()).toMatchObject({
      status: 'in_call',
      contextId: 'ctx_new',
      isDraft: false,
    });
    expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);
    expect(frames('connect_to_context')).toHaveLength(0); // no /ws socket for the call
    expect(frames('add_message')).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toBe('On call');

    // The call feeds the list, takes typed text, and hangs up into text chat.
    await act(async () => {
      await realtime.last().emit('on_agent_transcript', { transcript: 'Hello, how can I help?' });
    });
    expect(screen.getByText('Hello, how can I help?')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await settle();
    expect(realtime.last().sent).toEqual([{ method: 'add_message', params: { message: 'typed' } }]);

    fireEvent.click(endButton()!);
    await settle();
    expect(stores!.voiceCall.getState().status).toBe('idle');
    expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
    expect(frames('connect_to_context')).toHaveLength(1);
    expect(screen.getByText('from the server')).toBeTruthy();
    expect(startButton()!.disabled).toBe(false);
  });

  it('ChatView autoStartCall on a new chat starts exactly one call', async () => {
    const view = render(tree(strict, config(), <ChatView autoStartCall />));
    await settle();
    await settle();

    expect(realtime.instances).toHaveLength(1);
    expect(realtime.last().initializeCalls).toEqual([{ contextId: 'ctx_new', accessToken: 't' }]);
    expect(stores!.voiceCall.getState().status).toBe('active');
    expect(stores!.currentContext.getState().status).toBe('in_call');
    expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);

    // Re-rendering, and hanging up, start nothing more.
    view.rerender(tree(strict, config(), <ChatView autoStartCall title="Support" />));
    await settle();
    expect(realtime.instances).toHaveLength(1);
    fireEvent.click(endButton()!);
    await settle();
    await settle();
    expect(stores!.voiceCall.getState().status).toBe('idle');
    expect(realtime.instances).toHaveLength(1);
    expect(realtime.last().initializeCalls).toHaveLength(1);
  });

  describe('agentSpeaksFirst: true', () => {
    const eager = (extra: Partial<AjentifyConfig> = {}) => config({ agentSpeaksFirst: true, ...extra });

    it('autoStartCall opens straight into the call: no text socket, no written greeting first', async () => {
      render(tree(strict, eager(), <ChatView autoStartCall />));
      await settle();
      await settle();

      // The context was created once, by the call; /ws was never opened, so
      // the server had no text connection to greet on.
      expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);
      expect(server.client).toBeNull();
      expect(frames('connect_to_context')).toHaveLength(0);
      expect(realtime.instances).toHaveLength(1);
      expect(realtime.last().initializeCalls).toEqual([{ contextId: 'ctx_new', accessToken: 't' }]);
      expect(stores!.voiceCall.getState().status).toBe('active');
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'in_call', contextId: 'ctx_new' });

      // The greeting arrives from the voice session.
      await act(async () => {
        await realtime.last().emit('on_agent_transcript', { transcript: 'Hi! Thanks for calling.' });
      });
      expect(screen.getByText('Hi! Thanks for calling.')).toBeTruthy();

      // After the call, the view is an ordinary "agent speaks first" chat again:
      // hanging up reconnects /ws, and "+ New chat" creates and connects eagerly.
      fireEvent.click(endButton()!);
      await settle();
      expect(frames('connect_to_context')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
      await settle();
      expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(2);
      expect(frames('connect_to_context')).toHaveLength(2);
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', isDraft: false });
      expect(realtime.instances).toHaveLength(1);
    });

    it('autoStartCall with a refused microphone: the context the call created is connected over /ws', async () => {
      realtime.nextInitialize = { reject: new DOMException('denied', 'NotAllowedError') };
      render(tree(strict, eager(), <ChatView autoStartCall />));
      await settle();
      await settle();

      expect(realtime.instances).toHaveLength(1);
      expect(stores!.voiceCall.getState().status).toBe('idle');
      expect(screen.getByRole('alert').textContent).toMatch(/Microphone access was denied/);
      // Text mode on the same (still empty) conversation: the server can greet in writing now.
      expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);
      expect(frames('connect_to_context').map((f) => f.params.context_id)).toEqual(['ctx_new']);
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
      await settle();
      expect(realtime.instances).toHaveLength(1);
    });

    it('autoStartCall without voice enabled: the usual eager create + connect', async () => {
      render(tree(strict, eager({ voice: undefined }), <ChatView autoStartCall />));
      await settle();
      await settle();

      expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);
      expect(frames('connect_to_context')).toHaveLength(1);
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', isDraft: false });
      expect(realtime.instances).toHaveLength(0);
      expect(startButton()).toBeNull();
    });

    it('autoStartCall in a browser that cannot make calls: the usual eager create + connect', async () => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(navigator, 'mediaDevices');
      render(tree(strict, eager(), <ChatView autoStartCall />));
      await settle();
      await settle();

      expect(frames('connect_to_context')).toHaveLength(1);
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', isDraft: false });
      expect(realtime.instances).toHaveLength(0);
      expect(startButton()!.disabled).toBe(true);
    });

    it('without autoStartCall nothing changes: eager create + connect on mount', async () => {
      render(tree(strict, eager(), <ChatView />));
      await settle();
      await settle();

      expect(proxyCalls.filter((r) => r.type === 'create_context')).toHaveLength(1);
      expect(frames('connect_to_context')).toHaveLength(1);
      expect(stores!.currentContext.getState()).toMatchObject({ status: 'connected', isDraft: false });
      expect(realtime.instances).toHaveLength(0);
      expect(startButton()!.disabled).toBe(false);
    });
  });
});
