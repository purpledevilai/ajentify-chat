import {
  createCurrentContextStore,
  type CurrentContextStoreOptions,
} from './currentContextStore';
import {
  createContextsStore,
  type ContextsStoreOptions,
} from './contextsStore';
import {
  createClientSideToolsStore,
  type OnToolCallCallback,
} from './clientSideToolsStore';
import { createPanelStore } from './panelStore';
import {
  createVoiceCallStore,
  type VoiceCallStoreOptions,
} from './voiceCallStore';
import type { AjentifyStores } from './types';
import type { AjentifyProxyHandler, AjentifyVoiceConfig } from '../types';

export type { OnToolCallCallback };

export interface CreateStoresOptions {
  /** Single handler forwarding every backend request through the proxy. */
  onAjentifyProxyRequest: AjentifyProxyHandler;
  websocketUrl?: string;
  storage?: ContextsStoreOptions['storage'];
  storageKey?: string;
  WebSocketImpl?: typeof WebSocket;
  reconnect?: CurrentContextStoreOptions['reconnect'];
  requestTimeoutMs?: CurrentContextStoreOptions['requestTimeoutMs'];
  /**
   * @deprecated Since 0.6.0 the (formerly beta) streaming protocol is the only
   * protocol; this option is accepted and ignored.
   */
  beta?: boolean;
  onEvents?: CurrentContextStoreOptions['onEvents'];
  onError?: CurrentContextStoreOptions['onError'];
  agentSpeaksFirst?: CurrentContextStoreOptions['agentSpeaksFirst'];
  /** Analytics hook: fired for every client-side tool dispatch. */
  onToolCall?: OnToolCallCallback;
  /** Initial open/closed state for the panel store. Defaults to false. */
  panelDefaultOpen?: boolean;
  /**
   * Voice calls (0.11). Off unless `enabled` is `true`. `url` defaults to
   * `websocketUrl` without its trailing `/ws`. `createRealtimeStore` and
   * `isSupported` replace the realtime client and the browser capability
   * check (tests).
   */
  voice?: AjentifyVoiceConfig &
    Pick<VoiceCallStoreOptions, 'createRealtimeStore' | 'isSupported'>;
}

/**
 * Build the five stores for a single Provider instance. The stores
 * reference each other internally (current → contexts for tokens, current →
 * clientSideTools for tool dispatch, voiceCall → current for the message
 * list and → contexts for tokens).
 */
export function createStores(options: CreateStoresOptions): AjentifyStores {
  const contexts = createContextsStore({
    onProxy: options.onAjentifyProxyRequest,
    storage: options.storage,
    storageKey: options.storageKey,
  });
  const clientSideTools = createClientSideToolsStore({
    onToolCall: options.onToolCall,
  });
  const currentContext = createCurrentContextStore({
    websocketUrl: options.websocketUrl,
    contextsStore: contexts,
    clientSideToolsStore: clientSideTools,
    WebSocketImpl: options.WebSocketImpl,
    reconnect: options.reconnect,
    requestTimeoutMs: options.requestTimeoutMs,
    onEvents: options.onEvents,
    onError: options.onError,
    agentSpeaksFirst: options.agentSpeaksFirst,
  });
  const panel = createPanelStore(options.panelDefaultOpen);
  const voiceCall = createVoiceCallStore({
    enabled: options.voice?.enabled,
    url: options.voice?.url,
    websocketUrl: options.websocketUrl,
    currentContextStore: currentContext,
    contextsStore: contexts,
    onError: options.onError,
    createRealtimeStore: options.voice?.createRealtimeStore,
    isSupported: options.voice?.isSupported,
  });
  return { currentContext, contexts, clientSideTools, panel, voiceCall };
}
