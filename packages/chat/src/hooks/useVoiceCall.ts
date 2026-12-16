'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import type { VoiceCallStatus } from '../types';
import { chatCanStartVoiceCall, voiceCallStoreOf } from '../stores/voiceCallStore';
import { useAjentifyStores } from './useAjentify';

export interface UseVoiceCallResult {
  /**
   * Whether the host turned voice on (`voice: { enabled: true }` on the
   * provider). `false` means: do not show any call UI. Fixed for the life of
   * the provider, and the same on the server and in the browser.
   */
  enabled: boolean;
  /**
   * Whether this browser can make a call (`RTCPeerConnection` and
   * `navigator.mediaDevices`; the latter needs https or localhost). It says
   * nothing about `enabled`. Always `false` during server rendering and
   * hydration, then the real answer.
   */
  supported: boolean;
  /**
   * `true` when `start()` would start a call right now: `enabled`,
   * `supported`, no call running or being torn down, and the chat is a new
   * chat or an idle conversation (not connecting, streaming or waiting on
   * client-side tools). With `enabled` and `supported` both `true`, a
   * `false` here means "not right now".
   *
   * It is `false` during a call: render the in-call controls from `status`,
   * and use `available` only to enable the "start call" button. Always
   * `false` on the server and when voice is not enabled.
   */
  available: boolean;
  /** `'idle'` → `'connecting'` → `'active'` → `'ending'` → `'idle'`. */
  status: VoiceCallStatus;
  /** Whether the microphone is muted (only meaningful while `'active'`). */
  isMuted: boolean;
  /**
   * Why the last call could not start or ended by itself, as a sentence for
   * the user (e.g. the microphone was refused). `null` otherwise; reset by
   * the next `start()`.
   */
  error: string | null;
  /**
   * Start a voice call on the current conversation (a draft is turned into
   * a real conversation first, without sending a message). The browser asks
   * for the microphone. Resolves once the call is `'active'` or has failed;
   * never rejects. No-op when `available` is `false`.
   */
  start: () => Promise<void>;
  /**
   * Hang up and go back to text chat on the same conversation (the message
   * list is reloaded from the server). Resolves when `status` is `'idle'`.
   */
  end: () => Promise<void>;
  /** Mute / unmute the microphone during a call. */
  toggleMute: () => void;
}

const subscribeNever = () => () => {};
const notOnServer = () => false;

/**
 * Voice calls on the chat's current conversation (0.11). While a call is up,
 * its transcripts and tool calls land in `useChat().messages`, and
 * `useChat().send(text)` goes to the agent on the call.
 *
 * Safe to call when voice is not enabled and during server rendering: it
 * then returns `available: false`, `status: 'idle'` and no-op actions.
 * `enabled` and `supported` say why `available` is `false`.
 */
export function useVoiceCall(): UseVoiceCallResult {
  const stores = useAjentifyStores();
  const voiceCall = voiceCallStoreOf(stores);

  const enabled = useStore(voiceCall, (s) => s.enabled);
  const status = useStore(voiceCall, (s) => s.status);
  const isMuted = useStore(voiceCall, (s) => s.isMuted);
  const error = useStore(voiceCall, (s) => s.error);
  const chatReady = useStore(stores.currentContext, chatCanStartVoiceCall);
  // Read on the client only (and after hydration), so server and first
  // client render agree.
  const supported = useSyncExternalStore(
    subscribeNever,
    voiceCall.getState().isSupported,
    notOnServer
  );

  const start = useCallback(() => voiceCall.getState().start(), [voiceCall]);
  const end = useCallback(() => voiceCall.getState().end(), [voiceCall]);
  const toggleMute = useCallback(
    () => voiceCall.getState().toggleMute(),
    [voiceCall]
  );

  return {
    enabled,
    supported,
    available: enabled && supported && status === 'idle' && chatReady,
    status,
    isMuted,
    error,
    start,
    end,
    toggleMute,
  };
}
