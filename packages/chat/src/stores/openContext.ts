import type { StoreApi } from 'zustand';
import { contextUsageFromContext } from '../lib/contextUsage';
import type { ContextsStore } from './contextsStore';
import type { CurrentContextStore } from './currentContextStore';

export interface OpenContextGuards {
  /**
   * Checked once `get_context` has resolved, before the `/ws` connection is
   * started. Return `false` to stop there (nothing has been changed yet).
   */
  beforeConnect?: () => boolean;
  /**
   * Checked once the `/ws` connection is up, before the message list is
   * replaced. Return `false` to keep the list as it is.
   */
  beforeHydrate?: () => boolean;
}

/**
 * Open an existing context from the server: load it (`get_context`), connect
 * `/ws` to it, replace the message list with the server's messages and seed
 * usage from the REST context. After it resolves `true` the chat is in the
 * state "this conversation was opened from history".
 *
 * Shared by `useContextHistory().switchTo` and by the `voiceCall` store when
 * a call ends, so the two cannot drift apart. The caller decides what is on
 * screen while this runs (`switchTo` clears the list first; a call that is
 * ending keeps it).
 *
 * Rejects when `get_context` or the connection fails. Resolves `false` when
 * a guard stopped it.
 */
export async function openContextFromServer(
  stores: {
    contexts: StoreApi<ContextsStore>;
    currentContext: StoreApi<CurrentContextStore>;
  },
  contextId: string,
  guards: OpenContextGuards = {}
): Promise<boolean> {
  const ctx = await stores.contexts.getState().loadContext(contextId);
  if (guards.beforeConnect && !guards.beforeConnect()) return false;
  stores.contexts
    .getState()
    .setCurrentContext(contextId, null, ctx.client_id ?? null);
  const hydrated = ctx.messages ?? [];
  // Connect first, hydrate after: `connect()` reads the list on screen to
  // decide whether the user is waiting for a reply.
  await stores.currentContext.getState().connect(contextId, undefined);
  if (guards.beforeHydrate && !guards.beforeHydrate()) return false;
  stores.currentContext.getState().hydrateMessages(hydrated);
  // Seed usage from the REST context (after hydrateMessages, which
  // resets it). The next on_context_usage frame replaces it.
  stores.currentContext.setState({ usage: contextUsageFromContext(ctx) });
  return true;
}
