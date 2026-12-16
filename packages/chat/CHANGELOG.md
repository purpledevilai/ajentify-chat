# Changelog

## 0.11.0 — voice calls inside the chat

Additive and **off by default**. With `voice: { enabled: true }` on the
provider, the chat becomes a text-or-voice interface: a call button in the
message bar starts a voice call on the current conversation, the call's
transcripts and tool calls land in the same message list, the user can keep
typing, and hanging up returns to text chat on the same conversation. A host
that does not turn it on sees and connects nothing new.

> Needs a connect server that accepts a voice call on a text conversation and
> the `add_message` method on `/ws-realtime` (typed messages during a call).
> Voice is billed at the voice model's audio rates, well above text. The voice
> model is chosen per agent in the agent builder and defaults to a platform
> voice model.

### How a call works

One driver at a time, by swapping sockets. `start()`:

1. on a draft, creates the context without sending a message (same
   `create_context` request the first send would use);
2. mints the client token (`generate_access_token`);
3. closes the chat's `/ws` socket, keeping the message list and the context
   id, and sets the chat `status` to the new value `'in_call'`;
4. opens the voice socket (`<base>/ws-realtime`) and the WebRTC audio session.

During the call `on_user_transcript` / `on_agent_transcript` append text
messages, `on_tool_call` / `on_tool_response` append and complete tool rows
(de-duplicated by tool call id, as on `/ws`), `on_client_side_tool_calls` runs
through the `clientSideTools` store (page tools included) and is answered with
`client_side_tool_responses` on the voice socket, and `on_subagent_event` /
`on_subagent_complete` feed `subagentRuns`. `end()` disconnects the call,
reconnects `/ws` to the same context and reloads its messages from the server
(`get_context`), so the server's order wins.

### Config

- **`AjentifyConfig.voice?: { enabled?: boolean; url?: string }`**
  (`AjentifyVoiceConfig`). `enabled` defaults to `false`. `url` is the connect
  base URL of the voice socket (the SDK appends `/ws-realtime`); it defaults
  to `websocketUrl` without its trailing `/ws`, i.e.
  `wss://connect.ajentify.com` when neither is set.

### Hook + store

- **`useVoiceCall()`** →
  `{ enabled, supported, available, status, isMuted, error, start, end,
  toggleMute }` (`UseVoiceCallResult`). `status` is `'idle' | 'connecting' |
  'active' | 'ending'` (`VoiceCallStatus`). `enabled`: voice is turned on in
  the provider config. `supported`: this browser has `RTCPeerConnection` and
  `navigator.mediaDevices` (always `false` during server rendering and
  hydration). `available` is `true` only when `start()` would start a call
  right now: `enabled`, `supported`, no call running, and the chat a draft
  or an idle conversation; so with the first two `true`, `available: false`
  means "not right now". `start()` / `end()` never reject: failures land in
  `error` (a sentence for the user) and in `onError`. Safe during server
  rendering, when voice is not enabled, and under React StrictMode (a draft
  can take a call whatever its `status`: the provider's clean-up, which
  StrictMode runs once right after mount in development, leaves a new chat
  `'disconnected'`).
- **`stores.voiceCall`** — a fifth store on `AjentifyStores`
  (`VoiceCallStore`: `enabled`, `status`, `isMuted`, `error`, `start()`,
  `end()`, `toggleMute()`, `isSupported()`), built by the new
  **`createVoiceCallStore`** inside `createStores`. New
  `CreateStoresOptions.voice`.
- **`ConnectionStatus` gains `'in_call'`** (`useChat().status`,
  `currentContext.status`). Only ever set while a call is up.
- During a call **`useChat().send(text)`** / `currentContext.sendMessage`
  appends the human message and sends `add_message` on the voice socket (it
  rejects while the call is still connecting); `cancel()` resolves
  `{ success: false, cancelled: false }`; `isWaitingForResponse` is `false`
  from `start()` until the call is fully over.
- A call ends, without the reload, as soon as the conversation changes:
  `startNewContext()` / `createNew()`, `switchTo()`, `connect()`, `clear()` /
  `clearCurrent()`, `disconnect()`, provider unmount. `deleteContext()` of the
  current conversation hangs up first, then deletes. `startNewContext()` /
  `createNew()` are never a no-op during a call: their "already a fresh chat"
  shortcut only applies when no call is being set up or running.
- **`startNewContext(req?, options?)`** / **`createNew(req?, options?)`**:
  new optional second argument `{ eager?: boolean }`
  (`StartNewContextOptions`) that overrides the provider's `agentSpeaksFirst`
  for that one call. `{ eager: false }` stages a draft for an agent that
  speaks first, e.g. right before `useVoiceCall().start()`.
- A call that drops by itself (voice socket closed, peer connection failed)
  ends the same way as `end()`, with `error` set.

### UI (only with `voice.enabled`)

- **`<ChatInput />`**: a call button beside send (`aria-label="Start voice
  call"`, disabled when `available` is `false`). During a call a strip above
  the textarea shows "Connecting…" / "On call" / "Ending call…", a mute toggle
  and a hang-up button; the textarea and send keep working. New prop
  **`showVoiceControls?: boolean`** (default `true`) hides them on one input.
  New `classNames` keys: `callButton`, `callBar`, `callStatus`, `muteButton`,
  `endCallButton`.
- **`<ChatView autoStartCall />` / `<ChatPanel autoStartCall />`**: new prop
  `autoStartCall?: boolean` (default `false`). Starts one call per mount, once
  the chat is ready; never a second one on re-render, after a hang-up or after
  a failure. With `agentSpeaksFirst: true` the view then opens straight into
  the call: it stages a draft instead of creating the conversation and
  connecting `/ws` first, so the greeting is spoken on the call and not
  written beforehand (unless voice is not enabled or the browser cannot make
  calls, where the written greeting happens as usual).
- `<ChatView />` shows a call that failed or dropped in its error toast, and
  hangs up when it unmounts (closing a `<ChatPanel />` unmounts it).
- `<ChatMessages />`: an empty conversation shows "Starting the call…" / "You
  are on a call. Speak, or type below." during a call.
- New CSS classes `aj-input-call*` and one new token, **`--aj-success`**.

### Realtime client core

`src/stores/realtimeStore.ts`, `src/lib/JSONRPCPeer.ts` and `src/lib/uid.ts`
are byte-identical copies of the same files in `@ajentify/voice` (edit there
first, copy verbatim; `src/lib/sharedRealtimeCore.test.ts` fails when they
differ from an `ajentify-voice` checkout beside this repository or at
`AJENTIFY_VOICE_SRC`). They are internal: nothing from them is exported, and
the package has no dependency on `@ajentify/voice`.

### New types

`AjentifyVoiceConfig`, `VoiceCallStatus`, `UseVoiceCallResult`,
`VoiceCallStore`, `VoiceCallStoreOptions`, `StartNewContextOptions`.

### Notes for existing hosts

- Nothing changes at runtime unless you set `voice.enabled`.
- TypeScript: `ConnectionStatus` has a new member (`'in_call'`), so a `switch`
  over it that is checked for exhaustiveness needs a case; `AjentifyStores`
  has a new `voiceCall` key (a stores bundle assembled by hand without it
  still works with every hook and component: voice is simply off).
- `useContextHistory().switchTo` behaves as before; its load / connect /
  hydrate steps now live in one function shared with the end of a call.
- `CurrentContextStore` has a new member `_beginCall`, the seam the
  `voiceCall` store drives the chat through. It is internal and may change.
- Docs: the README Quickstart used helpers that were removed in 0.3
  (`createAjentifyEventClient`, `createAjentifyEventRouter`); it now shows the
  current `onAjentifyProxyRequest` function.

### Known limits

- During a call the user's transcript can appear after the agent's reply to
  it (each is shown when it completes); the reload at hang-up restores the
  server's order.
- No context-usage updates during a call (`on_context_usage` is a `/ws`
  frame); `usage` is re-seeded from the server at hang-up.
- A call started on a brand new chat shows the default header title until it
  ends: the agent's details arrive with the `/ws` connection.
- A second tab or device attached to the same conversation is not coordinated
  with the call.

## 0.10.0 — context usage

Additive. The SDK now tracks how full the model's context window is and what
the conversation has cost, and ships an **opt-in** indicator for it. Nothing
is shown unless the host asks: cost is operator-facing information and this
package runs inside end-user-facing chat widgets.

> Needs a connect server that sends `on_context_usage`. Older servers simply
> never send it; `usage` then only carries what the REST context had
> (`context_percentage` / `total_cost`), or stays `null`.

### New server → client frame (`TokenStreamingEvents`)

- **`on_context_usage { context_percentage, total_cost, invocation_cost }`** —
  sent once per turn in which the model ran, just before the turn's terminal
  frame (`on_turn_complete` / `on_client_side_tool_calls` / `on_cancelled` /
  `on_error`).
  - `context_percentage` (`number | null`): how full the context window is
    after the turn's last model call, 0–100 (can exceed 100). `null` = unknown.
  - `total_cost` (`number | null`): cumulative cost in USD of every LLM call
    made for the context, sub-agent contexts it spawned included. `null` =
    nothing recorded.
  - `invocation_cost` (`number`): cost in USD of this turn's own model calls.

### Store + hook

- **`currentContext.usage: ContextUsage | null`** (`null` = nothing known yet)
  and **`useChat().usage`**:
  `{ contextPercentage, totalCost, lastInvocationCost }`.
  - Every `on_context_usage` frame replaces it. A `null` `total_cost` in a
    frame keeps the total already known.
  - Seeded from the REST context when one is created (`create_context`) or
    switched to (`useContextHistory().switchTo` → `get_context`): if
    `context_percentage` or `total_cost` is a number, `usage` starts as
    `{ contextPercentage, totalCost, lastInvocationCost: null }`.
  - Reset to `null` wherever `subagentRuns` is: new chat / draft, switching
    context, `hydrateMessages()`, `connect(id, hydratedMessages)`, `clear()`.
    It survives `on_turn_complete`, `on_error`, `on_cancelled`, `disconnect()`
    and socket reconnects to the same context.
- `FilteredContext` / `CreateContextResponse`: `context_percentage` is now
  `number | null` and there is a new `total_cost?: number | null`.

### Opt-in UI

- **`<ChatView usage />` / `<ChatPanel usage />`** — new prop
  `usage?: boolean | { percentage?: boolean; cost?: boolean }`, **default
  `false`**. `true` shows both parts; the object form shows only the parts set
  to `true` (`{ percentage: true }` never shows cost). Renders a small
  right-aligned caption under the composer, inside the input dock, once there
  is data. New `classNames.usage` slot.
- **`<ContextUsageIndicator />`** (`@ajentify/chat/ui`) — the caption itself,
  for custom layouts. Props `{ percentage?: boolean; cost?: boolean;
  className?: string }` (both parts default to `true` here: rendering the
  component is the opt-in). A thin meter (`role="meter"`) plus `Context 42%`
  — warning style from 80%, danger from 95% — and the conversation's total
  cost (`$0.13`). Renders nothing when there is nothing to show.
- **`formatContextPercentage(n)`** / **`formatUsageCost(n)`** — the pure
  formatters the indicator uses, for hosts with their own UI. Whole-number
  percent with `<1%` below one; USD with two fraction digits, up to four below
  one cent. Both return `null` for an unknown value.
- New CSS classes `aj-usage*` and one new token, **`--aj-warning`** (the
  danger style uses `--aj-destructive`).

### New types

`ContextUsage`, `ContextUsageIndicatorProps`.

## 0.9.0 — `get_page_state` / `get_page_actions`

Additive. Two narrower page-read tools so an agent can re-read what is on
screen without re-sending the action menu every time (and vice versa) — a long
conversation that kept calling `get_page_data` could overflow the model's
context window.

- **`get_page_state`** (no arguments) → `{ "state": … }` — `PageData.data` only.
- **`get_page_actions`** (no arguments) → `{ "actions": … }` —
  `PageData.actions` only.
- Both are answered from the getter `useGetPageData` already registers —
  **the hook, `PageData` and your pages are unchanged**. With no getter mounted
  they return `{}` plus the same `_note` as `get_page_data` (not an error).
- Like `get_page_data`, both names are reserved: they never reach the
  `clientSideTools` handler, and `onToolCall` fires for them.
- `get_page_data` is unchanged and still returns `{ data, actions }` in one
  result. Recommended for new agents: attach `get_page_state` +
  `get_page_actions` instead.

> An agent only calls the new tools once they are attached to it; upgrading the
> package alone changes nothing for existing agents.

## 0.8.0 — `applyEdits`

Additive. Ships the platform-wide anchored **`edits`** contract so a client-side
tool can apply agent-authored edits to text the page owns.

- **`applyEdits(text, edits)`** → `{ text, summary }`; ordered, all-or-nothing
  `replace` / `insert_before` / `insert_after` / `delete` operations whose
  `target` / `anchor` must occur exactly once. Throws **`TextEditError`**
  (`code`: `empty_edits` | `invalid_edit` | `target_not_found` |
  `ambiguous_target`; `details`: `edit_index`, `match_count`, `contexts`).
- **`EDITS_SCHEMA`** (canonical JSON Schema of an `edits` parameter),
  `EDITS_FIELD_DESCRIPTION`, `EDIT_OPERATIONS`, `validateEdit`; types
  `EditOperation`, `EditSummary`.
- The implementation (`src/lib/textEdits.ts`) is byte-identical with
  `@ajentify/sdk` and `@ajentify/voice`, mirroring the API's `Lib/TextEdits.py`.

## 0.7.0 — Queued messages, sub-agent cards, cancel

UI + store support for the connect server's context-runner protocol
(`on_queued`, `on_cancelled`, `on_subagent_event`, `on_subagent_complete`)
and for the `create_context` / `send_context_message` agent tools. Fully
additive: no breaking changes, no new config required.

> Requires a connect server with the context runner (Phase 3+) for the new
> frames; older servers simply never send them and 0.7.0 behaves like 0.6.0.

### New server → client frames (`TokenStreamingEvents`)

- **`on_queued { item_id }`** — the message you just sent was accepted while a
  turn was already running (or another process held the context). The store
  flags the user's bubble (`TextMessage.queued` / `queuedItemId`), keeps
  `status: 'streaming'` through the current turn's `on_turn_complete`, and
  clears the flag on the next `on_message_start`. The default UI shows a
  small "Queued" caption under the bubble.
- **`on_cancelled { response_id }`** — terminal frame of a turn stopped with
  `stop_invocation`. The partial assistant bubble is marked
  `TextMessage.cancelled` ("Stopped" caption), tool calls still running get
  the server's `"cancelled by user"` output (`CANCELLED_TOOL_OUTPUT`) so the
  shimmer stops and hydrated history matches, and `status` returns to
  `'connected'`.
- **`on_subagent_event { parent_tool_call_id, child_context_id, event }`** /
  **`on_subagent_complete { …, status }`** — progress of a sub-agent the
  agent is awaiting. Collected into `currentContext.subagentRuns`, keyed by
  the parent `send_context_message` tool call id (`SubagentRun`: child
  context id, `running | complete | error | cancelled`, latest event, child
  tool calls with their state).

### Sub-agent cards

- **`deriveSubagentCard(toolCall, messages, subagentRuns)`** (+
  `deriveSubagentCards`, `findSubagentReply`, `isSubagentToolCall`,
  `isSubagentReplyToolCall`, `linkedSubagentReplyIds`) turn the tool-call
  history into a `SubagentCard` view-model. Pure and identical for live
  streams and `GET /context` hydration:
  - `send_context_message` with `await_response: true` → **awaiting card**:
    "running" from its acknowledgement until either the
    `send_context_message_response` tool call whose
    `original_tool_call_id` matches appears (its output becomes
    `replyText`, even when it lands in a later turn) or
    `on_subagent_complete` arrives. Shows the child's current tool name
    while live progress is available.
  - `send_context_message` with `await_response: false` → **sent chip**.
  - `create_context` → **"Created sub-agent context" chip** (`context_id`
    parsed from the tool output).
- **`<SubagentCard />`** (`@ajentify/chat/ui`) renders the model;
  `<ChatMessages />` wires it up automatically and hides the linked
  `_response` tool call. `<Message />` accepts a `subagentCard` prop for
  headless composition. New `classNames.message.subagent`,
  `queuedMarker`, `cancelledMarker` slots.

### Cancel

- **`currentContext.cancel()`** / **`useChat().cancel()`** send
  `stop_invocation` and resolve with `{ success, cancelled }`;
  `useChat().canCancel` / `isCancelling` and the store's `cancelling` flag
  drive the UI. `TokenStreamingClient.stopInvocation()` is the low-level
  call.
- **`<ChatInput />`** shows a stop button while `status === 'streaming'`
  (replaces the send button when the composer is empty). Opt out with
  `showCancelButton={false}`; override with `onCancel`; style with
  `classNames.cancelButton`.

### Sending mid-turn

`sendMessage()` while a turn is streaming no longer resets the in-flight
partial — the server queues the message and answers `on_queued`. The default
`<ChatInput />` still gates send while streaming (`disableWhileStreaming`);
pass `disableWhileStreaming={false}` to let users queue follow-ups.

### New types

`SubagentEvent`, `SubagentRun`, `SubagentRunStatus`, `SubagentTerminalStatus`,
`SubagentChildToolCall`, `SubagentCard`, `SubagentCardKind`,
`SubagentCardStatus`, `StopInvocationResult`, and the constants
`CREATE_CONTEXT_TOOL`, `SEND_CONTEXT_MESSAGE_TOOL`,
`SEND_CONTEXT_MESSAGE_RESPONSE_TOOL`, `CANCELLED_TOOL_OUTPUT`.

## 0.6.0 — Beta streaming protocol is now the only protocol

The streaming protocol introduced as opt-in `beta: true` in 0.4.0 is now the
**only** protocol. The legacy (await-the-RPC-reply, single `on_stop_token` ends
the turn) code paths have been removed from the client and the store.

> **Requires an Ajentify connect server at or after the mainline-beta
> release.** The server is dropping its legacy `/ws` handling in the same
> change; 0.6.0 always speaks the (formerly beta) protocol.

### What changed

- **`connect_to_context` always sends `beta: true`.** Ignored by servers that
  have mainlined the protocol; harmless either way.
- **`add_message` / `client_side_tool_responses` are always fire-and-forget**
  (no RPC id). The `requestTimeoutMs` timer now only applies to
  `connect_to_context`, so a long agent turn can never trip
  `RPC 'add_message' timed out`.
- **Store state machine is always the segment-aware one.** `on_message_start`
  opens a fresh assistant bubble, `on_stop_token` closes a *segment* but keeps
  `status: 'streaming'`, `on_turn_complete` ends the turn (`status:
  'connected'`), `on_error` surfaces server-side turn failures.
- **`TokenStreamingEvents`** docs updated: `on_message_start`,
  `on_turn_complete`, `on_error` are no longer marked "beta only".

### Deprecated (accepted and ignored)

- `beta?: boolean` on `AjentifyConfig`, `CreateStoresOptions`,
  `CurrentContextStoreOptions` and `TokenStreamingClientOptions`. Existing
  callers still compile; the value has no effect. It will be removed in a
  future major.

### Migration checklist

1. Make sure your connect server is on the mainline-beta release (or later).
2. Bump `@ajentify/chat` to `^0.6.0`.
3. Delete `beta: true` from your `<AjentifyProvider>` config (optional — it's a
   no-op now).
4. If you used the standalone `TokenStreamingClient` and treated a single
   `on_stop_token` as "turn done", switch to `on_turn_complete`.

## 0.5.0 — Default WebSocket URL → connect server

- Default `websocketUrl` is now `wss://connect.ajentify.com/ws` (the Ajentify
  connect server). Override on the provider if you self-host.

## 0.4.0 — Beta streaming protocol + richer tool-call UI

Opt-in **beta streaming protocol** plus a reworked tool-call presentation. All
new behavior is gated behind `beta: true` on the provider config (or the
`TokenStreamingClient`), so existing consumers are unaffected until they opt in.
Requires a token streaming server that understands the beta protocol.

### New: beta streaming protocol (`beta: true`)

```diff
  <AjentifyProvider config={{
    onAjentifyProxyRequest,
+   beta: true,
  }}>
```

When enabled:

- **`connect_to_context` sends `beta: true`.** The server routes to the
  structured-event agent and enables per-round persistence, so long tool-call
  chains and interrupted turns still leave consistent saved history.
- **`add_message` / `client_side_tool_responses` are fire-and-forget.** They no
  longer wait on the 30s RPC reply, so a long agent turn can no longer trip the
  `RPC 'add_message' timed out after 30000ms` error. The turn lifecycle instead
  arrives via notifications.
- **Per-segment message boundaries.** The server emits a fresh
  `on_message_start` before each assistant text segment and an `on_stop_token`
  after it, so a model's preamble text (before a tool call) and its final answer
  render as **separate bubbles** instead of being concatenated into one.
- **New terminal notifications.** `on_turn_complete` signals the whole turn
  (all segments + tools + recursion) is done and input can be re-enabled;
  `on_error` reports a server-side turn failure in place of the RPC error reply
  that is no longer sent.

### Tool calls: merged responses + shimmer + expandable details

- **Tool responses are now merged onto their tool call.** `ToolCallMessage`
  gains an optional `toolOutput` that is filled in when the response arrives,
  instead of appending a separate message. `ToolResponseMessage` is deprecated.
- **Shimmer while running.** A tool call shimmers until its `toolOutput` is
  populated.
- **Expandable details.** Each tool call can be expanded to reveal its input
  parameters and response, pretty-printed when the payload is detected as JSON.

### Migration checklist

1. Bump `@ajentify/chat` to `^0.4.0`.
2. To adopt the new protocol, add `beta: true` to your `<AjentifyProvider>`
   config **and** ensure your token streaming server supports the beta protocol.
   Leaving it off keeps the classic behavior.
3. If you read `ToolResponseMessage` anywhere, switch to reading `toolOutput`
   off the matching `ToolCallMessage`.

## 0.3.1 — Rebrand to "proxy", remove `createAjentifyGatewayClient`

The "gateway" concept is now **"proxy"**. The name communicates what the developer's backend actually does: proxy requests to the Ajentify REST API. The `createAjentifyGatewayClient` factory has been removed entirely — developers now write the `fetch` call directly, keeping full control over auth, headers, credentials, and error handling.

### Breaking changes

#### 1. Config prop rename

```diff
  <AjentifyProvider config={{
-   onAjentifyGateway,
+   onAjentifyProxyRequest,
  }}>
```

#### 2. `createAjentifyGatewayClient` removed

The factory was hiding the integration point. Write a plain function instead:

```diff
- import { createAjentifyGatewayClient } from '@ajentify/chat';
- const onAjentifyGateway = createAjentifyGatewayClient({
-   url: '/api/ajentify/gateway',
-   credentials: 'include',
- });
+ import type { AjentifyProxyRequest } from '@ajentify/chat';
+ async function onAjentifyProxyRequest(request: AjentifyProxyRequest) {
+   const res = await fetch('/api/ajentify/proxy', {
+     method: 'POST',
+     credentials: 'include',
+     headers: { 'content-type': 'application/json' },
+     body: JSON.stringify(request),
+   });
+   if (!res.ok) throw new Error(`Proxy error: ${res.status}`);
+   return res.json();
+ }
```

#### 3. Type renames

| Old | New |
|-----|-----|
| `AjentifyGatewayRequest` | `AjentifyProxyRequest` |
| `AjentifyGatewayHandler` | `AjentifyProxyHandler` |
| `AjentifyGatewayResult` | `AjentifyProxyResult` |

All deprecated aliases (`AjentifyEvent*`, `AjentifyGateway*`, `createAjentifyEventClient`) have been removed.

### Migration checklist

1. Bump `@ajentify/chat` to `^0.4.0`.
2. Replace `createAjentifyGatewayClient(...)` with a plain `async function` that calls `fetch`.
3. Rename the config prop from `onAjentifyGateway` to `onAjentifyProxyRequest`.
4. Update any type imports from `AjentifyGateway*` to `AjentifyProxy*`.
5. Rename your backend route from `/ajentify/gateway` to `/ajentify/proxy` (or whatever you prefer — the SDK doesn't enforce a path).

## 0.3.0 — Rebrand to "gateway", simplify backend contract

The `ajentify-event` concept is now **`ajentify-gateway`**. The name communicates what the developer's backend actually does: authenticate the caller, resolve the `client_id`, and proxy requests to the Ajentify REST API — a security gateway.

### Breaking changes

#### 1. Config prop rename

```diff
  <AjentifyProvider config={{
-   onAjentifyEvent,
+   onAjentifyGateway,
  }}>
```

#### 2. `generate_access_token` no longer requires unwrapping

The SDK now accepts `{ token: string }` (the upstream `/generate-api-key` response) and extracts `.token` internally. Your gateway can return every Ajentify response unchanged — no special cases.

```diff
- // old: had to unwrap the token
- if (event.type === 'generate_access_token') {
-   return (payload as { token: string }).token;
- }
+ // new: just return the response as-is
+ return payload;
```

#### 3. `createAjentifyEventRouter` removed

The `@ajentify/chat/server` subpath no longer exports `createAjentifyEventRouter`, `toExpressHandler`, `toHonoHandler`, or `toNextRouteHandler`. Write your gateway handler directly — it's clearer, more flexible, and lets you fully own auth and `client_id` management in your own framework idiom. See the TodoApp example for a clean reference implementation.

The server subpath still exports all types (`AjentifyGatewayRequest`, `CreateContextResponse`, `FilteredContext`, `HistoryContext`, etc.).

#### 4. `createAjentifyEventClient` → `createAjentifyGatewayClient`

```diff
- import { createAjentifyEventClient } from '@ajentify/chat';
- const onAjentifyEvent = createAjentifyEventClient({ url: '/api/ajentify-event' });
+ import { createAjentifyGatewayClient } from '@ajentify/chat';
+ const onAjentifyGateway = createAjentifyGatewayClient({ url: '/api/ajentify-gateway' });
```

The `parseAccessToken` option is gone — the SDK handles it.

### Type renames (deprecated aliases preserved)

| Old | New |
|-----|-----|
| `AjentifyEvent` | `AjentifyGatewayRequest` |
| `AjentifyEventHandler` | `AjentifyGatewayHandler` |
| `AjentifyEventResult` | `AjentifyGatewayResult` |
| `AjentifyEventClientOptions` | `AjentifyGatewayClientOptions` |

The old names are re-exported as `@deprecated` aliases and will be removed in a future version.

### Migration checklist

1. Bump `@ajentify/chat` to `^0.3.0`.
2. Rename `onAjentifyEvent` to `onAjentifyGateway` in your `<AjentifyProvider>` config.
3. If you used `createAjentifyEventClient`, rename to `createAjentifyGatewayClient`.
4. Remove any `generate_access_token` token unwrapping from your gateway handler — return the Ajentify response unchanged.
5. If you used `createAjentifyEventRouter` from `@ajentify/chat/server`, replace it with a direct handler that calls the Ajentify API yourself. See the TodoApp example backend.
6. Update your backend route path from `/ajentify-event` to `/ajentify-gateway` (or whatever you prefer — the SDK doesn't enforce a path).

## 0.2.3 — Chat history rows: inline delete button + inset cards

Patch release. The chat-history list was rendering each row as a full-bleed `<li position: relative>` with an absolute-positioned trash button overlaying its right edge — `-webkit-line-clamp` doesn't reserve space for absolute siblings, so long previews flowed under the trash icon. Rows also went edge-to-edge against the panel walls.

v0.2.3 restructures the row layout (CSS-only, no JSX changes needed):

- Each `<li>` is now a flex row. The clickable item is `flex: 1 1 auto; min-width: 0;` and the trash button is an inline flex sibling — no more overlap, the preview text gets its full width.
- Rows are inset from the panel edges with `margin: 0.125rem 0.5rem` and have a `border-radius: 0.5rem`, so hover/active backgrounds read as discrete cards rather than full-width bars.
- `.aj-history-item-name` truncates correctly inside the flex row (`flex: 1 1 auto; min-width: 0;`).
- Removed the row-separator border in favor of the small vertical margin between rows — matches the look of ChatGPT/Claude history lists.

## 0.2.2 — Neutral hover surfaces + roomier chat history

Patch release. Two visual fixes for hosts whose shadcn `--accent` token is set to a saturated brand color rather than a subtle hover tint (shadcn's default is `oklch(0.961 0 0)`, but a lot of apps use `--accent` for a secondary brand color):

- **New `--aj-surface-hover` / `--aj-surface-active` tokens** drive all "subtle interactive surface fill" cases inside the chat — ghost button hover, history row hover, the currently-active history row, the new-chat prompt chip hover, the chat toggle button hover, the outline button hover. They default to a foreground-tinted mix (`color-mix(in oklab, var(--aj-foreground) 7%, transparent)`) so they stay neutral regardless of brand colors. Override either token per-theme if you want a more colored treatment.
  - Previously these cases used `var(--aj-accent)` directly, which (via `themeBridge: 'shadcn'`) would inherit whatever the host set `--accent` to. If the host overrode `--accent` to a saturated color, every chat hover lit up that color.
- **Chat history view padding** bumped: header is now `1rem × 0.625rem` (was `0.75rem × 0.5rem`), list has `0.5rem` vertical padding so the first row isn't flush against the header, items are inset `1.25rem` on the left (was `1rem`).
- **`--aj-header-padding-x` / `--aj-header-padding-y` defaults** also bumped to match (`1rem` / `0.625rem`).

No API changes. The `--aj-accent` token still exists and is still used for the `secondary` Button variant, since that one is supposed to follow the brand.

## 0.2.1 — Don't leak chat styling into host content

Patch release. The `.aj-root` wrapper in v0.2.0 set `color`, `background-color`, `font-family`, `box-sizing`, and a `button { ... }` reset, all of which cascaded into the host's own UI (e.g. the page tree wrapped by `<ChatPanel>{children}</ChatPanel>` in inline mode). The `.aj-root button` reset specifically had specificity (0,1,1), beating Tailwind's `.bg-primary` (0,1,0) — so Shadcn buttons inside the chat-panel-host lost their backgrounds.

v0.2.1 rescopes the cosmetics:

- `.aj-root` is now purely a layout wrapper (no font/color/bg/box-sizing/button reset).
- All cosmetics (font, color, background, box-sizing, button reset) apply only to the chat's own surfaces: `.aj-panel-chat`, `.aj-sheet-content`, `.aj-chat-toggle`.
- Host content under `.aj-panel-host-body` keeps its own styling.

No API changes; this is a drop-in patch for any v0.2.0 consumer where the inline `<ChatPanel>` wraps host UI.

## 0.2.0 — Frictionless integration

A ground-up styling + DX overhaul. Every consumer of v0.1 ended up writing the same ~200 lines of glue (event client, server proxy, toggle store, per-tool argument casts, CSS workarounds). v0.2 ships those as first-class helpers and rebuilds the stylesheet as host-agnostic plain CSS.

### Highlights

- **No more Tailwind dependency.** Components are styled with plain `.aj-*` CSS — no Tailwind preflight, no `prose` plugin, no version conflict with the host. The bundled stylesheet is **auto-injected** from `<AjentifyProvider>` on first mount; remove your `import '@ajentify/chat/styles.css'`.
- **Full-color theme tokens.** `--aj-*` are now real CSS colors (hex / rgb / hsl / oklch — any format), not HSL channels. `themeBridge` aliases full colors directly. Drops the old "tokens must be HSL channels" rule that silently broke against oklch hosts.
- **`.aj-prose` typography.** Markdown messages get real H1–H4, paragraph, list, blockquote, code, and table styling out of the box. No more raw-HTML look.
- **`createAjentifyEventClient(...)`** — POST + JSON parse + typed errors + `generate_access_token` unwrap, in one line.
- **`createAjentifyEventRouter(...)`** (new `@ajentify/chat/server` subpath) — framework-agnostic Fetch handler, with `toNextRouteHandler` / `toHonoHandler` / `toExpressHandler` shims.
- **`useChatPanel()` + `<ChatToggleButton />`** — built-in panel store; toggle from anywhere without prop plumbing.
- **`defineClientSideTools<Tools>(...)`** — typed per-tool handler map, no more `args.x as string | undefined`.
- **`onToolCall` callback** on `AjentifyConfig` — analytics-style hook fired for every client-side tool dispatch.
- **`suggestedPrompts`** on `<ChatPanel />` — 1–3 starter chips in the new-chat hero, click to send.
- **Inline "Running `tool_name`…"** indicator on pending client-side tool calls (opt-out via `hideToolRunningIndicator`).
- **Per-variant error messages.** When the dev's `onAjentifyEvent` resolves with the wrong shape, the SDK throws with the *specific* expected vs received hint, not a generic `callback failed`.
- **CSS-var layout knobs** — `--aj-panel-width`, `--aj-messages-padding-x/y`, `--aj-messages-gap`, `--aj-bubble-padding-x/y`, `--aj-bubble-radius`, `--aj-prose-font-size`. Theme without `classNames` overrides.

### Breaking changes

#### 1. Stylesheet import

```diff
- import '@ajentify/chat/styles.css';
```

The provider injects it for you. Set `disableStyleInject: true` if you'd rather pre-load it via your own bundler (the file is still exported).

#### 2. `--aj-*` tokens are full colors

```diff
- --aj-primary: 240 6% 10%;
+ --aj-primary: #18181b; /* or oklch(0.205 0 0), rgb(24,24,27), etc. */
```

If you used the `'shadcn'` `themeBridge` against modern shadcn (v4+, oklch), no action needed — it already passes through.

If you used `themeBridge: 'shadcn'` against **legacy shadcn (v3 HSL channels)**, define a custom bridge that wraps in `hsl(...)`, or upgrade shadcn.

#### 3. `cn()` is now plain `clsx`

`tailwind-merge` is no longer a dependency. Calling code that relied on `cn()` to dedupe Tailwind class conflicts should use `clsx` directly or pass the final string.

#### 4. Workspace style overrides

The `.aj-*` class names are stable but the old set of Tailwind utility classes baked into the bundle (`bg-secondary`, `hover:bg-primary/90`, etc.) is gone. Per-slot `classNames` props still work — they now sit alongside richer CSS-var knobs, which are usually a better fit for theming.

### New package layout

```
@ajentify/chat            — provider, hooks, types, helpers
@ajentify/chat/ui         — React UI components
@ajentify/chat/server     — backend Fetch handler + framework shims (new)
@ajentify/chat/styles.css — plain stylesheet (auto-injected; manual import optional)
```

### Migration checklist

1. Bump `@ajentify/chat` to `^0.2.0`.
2. Delete `import '@ajentify/chat/styles.css'` from your app.
3. Replace your hand-rolled `onAjentifyEvent` with `createAjentifyEventClient({ url: '/api/ajentify-event' })`.
4. If you maintain the backend proxy yourself, optionally swap it for `createAjentifyEventRouter` from `@ajentify/chat/server`.
5. Replace any local chat-panel-open store with `useChatPanel()` / `<ChatToggleButton />`.
6. If you typed your client-side tools yourself, port to `defineClientSideTools<Tools>(...)`.
7. If your `--aj-*` overrides used HSL-channel syntax, switch them to full CSS colors.
