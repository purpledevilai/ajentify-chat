/**
 * A fake of the shared realtime client (`./realtimeStore`) for tests, in the
 * spirit of `ws/MockWebSocket.ts`: no microphone, no WebRTC, no socket. It
 * has the same store shape, so it can be passed to the `voiceCall` store
 * through its `createRealtimeStore` factory option, and it lets a test play
 * the server (`emit`), the browser (`nextInitialize`) and a broken line
 * (`drop`, `failPeerConnection`).
 */
import { createStore } from 'zustand/vanilla';
import type {
  CreateRealtimeStoreOptions,
  RealtimeSessionState,
  RealtimeStore,
} from './realtimeStore';

type Handler = (params: Record<string, unknown>) => void | Promise<void>;

class FakePeerConnection extends EventTarget {
  connectionState = 'connected';
  close(): void {}
}

export interface FakeRealtimeInstance {
  store: RealtimeStore;
  /** What the factory was called with (`tokenStreamingServerUrl`). */
  options: CreateRealtimeStoreOptions;
  initializeCalls: Array<{ contextId: string; accessToken: string }>;
  disconnectCalls: number;
  /** Every `send(method, params)` that went out, in order. */
  sent: Array<{ method: string; params: Record<string, unknown> }>;
  /** Deliver a server notification to the registered handlers (awaits them). */
  emit: (event: string, params: Record<string, unknown>) => Promise<void>;
  /** The core noticing that its socket closed: it disconnects itself. */
  drop: () => void;
  /** The peer connection going to `failed` (the core does not react to it). */
  failPeerConnection: () => void;
  /** Settle an `initialize()` started in `'manual'` mode. */
  resolveInitialize: () => void;
  rejectInitialize: (err: unknown) => void;
}

export interface FakeRealtime {
  factory: (options: CreateRealtimeStoreOptions) => RealtimeStore;
  /** One per call the store under test started, in order. */
  instances: FakeRealtimeInstance[];
  last: () => FakeRealtimeInstance;
  /**
   * How `initialize()` ends on instances created from now on: `'ok'`
   * (connected at once, the default), `{ reject }` (throws like the core
   * does, e.g. a refused microphone) or `'manual'` (stays connecting until
   * the test calls `resolveInitialize` / `rejectInitialize`).
   */
  nextInitialize: 'ok' | 'manual' | { reject: unknown };
}

export function createFakeRealtime(): FakeRealtime {
  const fake: FakeRealtime = {
    instances: [],
    nextInitialize: 'ok',
    last: () => {
      const instance = fake.instances[fake.instances.length - 1];
      if (!instance) throw new Error('no realtime store was created');
      return instance;
    },
    factory: (options) => {
      const mode = fake.nextInitialize;
      const handlers = new Map<string, Set<Handler>>();
      let settle: { resolve: () => void; reject: (err: unknown) => void } | null =
        null;

      const store: RealtimeStore = createStore<RealtimeSessionState>((set, get) => ({
        isConnecting: false,
        isConnected: false,
        isMuted: false,
        messages: [],

        initialize: async (contextId, accessToken) => {
          instance.initializeCalls.push({ contextId, accessToken });
          set({ isConnecting: true, isConnected: false, messages: [] });
          try {
            if (mode === 'manual') {
              await new Promise<void>((resolve, reject) => {
                settle = { resolve, reject };
              });
            } else if (mode !== 'ok') {
              throw mode.reject;
            }
          } catch (err) {
            // Same as the core: clean up, then rethrow.
            set({ isConnecting: false });
            get().disconnect();
            throw err;
          }
          set({
            isConnecting: false,
            isConnected: true,
            _pc: new FakePeerConnection() as unknown as RTCPeerConnection,
          });
        },

        disconnect: () => {
          instance.disconnectCalls += 1;
          get()._localStream?.getTracks().forEach((t) => t.stop());
          set({
            isConnecting: false,
            isConnected: false,
            isMuted: false,
            messages: [],
            _ws: undefined,
            _rpc: undefined,
            _pc: undefined,
            _localStream: undefined,
          });
        },

        toggleMute: () => set({ isMuted: !get().isMuted }),

        on: (event, handler) => {
          let subscribers = handlers.get(event);
          if (!subscribers) {
            subscribers = new Set();
            handlers.set(event, subscribers);
          }
          subscribers.add(handler as Handler);
          return () => {
            handlers.get(event)?.delete(handler as Handler);
          };
        },

        off: (event, handler) => {
          handlers.get(event)?.delete(handler as Handler);
        },

        send: async (method, params) => {
          if (!get().isConnected) {
            throw new Error(`[realtimeStore] Cannot send '${method}': not connected.`);
          }
          instance.sent.push({ method, params: params as Record<string, unknown> });
        },
      }));

      const instance: FakeRealtimeInstance = {
        store,
        options,
        initializeCalls: [],
        disconnectCalls: 0,
        sent: [],
        emit: async (event, params) => {
          // Like JSONRPCPeer: every subscriber runs; a throwing one is logged.
          await Promise.allSettled(
            Array.from(handlers.get(event) ?? []).map((h) =>
              Promise.resolve().then(() => h(params))
            )
          );
        },
        drop: () => store.getState().disconnect(),
        failPeerConnection: () => {
          const pc = store.getState()._pc as unknown as FakePeerConnection | undefined;
          if (!pc) throw new Error('no peer connection');
          pc.connectionState = 'failed';
          pc.dispatchEvent(new Event('connectionstatechange'));
        },
        resolveInitialize: () => settle?.resolve(),
        rejectInitialize: (err) => settle?.reject(err),
      };
      fake.instances.push(instance);
      return store;
    },
  };
  return fake;
}
