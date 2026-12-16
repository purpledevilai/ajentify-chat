import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  AjentifyError,
  type ClientSideToolCall,
  type ClientSideToolResponse,
  type VoiceCallStatus,
} from '../types';
import { DEFAULT_TOKEN_STREAMING_URL } from '../ws/TokenStreamingClient';
import {
  createRealtimeStore as createDefaultRealtimeStore,
  type CreateRealtimeStoreOptions,
  type RealtimeStore,
} from './realtimeStore';
import type { ContextsStore } from './contextsStore';
import type { CallHandle, CurrentContextStore } from './currentContextStore';
import { openContextFromServer } from './openContext';

/**
 * Factory for the realtime client behind a call (the shared realtime core,
 * `./realtimeStore`). Injectable so tests can pass a fake; one instance is
 * created per call and discarded when the call is over.
 */
export type RealtimeStoreFactory = (
  options: CreateRealtimeStoreOptions
) => RealtimeStore;

export interface VoiceCallStoreOptions {
  /** Voice calls are off unless this is exactly `true`. */
  enabled?: boolean;
  /**
   * Connect base URL for the voice socket (the realtime client appends
   * `/ws-realtime`). Defaults to `websocketUrl` without its trailing `/ws`.
   */
  url?: string;
  /** The chat's `/ws` URL; only used to derive `url` when that is omitted. */
  websocketUrl?: string;
  /** The chat this call feeds (message list, context, client-side tools). */
  currentContextStore: StoreApi<CurrentContextStore>;
  /** Used to mint the access token and to reload the context after the call. */
  contextsStore: StoreApi<ContextsStore>;
  /** Same sink as the rest of the SDK (`AjentifyConfig.onError`). */
  onError?: (err: AjentifyError) => void;
  /** Override the realtime client (tests). Defaults to the bundled one. */
  createRealtimeStore?: RealtimeStoreFactory;
  /**
   * Override the browser capability check (tests). Defaults to
   * {@link isVoiceCallSupported}.
   */
  isSupported?: () => boolean;
}

export interface VoiceCallStore {
  /** Whether the host turned voice on (`voice: { enabled: true }`). Fixed for the life of the store. */
  enabled: boolean;
  /**
   * - `'idle'`: no call.
   * - `'connecting'`: `start()` is running (context, token, microphone, WebRTC).
   * - `'active'`: the call is up.
   * - `'ending'`: the call is being torn down and the chat is going back to text.
   */
  status: VoiceCallStatus;
  /** Whether the microphone is muted. Only meaningful while `'active'`. */
  isMuted: boolean;
  /**
   * Why the last call could not start or ended by itself, as a sentence for
   * the user. Reset to `null` by the next `start()`.
   */
  error: string | null;

  /**
   * Start a voice call on the current conversation. Only does something from
   * `'idle'`, with voice enabled, while the chat is a draft or an idle
   * context (see {@link chatCanStartVoiceCall}). Resolves when the call is
   * `'active'` or has failed; it never rejects: failures land in `error` and
   * `onError`, and the chat is put back in text mode.
   */
  start: () => Promise<void>;
  /**
   * Hang up: disconnect the call, reconnect `/ws` to the same context and
   * reload its messages from the server (server order wins). Resolves when
   * the store is back to `'idle'`. Never rejects. No-op when idle.
   */
  end: () => Promise<void>;
  /** Mute / unmute the microphone. No-op unless `'active'`. */
  toggleMute: () => void;
  /**
   * Whether this environment can make a call (`RTCPeerConnection` and
   * `navigator.mediaDevices`). Always `false` on the server.
   */
  isSupported: () => boolean;
}

/** `true` in a browser that has `RTCPeerConnection` and `navigator.mediaDevices`. */
export function isVoiceCallSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return (
    typeof RTCPeerConnection !== 'undefined' &&
    Boolean(navigator.mediaDevices) &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

/**
 * The connect base URL the voice socket uses when `voice.url` is not set:
 * the chat's `/ws` URL (or the SDK default) without the trailing `/ws`.
 */
export function deriveVoiceUrl(websocketUrl?: string): string {
  return (websocketUrl ?? DEFAULT_TOKEN_STREAMING_URL)
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/ws$/, '');
}

/**
 * Whether a call can start on the chat as it is right now: a draft, or a
 * context with no text turn in flight. Not while the chat is connecting,
 * streaming, waiting on client-side tool responses, or already in a call.
 *
 * A draft counts whatever its `status` says. It has no socket, so a status
 * other than `'draft'` carries no information about it, and one case is
 * common: `disconnect()` leaves a draft with `status: 'disconnected'`, and
 * in development React StrictMode runs the provider's unmount clean-up
 * (which calls `disconnect()`) right after the first mount.
 */
export function chatCanStartVoiceCall(
  chat: Pick<CurrentContextStore, 'status' | 'contextId' | 'isDraft' | 'creating'>
): boolean {
  if (chat.creating) return false;
  if (chat.contextId) {
    // 'disconnected' / 'error' are allowed on purpose: a call does not need
    // the `/ws` socket, and hanging up reconnects it.
    return (
      chat.status === 'connected' ||
      chat.status === 'disconnected' ||
      chat.status === 'error'
    );
  }
  return chat.isDraft;
}

/** Turn whatever `start()` tripped over into a sentence for the user. */
function describeStartFailure(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Microphone access was denied. Allow the microphone for this site in your browser, then try again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Connect one, then try again.';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'The microphone could not be started. It may be in use by another application.';
    default:
  }
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (raw === 'WebSocket connection failed') {
    return 'Could not reach the voice server. Check your connection, then try again.';
  }
  // JSONRPCPeer wraps a refusal from the server like this.
  const refusal = /^Error in response to [\w-]+: ([\s\S]+)$/.exec(raw);
  if (refusal) return `The voice call could not be started: ${refusal[1]}`;
  if (raw.startsWith('Timeout waiting for response')) {
    return 'The voice server did not answer in time. Please try again.';
  }
  return raw
    ? `The voice call could not be started: ${raw}`
    : 'The voice call could not be started.';
}

/**
 * The most useful text in an error from the proxy callbacks: the stores wrap
 * what the host's handler threw (`create_context callback failed`), and the
 * handler's own message says more.
 */
function reasonOf(err: unknown): string {
  if (err instanceof AjentifyError && err.cause instanceof Error && err.cause.message) {
    return err.cause.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Everything the store tracks about one call, from `start()` to teardown. */
interface Call {
  /** The chat-side handle (`_beginCall`). */
  handle: CallHandle;
  /** `'preparing'`: context + token. `'connecting'`: realtime `initialize()`. */
  phase: 'preparing' | 'connecting' | 'active';
  contextId: string | null;
  /** The context was created by this call (it started on a draft). */
  materialized: boolean;
  /** `/ws` was closed for this call (`handle.enter()` ran). */
  entered: boolean;
  /** The call got far enough that the server may hold turns we must reload. */
  dirty: boolean;
  /** `end()` was called while still `'preparing'`; unwind at the next step. */
  cancelled: boolean;
  realtime: RealtimeStore | null;
  /** The in-flight `initialize()` (never rejects; see `runCall`). */
  initializing: Promise<unknown> | null;
  cleanups: Array<() => void>;
  /** Resolves when `start()` is done with this call. */
  started: Promise<void>;
}

/**
 * The fifth store: one voice call at a time on the chat's current context.
 *
 * One driver at a time, by swapping sockets: while a call is up the chat's
 * `/ws` socket is closed (so the server's text runner releases the context)
 * and the voice socket feeds the same message list; on hang-up `/ws`
 * reconnects and the list is reloaded from the server.
 *
 * ```
 * start():  draft? create the context (no message)  →  mint token
 *           →  close /ws, chat status 'in_call'      →  realtime initialize
 * in call:  transcripts / tool rows / client-side tools → the chat's list
 *           sendMessage(text)                           → add_message
 * end():    realtime disconnect  →  /ws connect + get_context + hydrate
 * ```
 *
 * The call also ends, without the reload, as soon as a chat action takes
 * the context away (new chat, `switchTo`, `clear()`, `disconnect()`).
 */
export function createVoiceCallStore(
  options: VoiceCallStoreOptions
): StoreApi<VoiceCallStore> {
  const enabled = options.enabled === true;
  const baseUrl = options.url ?? deriveVoiceUrl(options.websocketUrl);
  const makeRealtimeStore =
    options.createRealtimeStore ?? createDefaultRealtimeStore;
  const isSupported = options.isSupported ?? isVoiceCallSupported;
  const chat = options.currentContextStore;
  const contexts = options.contextsStore;

  /** The call that owns the store (status `'connecting'` / `'active'`). */
  let current: Call | null = null;
  /** The teardown in flight (status `'ending'`). */
  let ending: Promise<void> | null = null;

  function report(message: string, cause?: unknown): void {
    if (!options.onError) return;
    const code = cause instanceof AjentifyError ? cause.code : 'transport';
    try {
      options.onError(new AjentifyError(message, code, cause));
    } catch {
      // A throwing host callback must not break the teardown.
    }
  }

  const store = createStore<VoiceCallStore>((set, get) => {
    /**
     * Let go of the realtime client. The shared core cannot abort an
     * in-flight `initialize()`: after `disconnect()` it may still open the
     * microphone or the peer connection. So until it settles, whatever it
     * creates is closed again at once.
     */
    function releaseRealtime(call: Call): void {
      for (const off of call.cleanups.splice(0)) {
        try {
          off();
        } catch {
          // ignore
        }
      }
      const realtime = call.realtime;
      if (!realtime) return;
      call.realtime = null;
      const hangUp = () => {
        try {
          realtime.getState().disconnect();
        } catch {
          // ignore
        }
      };
      hangUp();
      if (call.phase !== 'connecting' || !call.initializing) return;
      const stop = realtime.subscribe((s) => {
        if (s._ws || s._pc || s._localStream || s.isConnected) hangUp();
      });
      void call.initializing.then(() => {
        stop();
        hangUp();
      });
    }

    /** Reconnect `/ws`, keeping the list on screen. Never rejects. */
    async function reconnectText(contextId: string): Promise<void> {
      try {
        await chat.getState().connect(contextId);
      } catch {
        // connect() has already set status 'error' + `error` and called onError.
      }
    }

    /** Put the chat back in text mode after `call`. Never rejects. */
    async function restoreTextMode(call: Call): Promise<void> {
      const contextId = call.contextId;
      // Still a draft (the context was never created): nothing was closed.
      if (!contextId) return;
      const sameContext = () => chat.getState().contextId === contextId;
      if (!sameContext()) return;

      if (!call.entered) {
        // `/ws` was never closed. Only a context this call created has no
        // socket yet; otherwise the text chat was never interrupted.
        if (!call.materialized) return;
        await reconnectText(contextId);
      } else if (!call.dirty) {
        // Nothing reached the conversation (e.g. the microphone was
        // refused): the list on screen is still the truth.
        await reconnectText(contextId);
      } else {
        try {
          await openContextFromServer(
            { contexts, currentContext: chat },
            contextId,
            {
              // Still ours to restore: nothing else has taken the chat over.
              beforeConnect: () =>
                sameContext() && chat.getState().status === 'in_call',
              beforeHydrate: sameContext,
            }
          );
        } catch (err) {
          // `get_context` failed before `/ws` was touched: reconnect anyway
          // so the user is not left without a socket. The list keeps the
          // order the call produced.
          if (sameContext() && chat.getState().status === 'in_call') {
            const message =
              'The call ended, but the conversation could not be reloaded from the server.';
            set({ error: get().error ?? message });
            report(message, err);
            await reconnectText(contextId);
          }
        }
      }

      // We reconnected. `connect()` shows the typing indicator when the last
      // message on screen is the user's; after a call nobody is waiting for
      // a text reply unless the server says so (on_message_start).
      const s = chat.getState();
      if (sameContext() && s.status === 'streaming' && !s.pendingResponse) {
        chat.setState({ status: 'connected' });
      }
    }

    /**
     * End `call`: used by `end()`, by a failed `start()` and by a call that
     * dropped. With `failure` the reason is shown in `error` and sent to
     * `onError`. Resolves when the store is `'idle'` again.
     */
    function finish(
      call: Call,
      failure: { message: string; cause?: unknown } | null
    ): Promise<void> {
      if (current !== call) return ending ?? Promise.resolve();
      current = null;
      releaseRealtime(call);
      // From here the chat no longer routes anything to this call.
      call.handle.finish();
      set({
        status: 'ending',
        isMuted: false,
        ...(failure ? { error: failure.message } : {}),
      });
      if (failure) report(failure.message, failure.cause);

      const done: Promise<void> = restoreTextMode(call)
        .catch(() => {
          // restoreTextMode handles its own failures; this is a last resort.
        })
        .then(() => {
          if (ending !== done) return;
          ending = null;
          // A new call cannot have started while 'ending'.
          set({ status: 'idle' });
        });
      ending = done;
      return done;
    }

    /** The chat took the context away: tear down, do not touch the chat. */
    function interrupted(call: Call): void {
      if (current !== call) return;
      current = null;
      releaseRealtime(call);
      set({ status: 'idle', isMuted: false });
    }

    async function sendText(call: Call, text: string): Promise<void> {
      const realtime = call.realtime;
      if (current !== call || call.phase !== 'active' || !realtime) {
        throw new AjentifyError(
          'The voice call is not connected yet. Try again in a moment.',
          'transport'
        );
      }
      // Fire-and-forget, like `add_message` on `/ws`.
      await realtime.getState().send('add_message', { message: text }, false);
    }

    async function sendClientSideToolResponses(
      call: Call,
      responses: ClientSideToolResponse[]
    ): Promise<void> {
      const realtime = call.realtime;
      if (current !== call || !realtime) {
        throw new AjentifyError('The voice call has ended', 'transport');
      }
      await realtime
        .getState()
        .send('client_side_tool_responses', { tool_responses: responses }, false);
    }

    /** Feed the call's server events into the chat's message list. */
    function wireEvents(call: Call, realtime: RealtimeStore): void {
      // The core's event map does not list every server event
      // (`on_subagent_*`); its `on()` registers by method name regardless.
      const on = realtime.getState().on as unknown as (
        event: string,
        handler: (params: unknown) => void | Promise<void>
      ) => () => void;
      // `P` is the payload connect documents for the event; it is trusted
      // exactly as the `/ws` client trusts its frames.
      const listen = <P>(
        event: string,
        handler: (params: P) => void | Promise<void>
      ) => {
        call.cleanups.push(
          on(event, (params) => {
            if (call.realtime !== realtime) return;
            // The server has something for this conversation: reload it on hang-up.
            call.dirty = true;
            return handler((params ?? {}) as P);
          })
        );
      };
      const { handle } = call;
      listen<{ transcript?: string }>('on_user_transcript', (p) =>
        handle.appendTranscript('human', p.transcript ?? '')
      );
      listen<{ transcript?: string }>('on_agent_transcript', (p) =>
        handle.appendTranscript('ai', p.transcript ?? '')
      );
      listen<Parameters<CallHandle['toolCall']>[0]>('on_tool_call', (p) =>
        handle.toolCall(p)
      );
      listen<Parameters<CallHandle['toolResponse']>[0]>('on_tool_response', (p) =>
        handle.toolResponse(p)
      );
      listen<{ tool_calls?: ClientSideToolCall[] }>('on_client_side_tool_calls', (p) =>
        handle.clientSideToolCalls(p.tool_calls ?? [])
      );
      listen<Parameters<CallHandle['subagentEvent']>[0]>('on_subagent_event', (p) =>
        handle.subagentEvent(p)
      );
      listen<Parameters<CallHandle['subagentComplete']>[0]>('on_subagent_complete', (p) =>
        handle.subagentComplete(p)
      );
    }

    /**
     * Notice a call that ends by itself. The core calls `disconnect()` on
     * itself when its socket closes; a failed peer connection it does not
     * watch, so we do.
     */
    function watchForDrop(call: Call, realtime: RealtimeStore): void {
      call.cleanups.push(
        realtime.subscribe((s, prev) => {
          if (prev.isConnected && !s.isConnected) {
            void finish(call, { message: 'The voice call was disconnected.' });
          }
        })
      );
      const pc = realtime.getState()._pc;
      if (pc && typeof pc.addEventListener === 'function') {
        const onState = () => {
          if (pc.connectionState === 'failed') {
            void finish(call, { message: 'The voice connection was lost.' });
          }
        };
        pc.addEventListener('connectionstatechange', onState);
        call.cleanups.push(() =>
          pc.removeEventListener('connectionstatechange', onState)
        );
      }
    }

    /** The body of `start()`. Never rejects. */
    async function runCall(call: Call): Promise<void> {
      const { handle } = call;
      const wasDraft = !chat.getState().contextId;

      // 1. A draft becomes a real context, without a message being sent.
      let contextId: string;
      try {
        contextId = await handle.materializeDraft();
      } catch (err) {
        // Interrupted meanwhile (the chat moved on): nothing left to do.
        if (current !== call) return;
        // Creation failed: the chat is still the draft it was.
        await finish(call, {
          message: `The voice call could not be started: ${reasonOf(err)}`,
          cause: err,
        });
        return;
      }
      if (current !== call) return;
      call.contextId = contextId;
      call.materialized = wasDraft;
      if (call.cancelled) return finish(call, null);

      // 2. The same client token the chat mints for /ws.
      let token: string;
      try {
        token = await contexts.getState().generateAccessToken();
      } catch (err) {
        if (current !== call) return;
        await finish(call, {
          message: `The voice call could not be started: ${reasonOf(err)}`,
          cause: err,
        });
        return;
      }
      if (current !== call) return;
      if (call.cancelled) return finish(call, null);

      // 3. Swap sockets: /ws closes (messages and context id stay), the
      //    chat shows 'in_call', then the voice socket + WebRTC come up.
      handle.enter();
      call.entered = true;
      call.phase = 'connecting';
      const realtime = makeRealtimeStore({ tokenStreamingServerUrl: baseUrl });
      call.realtime = realtime;
      wireEvents(call, realtime);

      let failure: unknown;
      let failed = false;
      const initializing = realtime
        .getState()
        .initialize(contextId, token)
        .catch((err: unknown) => {
          failed = true;
          failure = err;
        });
      call.initializing = initializing;
      await initializing;

      // Ended or interrupted while connecting: whoever did that has already
      // released the realtime client and looks after the chat.
      if (current !== call) return;
      if (failed) {
        await finish(call, {
          message: describeStartFailure(failure),
          cause: failure,
        });
        return;
      }
      if (!realtime.getState().isConnected) {
        await finish(call, { message: 'The voice call could not be started.' });
        return;
      }

      // 4. The call is up.
      call.phase = 'active';
      call.dirty = true;
      watchForDrop(call, realtime);
      set({ status: 'active', isMuted: realtime.getState().isMuted });
    }

    return {
      enabled,
      status: 'idle',
      isMuted: false,
      error: null,

      start() {
        if (!enabled) return Promise.resolve();
        if (current || ending || get().status !== 'idle') {
          return Promise.resolve();
        }
        if (!chatCanStartVoiceCall(chat.getState())) return Promise.resolve();
        if (!isSupported()) {
          const message = 'Voice calls are not supported in this browser.';
          set({ error: message });
          report(message);
          return Promise.resolve();
        }

        const call: Call = {
          handle: undefined as unknown as CallHandle,
          phase: 'preparing',
          contextId: null,
          materialized: false,
          entered: false,
          dirty: false,
          cancelled: false,
          realtime: null,
          initializing: null,
          cleanups: [],
          started: Promise.resolve(),
        };
        current = call;
        set({ status: 'connecting', isMuted: false, error: null });
        call.handle = chat.getState()._beginCall({
          sendText: (text) => sendText(call, text),
          sendClientSideToolResponses: (responses) =>
            sendClientSideToolResponses(call, responses),
          onInterrupted: () => interrupted(call),
        });
        call.started = runCall(call).catch((err: unknown) => {
          // runCall handles its own failures; this is a last resort so the
          // user is never left in 'connecting'.
          return finish(call, {
            message: 'The voice call could not be started.',
            cause: err,
          });
        });
        return call.started;
      },

      end() {
        const call = current;
        if (!call) return ending ?? Promise.resolve();
        if (call.phase === 'preparing') {
          // The context / token request cannot be aborted: let `start()`
          // reach its next step, where it unwinds and restores text mode.
          call.cancelled = true;
          set({ status: 'ending' });
          return call.started;
        }
        return finish(call, null);
      },

      toggleMute() {
        const call = current;
        if (!call || call.phase !== 'active' || !call.realtime) return;
        call.realtime.getState().toggleMute();
        set({ isMuted: call.realtime.getState().isMuted });
      },

      isSupported,
    };
  });

  return store;
}

let disabledStore: StoreApi<VoiceCallStore> | null = null;

/**
 * The `voiceCall` store of a stores bundle. A bundle assembled by hand from
 * the individual `create*Store` factories (possible since before 0.11) has
 * none: it gets a shared, permanently disabled store, so the hooks and the
 * bundled UI behave exactly as with voice turned off.
 */
export function voiceCallStoreOf(stores: {
  voiceCall?: StoreApi<VoiceCallStore>;
}): StoreApi<VoiceCallStore> {
  if (stores.voiceCall) return stores.voiceCall;
  if (!disabledStore) {
    disabledStore = createStore<VoiceCallStore>(() => ({
      enabled: false,
      status: 'idle',
      isMuted: false,
      error: null,
      start: () => Promise.resolve(),
      end: () => Promise.resolve(),
      toggleMute: () => {},
      isSupported: () => false,
    }));
  }
  return disabledStore;
}
