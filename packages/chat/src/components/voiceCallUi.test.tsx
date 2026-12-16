import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import * as React from 'react';
import { renderToString } from 'react-dom/server';
import { AjentifyContext } from '../provider/context';
import { AjentifyProvider } from '../provider/AjentifyProvider';
import { createStores } from '../stores/createStores';
import { createFakeRealtime } from '../stores/FakeRealtimeStore';
import { createCurrentContextStore } from '../stores/currentContextStore';
import { createContextsStore } from '../stores/contextsStore';
import { createClientSideToolsStore } from '../stores/clientSideToolsStore';
import { createPanelStore } from '../stores/panelStore';
import type { AjentifyStores } from '../stores/types';
import { createMockServer, MockWebSocket, setActiveMockServer } from '../ws/MockWebSocket';
import type { AjentifyProxyRequest } from '../types';
import { useChat } from '../hooks/useChat';
import { useContextHistory } from '../hooks/useContextHistory';
import { useVoiceCall } from '../hooks/useVoiceCall';
import { ChatInput } from './ChatInput';
import { ChatPanel } from './ChatPanel';
import { ChatView } from './ChatView';

function proxy(req: AjentifyProxyRequest) {
  if (req.type === 'create_context') return { context_id: 'ctx_new', agent_id: 'a1' };
  if (req.type === 'generate_access_token') return { token: 't' };
  if (req.type === 'get_context') {
    return {
      context_id: req.contextId,
      agent_id: 'a1',
      messages: [
        { sender: 'human', message: 'hi' },
        { sender: 'ai', message: 'from the server' },
      ],
    };
  }
  return {};
}

function makeStores(voice: { enabled?: boolean; supported?: boolean } | null = {}) {
  const server = createMockServer();
  const orig = server.onSend;
  /** Set `hold = true` to leave connect_to_context unanswered until `release()`. */
  const connects = {
    hold: false,
    pending: [] as string[],
    release() {
      this.hold = false;
      for (const id of this.pending.splice(0)) {
        server.push({ id, result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' } } });
      }
    },
  };
  server.onSend = (raw: string) => {
    orig(raw);
    const msg = JSON.parse(raw) as { method: string; id?: string };
    if (msg.method === 'connect_to_context' && msg.id) {
      connects.pending.push(msg.id);
      if (!connects.hold) connects.release();
    }
  };
  const realtime = createFakeRealtime();
  const stores = createStores({
    onAjentifyProxyRequest: proxy,
    storage: null,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    reconnect: { maxAttempts: 0 },
    // `null` = the host passes no voice config at all (the 0.10 call shape).
    ...(voice === null
      ? {}
      : {
          voice: {
            enabled: voice.enabled ?? true,
            createRealtimeStore: realtime.factory,
            isSupported: () => voice.supported ?? true,
          },
        }),
  });
  return { stores, server, realtime, connects };
}

/**
 * Every test below runs twice: plainly, and with the tree inside
 * `<React.StrictMode>` (as a Next.js or Vite app has it in development),
 * where React runs each effect, its clean-up, and the effect again on mount.
 */
let strictMode = false;

function Wrap({ stores, children }: { stores: AjentifyStores; children: React.ReactNode }) {
  const tree = (
    <AjentifyContext.Provider value={{ stores, config: { onAjentifyProxyRequest: () => ({}) } }}>
      {children}
    </AjentifyContext.Provider>
  );
  return strictMode ? <React.StrictMode>{tree}</React.StrictMode> : tree;
}

function wrapperFor(stores: AjentifyStores) {
  return ({ children }: { children: React.ReactNode }) => <Wrap stores={stores}>{children}</Wrap>;
}

/** Let promises (proxy calls, the mock socket, the store's teardown) settle inside act(). */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const startButton = () => screen.queryByRole('button', { name: 'Start voice call' });
const endButton = () => screen.queryByRole('button', { name: 'End voice call' });

afterEach(() => {
  cleanup();
  setActiveMockServer(null);
});

describe.each([
  ['no StrictMode', false],
  ['React.StrictMode', true],
])('%s', (_label, strict) => {
  beforeEach(() => {
    strictMode = strict;
  });

  describe('voice not enabled (the default)', () => {
    it('ChatInput renders no call button and no call strip', async () => {
      for (const voice of [null, { enabled: false }] as const) {
        const { stores } = makeStores(voice);
        await stores.currentContext.getState().startNewContext();
        render(
          <Wrap stores={stores}>
            <ChatInput />
          </Wrap>
        );
        expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
        expect(startButton()).toBeNull();
        expect(document.querySelector('[class*="aj-input-call"]')).toBeNull();
        expect(document.querySelector('.aj-input')!.children).toHaveLength(2); // textarea + send, as in 0.10
        cleanup();
      }
    });

    it('useVoiceCall().available is false and its actions do nothing', async () => {
      const { stores, realtime } = makeStores({ enabled: false });
      await stores.currentContext.getState().startNewContext();
      const { result } = renderHook(() => useVoiceCall(), { wrapper: wrapperFor(stores) });

      // "Voice is not enabled: show no call UI" (the browser could do it).
      expect(result.current).toMatchObject({
        enabled: false,
        supported: true,
        available: false,
        status: 'idle',
        isMuted: false,
        error: null,
      });
      await act(async () => {
        await result.current.start();
        result.current.toggleMute();
        await result.current.end();
      });
      expect(result.current).toMatchObject({ available: false, status: 'idle', error: null });
      expect(realtime.instances).toHaveLength(0);
      expect(stores.currentContext.getState().status).toBe('draft');
    });

    it('ChatView autoStartCall does nothing', async () => {
      const { stores, realtime } = makeStores({ enabled: false });
      render(
        <Wrap stores={stores}>
          <ChatView autoStartCall />
        </Wrap>
      );
      await settle();
      expect(stores.currentContext.getState().status).toBe('draft');
      expect(stores.voiceCall.getState().status).toBe('idle');
      expect(realtime.instances).toHaveLength(0);
      expect(startButton()).toBeNull();
    });

    it('a real <AjentifyProvider> without `voice` gives a disabled voiceCall store', () => {
      createMockServer();
      const { result } = renderHook(() => useVoiceCall(), {
        wrapper: ({ children }) => (
          <AjentifyProvider config={{ onAjentifyProxyRequest: proxy, storage: null, disableStyleInject: true }}>
            {children}
          </AjentifyProvider>
        ),
      });
      expect(result.current.available).toBe(false);
    });

    it('a stores bundle built by hand without voiceCall (pre-0.11) still works with the hooks and the UI', async () => {
      createMockServer();
      const contexts = createContextsStore({ onProxy: proxy, storage: null });
      const clientSideTools = createClientSideToolsStore();
      const currentContext = createCurrentContextStore({
        contextsStore: contexts,
        clientSideToolsStore: clientSideTools,
        WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      });
      const legacy = { currentContext, contexts, clientSideTools, panel: createPanelStore() };
      await currentContext.getState().startNewContext();

      const view = render(
        <Wrap stores={legacy as unknown as AjentifyStores}>
          <ChatView />
        </Wrap>
      );
      expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
      expect(startButton()).toBeNull();
      view.unmount();

      const { result } = renderHook(() => ({ voice: useVoiceCall(), chat: useChat() }), {
        wrapper: wrapperFor(legacy as unknown as AjentifyStores),
      });
      expect(result.current.voice).toMatchObject({ enabled: false, supported: false, available: false });
      expect(result.current.chat.isWaitingForResponse).toBe(false);
    });
  });

  describe('useVoiceCall()', () => {
    it('available follows the chat: draft yes, text turn no, in a call no', async () => {
      const { stores, server, realtime } = makeStores();
      const { result } = renderHook(() => ({ voice: useVoiceCall(), chat: useChat() }), {
        wrapper: wrapperFor(stores),
      });
      // No chat at all yet: enabled and supported, just "not right now".
      expect(result.current.voice).toMatchObject({ enabled: true, supported: true, available: false });

      await act(async () => {
        await stores.currentContext.getState().startNewContext();
      });
      expect(result.current.voice.available).toBe(true);

      // A text turn is running.
      await act(async () => {
        await result.current.chat.send('hi');
      });
      expect(result.current.chat.status).toBe('streaming');
      expect(result.current.voice).toMatchObject({ enabled: true, supported: true, available: false });
      // Waiting on client-side tool responses.
      act(() => stores.currentContext.setState({ status: 'awaiting_tool_responses' }));
      expect(result.current.voice.available).toBe(false);
      act(() => server.push({ method: 'on_turn_complete', params: {} }));
      expect(result.current.voice.available).toBe(true);

      await act(async () => {
        await result.current.voice.start();
      });
      expect(result.current.voice).toMatchObject({
        status: 'active',
        enabled: true,
        supported: true,
        available: false,
        error: null,
      });
      expect(result.current.chat.status).toBe('in_call');

      act(() => result.current.voice.toggleMute());
      expect(result.current.voice.isMuted).toBe(true);

      await act(async () => {
        await result.current.voice.end();
      });
      expect(result.current.voice).toMatchObject({ status: 'idle', available: true, isMuted: false });
      expect(result.current.chat.status).toBe('connected');
      expect(realtime.instances).toHaveLength(1);
    });

    it('available is false in a browser without RTCPeerConnection / mediaDevices', async () => {
      // jsdom is such a browser: with the real capability check, nothing is available.
      expect(typeof RTCPeerConnection).toBe('undefined');
      createMockServer();
      const stores = createStores({
        onAjentifyProxyRequest: proxy,
        storage: null,
        WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
        voice: { enabled: true },
      });
      await stores.currentContext.getState().startNewContext();
      const { result } = renderHook(() => useVoiceCall(), { wrapper: wrapperFor(stores) });
      expect(stores.voiceCall.getState().enabled).toBe(true);
      // "This browser cannot do it" (the host did turn voice on).
      expect(result.current).toMatchObject({ enabled: true, supported: false, available: false });

      render(
        <Wrap stores={stores}>
          <ChatInput />
        </Wrap>
      );
      // Enabled by the host, so the button is there, but it cannot be used.
      expect((startButton() as HTMLButtonElement).disabled).toBe(true);
    });

    it('is safe to render on the server, enabled or not', async () => {
      for (const enabled of [true, false]) {
        const { stores } = makeStores({ enabled });
        await stores.currentContext.getState().startNewContext();
        function Probe() {
          const voice = useVoiceCall();
          return (
            <span>
              {`enabled=${String(voice.enabled)} supported=${String(voice.supported)} ` +
                `available=${String(voice.available)} status=${voice.status}`}
            </span>
          );
        }
        const html = renderToString(
          <Wrap stores={stores}>
            <Probe />
            <ChatInput />
          </Wrap>
        );
        // The server never claims a call can start (no microphone there),
        // even though these stores' capability check says yes: `supported`
        // is only read in the browser, after hydration. `enabled` is config.
        expect(stores.voiceCall.getState().isSupported()).toBe(true);
        expect(html).toContain(`enabled=${String(enabled)} supported=false available=false status=idle`);
        expect(html.includes('Start voice call')).toBe(enabled);
        if (enabled) expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Start voice call"|aria-label="Start voice call"[^>]*disabled=""/);
      }
    });

    it('useChat().isWaitingForResponse stays off during a call, while hanging up, and after', async () => {
      const { stores, realtime, connects } = makeStores();
      const { result } = renderHook(() => ({ voice: useVoiceCall(), chat: useChat() }), {
        wrapper: wrapperFor(stores),
      });
      await act(async () => {
        await stores.currentContext.getState().startNewContext();
        await result.current.voice.start();
      });
      expect(result.current.chat.isWaitingForResponse).toBe(false);

      // A spoken user turn and a typed message: the list ends with a human
      // message, which in text mode means "waiting for the agent".
      await act(async () => {
        await realtime.last().emit('on_user_transcript', { transcript: 'hello?' });
        await result.current.chat.send('typed');
      });
      expect(result.current.chat.messages.map((m) => (m.kind === 'text' ? m.content : ''))).toEqual([
        'hello?',
        'typed',
      ]);
      expect(result.current.chat).toMatchObject({ status: 'in_call', isWaitingForResponse: false });

      // Hang up, and stop the clock while /ws is reconnecting: the chat is
      // 'connecting' with a human message last. Not a pending reply.
      connects.hold = true;
      let ending: Promise<void> = Promise.resolve();
      await act(async () => {
        ending = result.current.voice.end();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.current.voice.status).toBe('ending');
      expect(result.current.chat.status).toBe('connecting');
      expect(result.current.chat.isWaitingForResponse).toBe(false);

      // /ws is back and the list is the server's: still nobody waiting.
      await act(async () => {
        connects.release();
        await ending;
      });
      expect(result.current.voice.status).toBe('idle');
      expect(result.current.chat).toMatchObject({
        status: 'connected',
        isWaitingForResponse: false,
        canCancel: false,
      });
    });
  });

  describe('ChatInput with voice enabled', () => {
    async function renderInput(props: React.ComponentProps<typeof ChatInput> = {}) {
      const ctx = makeStores();
      await ctx.stores.currentContext.getState().startNewContext();
      render(
        <Wrap stores={ctx.stores}>
          <ChatInput {...props} />
        </Wrap>
      );
      return ctx;
    }

    it('shows the call button beside send; the call strip replaces it during a call', async () => {
      const { stores, realtime } = await renderInput({
        classNames: {
          callButton: 'host-call',
          callBar: 'host-bar',
          callStatus: 'host-status',
          muteButton: 'host-mute',
          endCallButton: 'host-end',
        },
      });
      const start = startButton() as HTMLButtonElement;
      expect(start.disabled).toBe(false);
      expect(start.classList.contains('aj-input-call-start')).toBe(true);
      expect(start.classList.contains('host-call')).toBe(true);
      expect(start.nextElementSibling?.getAttribute('aria-label')).toBe('Send');
      expect(endButton()).toBeNull();

      realtime.nextInitialize = 'manual';
      fireEvent.click(start);
      await settle();

      // Connecting: the strip is up, mute waits for the call, send is held.
      expect(startButton()).toBeNull();
      const bar = document.querySelector('.aj-input-call') as HTMLElement;
      expect(bar.classList.contains('host-bar')).toBe(true);
      expect(document.querySelector('.aj-input')!.classList.contains('aj-input--in-call')).toBe(true);
      const status = screen.getByRole('status');
      expect(status.textContent).toBe('Connecting…');
      expect(status.classList.contains('host-status')).toBe(true);
      const mute = screen.getByRole('button', { name: 'Mute microphone' }) as HTMLButtonElement;
      expect(mute.disabled).toBe(true);
      expect(mute.classList.contains('host-mute')).toBe(true);
      expect((endButton() as HTMLButtonElement).disabled).toBe(false);
      expect(endButton()!.classList.contains('host-end')).toBe(true);
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'typed early' } });
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        realtime.last().resolveInitialize();
        await stores.voiceCall.getState().start(); // no-op; just lets the store settle
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // On call: typing and send work and reach the call.
      expect(screen.getByRole('status').textContent).toBe('On call');
      expect(screen.getByRole('status').classList.contains('aj-input-call-status--active')).toBe(true);
      expect(mute.disabled).toBe(false);
      const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      await settle();
      expect(realtime.last().sent).toEqual([
        { method: 'add_message', params: { message: 'typed early' } },
      ]);
      expect(textarea.value).toBe('');
      expect(stores.currentContext.getState().messages).toMatchObject([
        { kind: 'text', sender: 'human', content: 'typed early' },
      ]);

      // Mute toggles.
      fireEvent.click(mute);
      const unmute = screen.getByRole('button', { name: 'Unmute microphone' });
      expect(unmute.getAttribute('aria-pressed')).toBe('true');
      expect(unmute.classList.contains('aj-input-call-mute--muted')).toBe(true);
      expect(realtime.last().store.getState().isMuted).toBe(true);

      // Hang up: back to the call button, on the same conversation.
      fireEvent.click(endButton()!);
      await settle();
      expect(endButton()).toBeNull();
      expect(document.querySelector('.aj-input-call')).toBeNull();
      expect((startButton() as HTMLButtonElement).disabled).toBe(false);
      expect(stores.currentContext.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
    });

    it('the call button is disabled while a call cannot start', async () => {
      const { stores, server } = await renderInput();
      await act(async () => {
        await stores.currentContext.getState().sendMessage('hi');
      });
      expect((startButton() as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(startButton()!);
      expect(stores.voiceCall.getState().status).toBe('idle');

      act(() => server.push({ method: 'on_turn_complete', params: {} }));
      expect((startButton() as HTMLButtonElement).disabled).toBe(false);
    });

    it('showVoiceControls={false} hides the controls on that input, even during a call', async () => {
      const { stores, realtime } = await renderInput({ showVoiceControls: false });
      expect(startButton()).toBeNull();

      await act(async () => {
        await stores.voiceCall.getState().start();
      });
      expect(stores.voiceCall.getState().status).toBe('active');
      expect(document.querySelector('[class*="aj-input-call"]')).toBeNull();
      expect(document.querySelector('.aj-input')!.classList.contains('aj-input--in-call')).toBe(false);

      // Text typed here still reaches the call.
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await settle();
      expect(realtime.last().sent).toEqual([{ method: 'add_message', params: { message: 'hello' } }]);
      await act(async () => {
        await stores.voiceCall.getState().end();
      });
    });
  });

  describe('ChatView / ChatPanel with voice enabled', () => {
    it('autoStartCall starts exactly one call, on a fresh mount, and not again', async () => {
      const { stores, realtime } = makeStores();
      const view = render(
        <Wrap stores={stores}>
          <ChatView autoStartCall />
        </Wrap>
      );
      await settle();

      // The view made its draft, the call materialized it and is up.
      expect(realtime.instances).toHaveLength(1);
      expect(realtime.last().initializeCalls).toEqual([{ contextId: 'ctx_new', accessToken: 't' }]);
      expect(stores.voiceCall.getState().status).toBe('active');
      expect(screen.getByRole('status').textContent).toBe('On call');
      expect(screen.getByText('You are on a call. Speak, or type below.')).toBeTruthy();

      // Re-renders (same props, changed props, store updates) start nothing.
      view.rerender(
        <Wrap stores={stores}>
          <ChatView autoStartCall title="Support" />
        </Wrap>
      );
      await act(async () => {
        await realtime.last().emit('on_agent_transcript', { transcript: 'Hi, how can I help?' });
      });
      await settle();
      expect(screen.getByText('Hi, how can I help?')).toBeTruthy();
      expect(realtime.instances).toHaveLength(1);
      expect(realtime.last().initializeCalls).toHaveLength(1);

      // Hanging up does not make it call again.
      fireEvent.click(endButton()!);
      await settle();
      expect(stores.voiceCall.getState().status).toBe('idle');
      expect(stores.currentContext.getState().status).toBe('connected');
      // The reloaded conversation (server order) is on screen.
      expect(screen.getByText('from the server')).toBeTruthy();
      await settle();
      expect(realtime.instances).toHaveLength(1);
      expect((startButton() as HTMLButtonElement).disabled).toBe(false);
    });

    it('autoStartCall on an already connected conversation, under React.StrictMode: still exactly one call', async () => {
      const { stores, server, realtime } = makeStores();
      await stores.currentContext.getState().startNewContext();
      await stores.currentContext.getState().sendMessage('hi');
      server.push({ method: 'on_turn_complete', params: {} });
      expect(stores.currentContext.getState().status).toBe('connected');

      render(
        <React.StrictMode>
          <Wrap stores={stores}>
            <ChatView autoStartCall />
          </Wrap>
        </React.StrictMode>
      );
      await settle();
      await settle();

      expect(realtime.instances).toHaveLength(1);
      expect(realtime.last().initializeCalls).toHaveLength(1);
      // StrictMode's simulated unmount did not hang up.
      expect(stores.voiceCall.getState().status).toBe('active');
      expect(stores.currentContext.getState().status).toBe('in_call');
    });

    it('autoStartCall waits for the chat to be ready, and does not retry a call that failed', async () => {
      const { stores, server, realtime } = makeStores();
      await stores.currentContext.getState().startNewContext();
      await stores.currentContext.getState().sendMessage('hi');
      expect(stores.currentContext.getState().status).toBe('streaming');
      realtime.nextInitialize = { reject: new DOMException('denied', 'NotAllowedError') };

      render(
        <Wrap stores={stores}>
          <ChatView autoStartCall />
        </Wrap>
      );
      await settle();
      expect(realtime.instances).toHaveLength(0); // a text turn is running

      act(() => server.push({ method: 'on_turn_complete', params: {} }));
      await settle();
      expect(realtime.instances).toHaveLength(1);
      expect(stores.voiceCall.getState().status).toBe('idle');
      // The refusal is shown in the view's toast, and the chat is back on /ws.
      expect(screen.getByRole('alert').textContent).toMatch(/Microphone access was denied/);
      expect(stores.currentContext.getState().status).toBe('connected');

      await settle();
      expect(realtime.instances).toHaveLength(1);
    });

    it('a call that drops is reported in the toast', async () => {
      const { stores, realtime } = makeStores();
      render(
        <Wrap stores={stores}>
          <ChatView autoStartCall />
        </Wrap>
      );
      await settle();
      expect(stores.voiceCall.getState().status).toBe('active');

      act(() => realtime.last().drop());
      await settle();

      expect(screen.getByRole('alert').textContent).toContain('The voice call was disconnected.');
      expect(stores.voiceCall.getState().status).toBe('idle');
      expect(stores.currentContext.getState().status).toBe('connected');
      expect(endButton()).toBeNull();
    });

    it('the call controls stay visible while the history list is open', async () => {
      const { stores } = makeStores();
      render(
        <Wrap stores={stores}>
          <ChatView />
        </Wrap>
      );
      await settle();

      // No call: opening history hides the composer, as before.
      fireEvent.click(screen.getByRole('button', { name: 'History' }));
      await settle();
      expect(document.querySelector('.aj-history')).toBeTruthy();
      expect(document.querySelector('.aj-input-dock')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));

      await act(async () => {
        await stores.voiceCall.getState().start();
      });
      fireEvent.click(screen.getByRole('button', { name: 'History' }));
      await settle();
      expect(document.querySelector('.aj-history')).toBeTruthy();
      expect(endButton()).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Mute microphone' })).toBeTruthy();

      fireEvent.click(endButton()!);
      await settle();
      expect(stores.voiceCall.getState().status).toBe('idle');
      expect(document.querySelector('.aj-input-dock')).toBeNull();
    });

    it('ChatView ends the call when it unmounts', async () => {
      const { stores, realtime } = makeStores();
      const view = render(
        <Wrap stores={stores}>
          <ChatView autoStartCall />
        </Wrap>
      );
      await settle();
      expect(stores.voiceCall.getState().status).toBe('active');

      view.unmount();
      await settle();

      expect(realtime.last().store.getState().isConnected).toBe(false);
      expect(stores.voiceCall.getState().status).toBe('idle');
      // A full end(): the chat is back in text mode on the same conversation.
      expect(stores.currentContext.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_new' });
    });

    it('closing an inline ChatPanel unmounts the view and ends the call; reopening with autoStartCall calls again', async () => {
      const { stores, realtime } = makeStores();
      function Host({ open }: { open: boolean }) {
        return (
          <Wrap stores={stores}>
            <ChatPanel desktopVariant="inline" open={open} autoStartCall />
          </Wrap>
        );
      }
      const view = render(<Host open />);
      await settle();
      expect(stores.voiceCall.getState().status).toBe('active');
      expect(realtime.instances).toHaveLength(1);

      view.rerender(<Host open={false} />);
      await settle();
      expect(document.querySelector('.aj-view')).toBeNull();
      expect(stores.voiceCall.getState().status).toBe('idle');
      expect(realtime.instances[0]!.store.getState().isConnected).toBe(false);
      expect(stores.currentContext.getState().status).toBe('connected');

      view.rerender(<Host open />);
      await settle();
      expect(realtime.instances).toHaveLength(2);
      expect(stores.voiceCall.getState().status).toBe('active');
    });

    it('switching to another conversation or starting a new chat ends the call first', async () => {
      const { stores, realtime } = makeStores();
      const { result } = renderHook(() => ({ history: useContextHistory(), voice: useVoiceCall() }), {
        wrapper: wrapperFor(stores),
      });
      await act(async () => {
        await stores.currentContext.getState().startNewContext();
        await result.current.voice.start();
        await realtime.last().emit('on_agent_transcript', { transcript: 'Hi.' });
      });
      expect(result.current.voice.status).toBe('active');

      await act(async () => {
        await result.current.history.switchTo('ctx_old');
      });
      expect(realtime.instances[0]!.store.getState().isConnected).toBe(false);
      expect(result.current.voice.status).toBe('idle');
      expect(stores.currentContext.getState()).toMatchObject({ status: 'connected', contextId: 'ctx_old' });
      expect(stores.currentContext.getState().messages).toMatchObject([
        { content: 'hi' },
        { content: 'from the server' },
      ]);

      // Call on this one, then "+ new chat".
      await act(async () => {
        await result.current.voice.start();
      });
      expect(result.current.voice.status).toBe('active');
      await act(async () => {
        await result.current.history.createNew();
      });
      expect(realtime.instances[1]!.store.getState().isConnected).toBe(false);
      expect(result.current.voice.status).toBe('idle');
      expect(stores.currentContext.getState()).toMatchObject({ status: 'draft', contextId: null });

      // Call from the new draft, then clear / delete the current conversation.
      await act(async () => {
        await result.current.voice.start();
      });
      expect(stores.currentContext.getState()).toMatchObject({ status: 'in_call', contextId: 'ctx_new' });
      await act(async () => {
        await result.current.history.deleteContext('ctx_new');
      });
      expect(realtime.instances[2]!.store.getState().isConnected).toBe(false);
      expect(result.current.voice.status).toBe('idle');
      expect(stores.currentContext.getState()).toMatchObject({ status: 'idle', contextId: null });

      await act(async () => {
        await stores.currentContext.getState().startNewContext();
        await result.current.voice.start();
      });
      act(() => result.current.history.clearCurrent());
      expect(realtime.instances[3]!.store.getState().isConnected).toBe(false);
      expect(result.current.voice.status).toBe('idle');
    });

    it('unmounting the provider ends the call', async () => {
      createMockServer();
      // The provider builds its own stores; reach them through the context.
      let captured: AjentifyStores | null = null;
      function Capture() {
        captured = React.useContext(AjentifyContext)!.stores;
        return null;
      }
      const view = render(
        <AjentifyProvider
          config={{
            onAjentifyProxyRequest: proxy,
            storage: null,
            disableStyleInject: true,
            WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
            voice: { enabled: true },
          }}
        >
          <Capture />
        </AjentifyProvider>
      );
      const stores = captured as unknown as AjentifyStores;
      expect(stores.voiceCall.getState().enabled).toBe(true);
      // The provider's voiceCall store uses the real realtime client, which
      // cannot run here: stand a call in through the chat seam that store uses.
      let interrupted = 0;
      await act(async () => {
        await stores.currentContext.getState().startNewContext();
      });
      const handle = stores.currentContext.getState()._beginCall({
        sendText: async () => {},
        sendClientSideToolResponses: async () => {},
        onInterrupted: () => {
          interrupted += 1;
        },
      });
      await act(async () => {
        await handle.materializeDraft();
        handle.enter();
      });
      expect(stores.currentContext.getState().status).toBe('in_call');

      view.unmount();

      expect(interrupted).toBe(1);
      expect(stores.currentContext.getState().status).toBe('disconnected');
    });
  });
});
