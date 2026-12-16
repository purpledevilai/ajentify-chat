'use client';

import * as React from 'react';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { useChat } from '../hooks/useChat';
import { useAjentifyStores } from '../hooks/useAjentify';
import { useContextHistory } from '../hooks/useContextHistory';
import { useVoiceCall } from '../hooks/useVoiceCall';
import { voiceCallStoreOf } from '../stores/voiceCallStore';
import { cn } from '../lib/utils';
import { ChatHeader, type ChatHeaderClassNames } from './ChatHeader';
import { ChatMessages, type ChatMessagesClassNames } from './ChatMessages';
import { ChatInput, type ChatInputClassNames } from './ChatInput';
import { ChatHistory, type ChatHistoryClassNames } from './ChatHistory';
import { ContextUsageIndicator } from './ContextUsageIndicator';
import { Button } from './primitives/Button';

export interface ChatViewClassNames {
  root?: string;
  body?: string;
  empty?: string;
  inputDock?: string;
  /** The context-usage caption row under the composer (only rendered when `usage` is enabled). */
  usage?: string;
  /** The floating error toast shown when something goes wrong. */
  toast?: string;
  header?: ChatHeaderClassNames;
  messages?: ChatMessagesClassNames;
  input?: ChatInputClassNames;
  history?: ChatHistoryClassNames;
}

export interface ChatViewProps {
  classNames?: ChatViewClassNames;
  /** Show the new/history/close buttons in the header. Defaults to true. */
  showHeader?: boolean;
  /** Called when the chat header's close button is clicked. */
  onClose?: () => void;
  /** Title override for the header. */
  title?: React.ReactNode;
  /**
   * Custom recovery UI shown when an upstream `create_context` failed and
   * there is no current context to render. Defaults to a "Couldn't start a
   * new chat — Try again" affordance.
   */
  emptyState?: React.ReactNode;
  /**
   * Forwarded to `<ChatMessages />`. Customizes the placeholder shown while
   * waiting for the agent's first token (e.g. `'Thinking…'`, `'Working…'`,
   * a node, or `null` to hide).
   */
  waitingIndicator?: React.ReactNode | null;
  /**
   * Forwarded to `<ChatMessages />`. Centered hero rendered while the chat
   * is in the `'draft'` state. Pass a string to swap the headline (great
   * place to inject the user's name) or a `ReactNode` to fully control the
   * layout. Defaults to `'Hello! How can I help?'`. Pass `null` to hide.
   */
  newChatView?: React.ReactNode | null;
  /**
   * Optional starter prompts shown under the new-chat hero. Clicking one
   * sends it immediately, materializing the draft and starting the chat.
   * Forwarded to `<ChatMessages suggestedPrompts={...} />`.
   */
  suggestedPrompts?: string[];
  /**
   * Disable the inline "Running `tool_name`…" indicator on pending
   * client-side tool calls. Defaults to `false` (indicator enabled).
   */
  hideToolRunningIndicator?: boolean;
  /**
   * Forwarded to `<ChatInput />`. Placeholder shown in the textarea.
   * Defaults to `'Ask anything…'`.
   */
  inputPlaceholder?: string;
  /**
   * How long (in ms) an error toast stays visible before auto-dismissing.
   * Defaults to `8000` (8 seconds). Set to `0` to disable auto-dismiss.
   */
  toastDurationMs?: number;
  /**
   * Show the context-usage caption (`<ContextUsageIndicator />`) under the
   * composer: how full the model's context window is and what the
   * conversation has cost so far. **Off by default** — cost is
   * operator-facing, so nothing is shown unless you ask for it.
   *
   *  - `false` / omitted: nothing is rendered.
   *  - `true`: both the context percentage and the cost.
   *  - `{ percentage?: boolean; cost?: boolean }`: only the parts set to
   *    `true` (an omitted key is off, so `{ percentage: true }` never shows
   *    cost).
   *
   * The row only appears once there is data (`useChat().usage`).
   */
  usage?: boolean | { percentage?: boolean; cost?: boolean };
  /**
   * Start a voice call as soon as the view has mounted and the chat is
   * ready (a new chat or an idle conversation), e.g. for a "Call" button
   * that opens the chat. At most one call is started per mount: hanging up,
   * or a call that fails, does not start another. Does nothing unless the
   * provider has `voice: { enabled: true }`. Defaults to `false`.
   *
   * With `agentSpeaksFirst: true` on the provider, the new chat this view
   * makes on mount is then a plain draft: the context is created by the
   * call and the agent greets aloud, instead of the view first connecting
   * the text socket for a written greeting. (When voice is not enabled or
   * the browser cannot make calls, the written greeting happens as usual.)
   */
  autoStartCall?: boolean;
}

/**
 * A complete chat experience that fills its parent. Compose the lower-level
 * components (ChatHeader, ChatMessages, ChatInput) if you need more control.
 *
 * On mount (and any time `hasContext` flips back to `false`, e.g. after the
 * active context is deleted) the view auto-calls `startNewContext()` so the
 * user lands on a ready-to-type chat. The provider's `agentSpeaksFirst`
 * config decides what that means:
 *  - `false` (default): a local `'draft'` state — no backend call until the
 *    first `sendMessage()`.
 *  - `true`: an eager `create_context` + WebSocket connect so the agent can
 *    stream its greeting.
 *
 * If the eager call fails, the view falls back to the `emptyState` slot
 * (default: a "Couldn't start a new chat — Try again" affordance) and does
 * not auto-retry.
 *
 * Voice calls (only with `voice: { enabled: true }` on the provider): the
 * composer carries the call controls, a call that fails or drops shows up
 * as an error toast, and the view hangs up when it unmounts, so a call is
 * never left running without visible controls.
 */
export function ChatView({
  classNames,
  showHeader = true,
  onClose,
  title,
  emptyState,
  waitingIndicator,
  newChatView,
  suggestedPrompts,
  hideToolRunningIndicator,
  inputPlaceholder,
  toastDurationMs = 8000,
  usage = false,
  autoStartCall = false,
}: ChatViewProps): JSX.Element {
  const { hasContext, status } = useChat();
  const { createNew } = useContextHistory();
  const voice = useVoiceCall();
  // Opt-in only: `true` enables both parts, the object form enables exactly
  // the parts explicitly set to `true`.
  const usageParts = typeof usage === 'object' && usage !== null ? usage : null;
  const showUsagePercentage = usage === true || usageParts?.percentage === true;
  const showUsageCost = usage === true || usageParts?.cost === true;
  const [showingHistory, setShowingHistory] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const autoStartFailedRef = React.useRef(false);
  if (hasContext && autoStartFailedRef.current) {
    autoStartFailedRef.current = false;
  }

  // --- Error toast state ---
  const stores = useAjentifyStores();
  const [toasts, setToasts] = React.useState<
    { id: number; message: string }[]
  >([]);
  const nextIdRef = React.useRef(0);

  const pushToast = React.useCallback(
    (message: string) => {
      const id = nextIdRef.current++;
      setToasts((prev) => [...prev, { id, message }]);
      if (toastDurationMs > 0) {
        setTimeout(() => {
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, toastDurationMs);
      }
    },
    [toastDurationMs],
  );

  const dismissToast = React.useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Subscribe to the store's `error` field. Every time it transitions from
  // null → non-null we push a toast. This catches errors regardless of how
  // quickly the state machine clears/re-drafts afterwards.
  React.useEffect(() => {
    let prevError: string | null = stores.currentContext.getState().error;
    const unsub = stores.currentContext.subscribe((state) => {
      if (state.error && state.error !== prevError) {
        pushToast(state.error);
      }
      prevError = state.error;
    });
    return unsub;
  }, [stores, pushToast]);

  // Also catch createError from the contexts store (covers cases where the
  // current-context store's error is cleared before we see it).
  React.useEffect(() => {
    let prevError: string | null = stores.contexts.getState().createError;
    const unsub = stores.contexts.subscribe((state) => {
      if (state.createError && state.createError !== prevError) {
        pushToast(state.createError);
      }
      prevError = state.createError;
    });
    return unsub;
  }, [stores, pushToast]);

  // A voice call that could not start, or ended by itself, is reported the
  // same way (the voiceCall store keeps the reason in `error`).
  React.useEffect(() => {
    const voiceCall = voiceCallStoreOf(stores);
    let prevError: string | null = voiceCall.getState().error;
    const unsub = voiceCall.subscribe((state) => {
      if (state.error && state.error !== prevError) {
        pushToast(state.error);
      }
      prevError = state.error;
    });
    return unsub;
  }, [stores, pushToast]);

  // `autoStartCall`: one call per mount, once the chat can take it.
  const autoStartedRef = React.useRef(false);
  const { available: callAvailable, start: startCall } = voice;
  React.useEffect(() => {
    if (!autoStartCall || autoStartedRef.current || !callAvailable) return;
    autoStartedRef.current = true;
    void startCall();
  }, [autoStartCall, callAvailable, startCall]);

  // Hang up when the view goes away: the call controls live in this view.
  // Deferred by a microtask so React StrictMode's unmount → remount of
  // effects in development does not end a call that was just started.
  const mountedRef = React.useRef(false);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const voiceCall = voiceCallStoreOf(stores);
      queueMicrotask(() => {
        if (mountedRef.current) return;
        if (voiceCall.getState().status !== 'idle') {
          void voiceCall.getState().end();
        }
      });
    };
  }, [stores]);

  React.useEffect(() => {
    if (hasContext || creating) return;
    if (autoStartFailedRef.current) return;
    setCreating(true);
    // Opening straight into a call (`autoStartCall`, not fired yet, and a
    // call is possible here): stage a plain draft even for an agent that
    // speaks first. The call creates the context and the agent greets
    // aloud; an eager create + `/ws` connect would produce a written
    // greeting first and hold the call back until that turn is over.
    const voiceCall = voiceCallStoreOf(stores).getState();
    const callFirst =
      autoStartCall &&
      !autoStartedRef.current &&
      voiceCall.enabled &&
      voiceCall.isSupported();
    const starting = callFirst
      ? stores.currentContext.getState().startNewContext(undefined, { eager: false })
      : createNew();
    starting
      .catch(() => {
        autoStartFailedRef.current = true;
      })
      .finally(() => setCreating(false));
  }, [hasContext, creating, createNew, autoStartCall, stores]);

  const onStartChat = React.useCallback(async () => {
    autoStartFailedRef.current = false;
    setCreating(true);
    try {
      await createNew();
    } catch {
      autoStartFailedRef.current = true;
    } finally {
      setCreating(false);
    }
  }, [createNew]);

  return (
    <div className={cn('aj-root', 'aj-view', classNames?.root)}>
      {showHeader ? (
        <ChatHeader
          title={title}
          onClose={onClose}
          onShowHistory={() => setShowingHistory(true)}
          onNewChat={() => {
            setShowingHistory(false);
            void createNew();
          }}
          classNames={classNames?.header}
        />
      ) : null}

      <div className={cn('aj-view-body', classNames?.body)}>
        {/* Error toasts — float above whatever view is showing */}
        {toasts.length > 0 ? (
          <div className="aj-toast-container">
            {toasts.map((t) => (
              <div
                key={t.id}
                className={cn('aj-toast', classNames?.toast)}
                role="alert"
              >
                <AlertCircle className="aj-toast-icon" aria-hidden />
                <p className="aj-toast-text">{t.message}</p>
                <button
                  type="button"
                  className="aj-toast-dismiss"
                  onClick={() => dismissToast(t.id)}
                  aria-label="Dismiss"
                >
                  <X aria-hidden />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {showingHistory ? (
          <ChatHistory
            onBack={() => setShowingHistory(false)}
            classNames={classNames?.history}
          />
        ) : !hasContext ? (
          <div className={cn('aj-view-empty', classNames?.empty)}>
            {emptyState ?? (
              <>
                <p style={{ margin: 0 }}>
                  {autoStartFailedRef.current
                    ? "Couldn't start a new chat."
                    : 'Starting a new chat…'}
                </p>
                {autoStartFailedRef.current ? (
                  <Button
                    onClick={() => void onStartChat()}
                    disabled={creating || status === 'connecting'}
                  >
                    {creating || status === 'connecting' ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                        <Loader2 className="aj-spin" style={{ width: '0.875rem', height: '0.875rem' }} />
                        Retrying…
                      </span>
                    ) : (
                      'Try again'
                    )}
                  </Button>
                ) : (
                  <Loader2 className="aj-spin" style={{ width: '1rem', height: '1rem' }} />
                )}
              </>
            )}
          </div>
        ) : (
          <ChatMessages
            classNames={classNames?.messages}
            waitingIndicator={waitingIndicator}
            newChatView={newChatView}
            suggestedPrompts={suggestedPrompts}
            hideToolRunningIndicator={hideToolRunningIndicator}
          />
        )}
      </div>

      {/* The composer stays up under the history list while a voice call is
          running: it carries the mute and hang-up controls. */}
      {(!showingHistory || voice.status !== 'idle') && hasContext ? (
        <div className={cn('aj-input-dock', classNames?.inputDock)}>
          <ChatInput
            classNames={classNames?.input}
            placeholder={inputPlaceholder}
          />
          {showUsagePercentage || showUsageCost ? (
            <ContextUsageIndicator
              percentage={showUsagePercentage}
              cost={showUsageCost}
              className={cn('aj-input-dock-usage', classNames?.usage)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
