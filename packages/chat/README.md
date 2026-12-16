# @ajentify/chat

A React npm package that gives developers a fully headless logic layer (Zustand stores + hooks) and an optional UI (plain-CSS components built on Radix) for connecting to the [Ajentify](https://api.ajentify.com) token streaming server.

> **v0.11 adds voice calls inside the chat**: an opt-in call button in the message bar starts a voice call on the same conversation, transcripts land in the same message list, the user can keep typing, and hanging up returns to text. **Off by default** (`voice: { enabled: true }` on the provider turns it on). See [Voice calls](#voice-calls) and [CHANGELOG.md](./CHANGELOG.md).

> **v0.10 adds context usage**: `useChat().usage` (context-window fill + conversation cost, fed by the server's `on_context_usage` frame) and an opt-in `<ChatView usage />` indicator that is off by default. Additive — older servers never send the frame. See [Context usage](#context-usage) and [CHANGELOG.md](./CHANGELOG.md).

> **v0.7 adds queued messages, sub-agent cards and a stop button** on top of the connect server's context-runner protocol (`on_queued`, `on_cancelled`, `on_subagent_event`, `on_subagent_complete`). Additive — older servers never send the frames. See [Queued messages, sub-agents, cancel](#queued-messages-sub-agents-cancel) and [CHANGELOG.md](./CHANGELOG.md).

> **v0.6 requires an Ajentify connect server at or after the mainline-beta release.** The streaming protocol that was opt-in (`beta: true`) in 0.4/0.5 is now the only protocol: `add_message` is fire-and-forget, assistant text arrives in segments (`on_message_start` … `on_stop_token`) and the turn ends with `on_turn_complete`. The `beta` config option is deprecated and ignored. See [CHANGELOG.md](./CHANGELOG.md).

> **v0.2 is a major release.** It's frictionless out of the box: no Tailwind / typography-plugin requirement on the host, auto-injected styles, full-color theme tokens, and built-in helpers for panel state and typed client-side tools (the event-client and server-router helpers it also shipped were removed in 0.3: you now write the one proxy function shown in the Quickstart). See [CHANGELOG.md](./CHANGELOG.md) for the migration steps.

## Install

```bash
npm install @ajentify/chat
# or
pnpm add @ajentify/chat
```

That's it — the chat's stylesheet is auto-injected from `<AjentifyProvider>` on first mount. No `import '@ajentify/chat/styles.css'` line, no Tailwind setup on the host. (If you want SSR pre-paint, the file is still exported and can be imported manually.)

## Quickstart

```tsx
import { AjentifyProvider, type AjentifyProxyRequest } from '@ajentify/chat';
import { ChatPanel, ChatToggleButton } from '@ajentify/chat/ui';

// Every backend request the SDK makes goes through this one function.
// You own the URL, the credentials and the error handling.
async function onAjentifyProxyRequest(request: AjentifyProxyRequest) {
  const res = await fetch('/api/ajentify/proxy', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  if (!res.ok) throw new Error(`Proxy ${request.type} failed: ${res.status}`);
  return res.json();
}

export function App() {
  return (
    <AjentifyProvider config={{ onAjentifyProxyRequest }}>
      <header>
        <ChatToggleButton label="Ask Aj" />
      </header>
      <ChatPanel desktopVariant="inline">
        <YourPages />
      </ChatPanel>
    </AjentifyProvider>
  );
}
```

Your backend route (`/api/ajentify/proxy` here) authenticates the caller, works out which Ajentify `client_id` that user maps to, and forwards each request to the Ajentify REST API with your **org-scoped API key**, so the key never reaches the browser. Return the Ajentify response body unchanged:

| `request.type` | Forward to | Return |
| --- | --- | --- |
| `create_context` (`request.request?`) | `POST /context` (your `agent_id`, the user's `client_id`, plus `request.request`) | the response (`context_id`, …) |
| `generate_access_token` | `POST /generate-api-key` (a `client` key for the user's `client_id`) | the response (`{ token }`) |
| `get_context` (`request.contextId`) | `GET /context/{contextId}` | the response |
| `get_context_history` | `GET /context-history` | the response (`{ contexts }`) |
| `delete_context` (`request.contextId`) | `DELETE /context/{contextId}` | anything |

`@ajentify/chat/server` exports the request and response types (`AjentifyProxyRequest`, `AjentifyProxyResult`, `CreateContextResponse`, …) for typing that route; it has no runtime code. A complete Express implementation, including the per-user `client_id` handling, is in [`examples/backend/src/server.ts`](https://github.com/purpledevilai/ajentify-chat/blob/main/examples/backend/src/server.ts).

## Hooks

```ts
import {
  useChat,
  useCurrentContext,
  useContexts,
  useContextHistory,
  useClientSideTools,
  useGetPageData,
  useDoPageAction,
  useChatPanel,        // v0.2: open/close the panel from anywhere
  useVoiceCall,        // v0.11: voice calls on the current conversation (opt-in)
  useAjentifyConfig,
} from '@ajentify/chat';
```

`useChat()` is the convenience hook:

```ts
const { messages, send, status, agent, pendingResponse, usage } = useChat();
```

`usage` is `{ contextPercentage, totalCost, lastInvocationCost } | null` — see [Context usage](#context-usage).

`useChatPanel()` reads/writes the built-in panel state — pair it with `<ChatToggleButton />` or roll your own button. Pass `open` / `onOpenChange` to `<ChatPanel />` to take over manually.

## Client-side tools

`defineClientSideTools<TTools>(...)` is a typed dispatcher that replaces the `args.x as string | undefined` casts every consumer was writing by hand:

```ts
import { defineClientSideTools } from '@ajentify/chat';

type Tools = {
  list_todos: { args: {}; result: Todo[] };
  navigate:   { args: { path: string }; result: { ok: boolean } };
};

const clientSideTools = defineClientSideTools<Tools>({
  list_todos: () => api.listTodos(),
  navigate:   ({ path }) => { router.push(path); return { ok: true }; },
});

<AjentifyProvider config={{ onAjentifyProxyRequest, clientSideTools }}>
```

Missing handlers throw a descriptive `AjentifyError` and warn in dev.

### Editing text with `applyEdits`

Agents edit text with the platform-wide **`edits`** contract — an ordered, all-or-nothing list of anchored operations (`replace` / `insert_before` / `insert_after` / `delete`) whose `target` / `anchor` must occur exactly once. The package ships the same algorithm the API uses server-side, so a client-side tool can take an `edits` parameter (declare it with `EDITS_SCHEMA` in the dashboard tool editor, or pick the "edits" type) and apply it to text the page owns:

```ts
import { defineClientSideTools, applyEdits, TextEditError, type EditOperation } from '@ajentify/chat';

type Tools = {
  edit_page_text: { args: { edits: EditOperation[] }; result: string };
};

const clientSideTools = defineClientSideTools<Tools>({
  edit_page_text: ({ edits }) => {
    try {
      const { text, summary } = applyEdits(editor.getText(), edits);
      editor.setText(text);
      return `Applied edits: ${JSON.stringify(summary)}`;
    } catch (err) {
      // target_not_found / ambiguous_target / invalid_edit / empty_edits — return the message
      // so the agent can retry with a more specific target instead of failing the turn.
      if (err instanceof TextEditError) return `Edit failed (${err.code}): ${err.message}`;
      throw err;
    }
  },
});
```

`applyEdits(text, edits)` returns `{ text, summary }` (`summary` = `{ replaced, inserted_before, inserted_after, deleted }`) and never mutates its input; `TextEditError.details` carries `edit_index`, `match_count` and up to three `contexts` around an ambiguous match.

## Page-level tools

The agent can call four special tools to read the current page and act on it. The SDK answers them itself from two hooks — they never reach your `clientSideTools` handler:

| Tool | Arguments | Returns | Answered by |
| --- | --- | --- | --- |
| `get_page_state` | none | `{ "state": … }` — the `data` you return | `useGetPageData` |
| `get_page_actions` | none | `{ "actions": … }` — the `actions` you return | `useGetPageData` |
| `get_page_data` | none | `{ "data": …, "actions": … }` — both in one result | `useGetPageData` |
| `do_page_action` | `action_key`, `arguments` | whatever your handler returns | `useDoPageAction` |

**Attach `get_page_state` + `get_page_actions` (plus `do_page_action`) to new agents.** Agents re-read the page often, and every `get_page_data` call re-sends the whole action menu along with the state — with the split tools each read only carries the half the agent asked for, which helps keep long conversations inside the model's context window. `get_page_data` still works and returns both in one call, so existing agents need no change.

`useGetPageData` is unchanged and serves all three read tools — pages need no code change. Mount the hooks from any page:

```tsx
useGetPageData(() => ({
  data: { selected_order_id: orderId },
  actions: {
    refund_order: {
      description: 'Refund the currently selected order',
      argsSchema: {
        type: 'object',
        properties: { amount: { type: 'number' } },
        required: ['amount'],
      },
    },
  },
}), [orderId]);

useDoPageAction(async (key, args) => {
  if (key === 'refund_order') {
    await refundOrder(orderId, args.amount as number);
    return { ok: true };
  }
  throw new Error(`unknown action: ${key}`);
}, [orderId]);
```

If the agent calls a read tool on a page with no `useGetPageData` mounted, it gets an empty result with a `_note` (e.g. `{ "state": {}, "_note": "No useGetPageData hook is mounted on the current page." }`) rather than an error.

## UI

Importing from `@ajentify/chat/ui` is **optional** — use the headless hooks if you want your own UI. If you want the bundled experience:

```tsx
import {
  ChatPanel,
  ChatView,
  ChatHeader,
  ChatMessages,
  ChatInput,
  ChatToggleButton,
} from '@ajentify/chat/ui';
```

`<ChatPanel />` is opinionated: slide-in from the right, draggable resize handle on desktop, full-screen sheet on mobile. `<ChatView />` is the fill-parent variant if you want to drop it inside your own layout.

### Starter prompts

Render 1–3 starter chips on the new-chat hero — clicking sends instantly:

```tsx
<ChatPanel
  suggestedPrompts={['How does X work?', 'Show me my open orders']}
  newChatView={`Hey there, ${user.firstName}`}
/>
```

### Mount behaviour

When `<ChatView />` (or `<ChatPanel />`) mounts on a fresh session, it auto-calls `startNewContext()` so the user lands on a ready-to-type chat. The provider's `agentSpeaksFirst` flag is the only knob:

- `agentSpeaksFirst: false` (default) — enters a local `'draft'` state. No `create_context` call is made until the user sends their first message.
- `agentSpeaksFirst: true` — eagerly calls `create_context` and opens the WebSocket so the agent can stream its greeting before the user types.

If the eager call fails, the chat falls back to a "Couldn't start a new chat — Try again" affordance and does not auto-retry. Customise it with the `emptyState` prop.

## Queued messages, sub-agents, cancel

Since 0.7 the connect server runs each context through a single runner with an inbox, so messages can arrive while a turn is generating and agents can spawn and message sub-agents. The package reflects all of it out of the box.

### New frames

| Frame | Store effect | Default UI |
|---|---|---|
| `on_queued { item_id }` | Flags the latest human message (`queued`, `queuedItemId`); stays `'streaming'` through the current turn; cleared on the next `on_message_start` | "Queued" caption under the bubble |
| `on_cancelled { response_id }` | Terminal frame after `stop_invocation`. Marks the partial assistant bubble `cancelled`, fills dangling tool calls with `"cancelled by user"`, `status → 'connected'` | "Stopped" caption, dashed bubble |
| `on_subagent_event { parent_tool_call_id, child_context_id, event }` | Upserts `subagentRuns[parent_tool_call_id]` (child context, latest event, child tool calls + state) | Child's current tool name on the card |
| `on_subagent_complete { parent_tool_call_id, child_context_id, status }` | Sets the run's terminal status (`complete` / `error` / `cancelled`) | Card leaves the processing state |

### Sub-agent cards

Agents use two tools: `create_context` → `{"context_id": …}` and `send_context_message(context_id, message, await_response)`. When `await_response` is true the tool's immediate output is only an acknowledgement; the child's real reply lands later as a separate `send_context_message_response` tool call whose `tool_input.original_tool_call_id` points back at the send. `deriveSubagentCard` folds those pieces into one model:

```ts
import { deriveSubagentCard, useChat } from '@ajentify/chat';

const { messages, subagentRuns } = useChat();
const card = deriveSubagentCard(sendToolCallMessage, messages, subagentRuns);
// card.kind:   'awaiting' | 'sent' | 'created'
// card.status: 'awaiting' | 'complete' | 'error' | 'cancelled'
// card.replyText, card.currentToolName, card.run, card.contextId …
```

- **awaiting** (`await_response: true`) — processing indicator from the ack until the `_response` pair appears (even in a later turn) or `on_subagent_complete` arrives; then shows the reply text.
- **sent** (`await_response: false`) — a small "Sent to sub-agent" chip.
- **created** (`create_context`) — a small "Created sub-agent context" chip.

The derivation is pure and gives the same result for live streams and `GET /context?with_tool_calls` hydration. `<ChatMessages />` does this automatically and hides the linked `_response` row; headless UIs can pass the model to `<Message subagentCard={card} />` or render `<SubagentCard card={card} />` from `@ajentify/chat/ui`.

### Cancel

```tsx
const { cancel, canCancel, isCancelling } = useChat();
<button disabled={!canCancel || isCancelling} onClick={() => void cancel()}>Stop</button>
```

`cancel()` sends `stop_invocation` and resolves with `{ success, cancelled }`; the turn ends with `on_cancelled`. Only this context's turn stops — awaited sub-agents keep running and their replies still land. `<ChatInput />` shows a stop button while `status === 'streaming'` (`showCancelButton={false}` to hide, `onCancel` to override).

### Sending while the agent is busy

`sendMessage()` mid-turn keeps the in-flight partial; the server queues the message and answers `on_queued`. `<ChatInput disableWhileStreaming={false} />` lets users queue follow-ups.

## Context usage

Since 0.10 the connect server reports, at the end of every turn in which the model ran, how full the model's context window is and what the conversation has cost. The SDK keeps the latest figures on the current-context store and can show them — **only if you ask**: cost is operator-facing, and this package usually runs in front of your end users.

### Frame

| Frame | Store effect | Default UI |
|---|---|---|
| `on_context_usage { context_percentage, total_cost, invocation_cost }` | Replaces `usage` with `{ contextPercentage, totalCost, lastInvocationCost }`. A `null` `total_cost` keeps the total already known | None (opt-in: `<ChatView usage />`) |

It arrives once per turn, just before the turn's terminal frame (`on_turn_complete` / `on_client_side_tool_calls` / `on_cancelled` / `on_error`). `context_percentage` is 0–100 (`null` = unknown), `total_cost` is the cumulative USD cost of the context including the sub-agent contexts it spawned (`null` = nothing recorded), `invocation_cost` is the USD cost of that turn. Older servers never send the frame.

### Headless

```tsx
import { useChat, formatContextPercentage, formatUsageCost } from '@ajentify/chat';

const { usage } = useChat(); // ContextUsage | null
// usage.contextPercentage  number | null   0–100, how full the context window is
// usage.totalCost          number | null   USD, whole conversation, sub-agents included
// usage.lastInvocationCost number | null   USD, most recent turn (null until one completes in this session)

formatContextPercentage(usage?.contextPercentage); // '42%', '<1%', or null when unknown
formatUsageCost(usage?.totalCost);                 // '$0.13', '$0.004', or null when unknown
```

`usage` is `null` until something is known. It is seeded from the REST context your proxy returns (`context_percentage` / `total_cost` on the `create_context` and `get_context` results) when a context is created or switched to, replaced by every `on_context_usage` frame, and reset to `null` on a new chat, on switching context and on `clear()`. It is not cleared by `on_turn_complete`, `on_error`, `on_cancelled` or a socket reconnect.

### Indicator (off by default)

```tsx
// context % + cost
<ChatPanel usage />

// context % only — never cost
<ChatView usage={{ percentage: true }} />

// cost for operators only
<ChatView usage={{ percentage: true, cost: isAdmin }} />
```

| `usage` prop (`ChatView` / `ChatPanel`) | Shows |
|---|---|
| omitted / `false` (default) | Nothing |
| `true` | Context percentage and cost |
| `{ percentage?: boolean; cost?: boolean }` | Only the parts set to `true` (an omitted key is off) |

It renders a small right-aligned caption under the composer — a thin meter with `Context 42%` (warning style from 80%, danger from 95%) and the conversation's total cost — once there is data. Style the row with `classNames.usage` (`classNames.view.usage` on `<ChatPanel />`) or the `aj-usage*` classes; the warning colour is the `--aj-warning` token and the danger colour is `--aj-destructive`.

For a custom layout, render the same caption yourself:

```tsx
import { ContextUsageIndicator } from '@ajentify/chat/ui';

<ContextUsageIndicator cost={false} className="my-usage" />
```

`<ContextUsageIndicator />` takes `{ percentage?: boolean; cost?: boolean; className?: string }` — both parts default to `true` here, since rendering it is the opt-in — and renders nothing when there is nothing to show.

## Voice calls

Since 0.11 the chat can be a text-or-voice interface: a call button in the message bar starts a voice call on the conversation the user is in, at any point. The call's transcripts and tool calls appear in the same message list, the user can keep typing during the call, and hanging up returns to text chat on the same conversation.

**It is off by default.** Nothing new is rendered or connected unless you turn it on.

### Turn it on

```tsx
<AjentifyProvider config={{ onAjentifyProxyRequest, voice: { enabled: true } }}>
```

| `voice` option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Show the call button and make `useVoiceCall()` usable |
| `url` | `websocketUrl` without its trailing `/ws` (so `wss://connect.ajentify.com` out of the box) | Connect base URL for the voice socket; the SDK appends `/ws-realtime` |

Your proxy needs nothing new: a call uses the same `generate_access_token` (and, on a new chat, `create_context`) requests text chat already makes, and `get_context` when the call ends. The config is read once, when the provider mounts.

Things to know before you enable it:

- **Voice costs more than text.** Audio is billed at the voice model's audio rates, which are well above text rates, and the call button lets every user of your widget start a call. That is why it is opt-in.
- **The agent's voice model is chosen in the agent builder** ("Voice model", with its voice). An agent with no voice model set uses the platform's default voice model, so every agent can take a call. The messaging model is not used during a call.
- **Microphone permission.** The browser asks for the microphone when a call starts, and only offers it on `https://` pages (or `localhost`). If your app is embedded in an iframe, the frame needs `allow="microphone"`. A refusal ends the call attempt with a readable message and the chat stays in text mode.
- **Browser support.** Calls use WebRTC. Where `RTCPeerConnection` or `navigator.mediaDevices` is missing, the call button is disabled.
- **Server.** Needs an Ajentify connect server that accepts voice calls on text conversations and `add_message` on the voice socket (typed messages during a call).

### What the user sees

- A **call button** (phone icon, `aria-label="Start voice call"`) beside send in `<ChatInput />`. It is disabled while the agent is answering a text message or running client-side tools.
- During a call, a strip above the textarea: **"Connecting…"** then **"On call"**, a **mute** toggle and a **hang-up** button. The textarea and send keep working: typed messages go to the agent on the call, and it answers aloud.
- What is said shows up in the message list as normal bubbles, once each turn is complete (there is no token-by-token stream in a call). Tool calls show as the usual tool rows, and client-side tools, including the page tools, run exactly as in text chat.
- Hanging up reloads the conversation from the server and the chat continues in text.
- If the call cannot start or drops (microphone refused, network), an error toast says why and the chat is back in text mode.

During a call the user's own words can appear *after* the agent's reply to them, because each transcript is shown when it completes. The reload at hang-up puts everything in the server's order.

Starting a new chat, switching to another conversation from history, or deleting the current one ends the call (a new chat always does, also when nothing has been said on the call yet). So does closing the panel: `<ChatView />` hangs up when it unmounts, so a call is never running without visible controls.

### Component props

```tsx
// Open the chat and start calling straight away, e.g. from your own "Call" button.
<ChatPanel autoStartCall />

// Voice is enabled, but this particular input should not show the controls.
<ChatInput showVoiceControls={false} />
```

| Prop | On | Default | Meaning |
| --- | --- | --- | --- |
| `autoStartCall` | `ChatView`, `ChatPanel` | `false` | Start a call once the view has mounted and the chat is ready (a new chat or an idle conversation). One call per mount: hanging up or a failed call does not start another. Does nothing when voice is not enabled. With `agentSpeaksFirst: true` the view opens straight into the call: see below |
| `showVoiceControls` | `ChatInput` | `true` | `false` hides the call button and the call strip on that input even when voice is enabled |

**`autoStartCall` with `agentSpeaksFirst: true`.** Normally a view with `agentSpeaksFirst` creates the conversation and connects the text socket on mount, so the agent can write its greeting. With `autoStartCall` (and voice enabled in a browser that can make calls) the view stages a plain new chat instead and the call creates the conversation, so the agent greets aloud and no written greeting comes first. If the call then cannot start (for example the microphone is refused), the conversation the call created is connected as text chat. Later new chats in the same view behave as `agentSpeaksFirst` says. A headless UI gets the same with `createNew(undefined, { eager: false })` followed by `start()`.

New `classNames` keys on `<ChatInput />` (`classNames.input.*` on `<ChatView />`, `classNames.view.input.*` on `<ChatPanel />`): `callButton`, `callBar`, `callStatus`, `muteButton`, `endCallButton`. The CSS classes are `aj-input-call*`; the "On call" dot uses the new `--aj-success` token and the hang-up button uses `--aj-destructive`.

### Headless: `useVoiceCall()`

```tsx
import { useChat, useVoiceCall } from '@ajentify/chat';

function CallControls() {
  const { enabled, supported, available, status, isMuted, error, start, end, toggleMute } =
    useVoiceCall();

  if (!enabled) return null; // voice is not turned on: no call UI at all
  if (status === 'idle') {
    return (
      <>
        <button
          disabled={!available}
          title={supported ? undefined : 'Calls are not available in this browser'}
          onClick={() => void start()}
        >
          Call
        </button>
        {error ? <p role="alert">{error}</p> : null}
      </>
    );
  }
  return (
    <>
      <span>{status === 'active' ? 'On call' : status === 'connecting' ? 'Connecting…' : 'Ending…'}</span>
      <button disabled={status !== 'active'} onClick={toggleMute}>{isMuted ? 'Unmute' : 'Mute'}</button>
      <button disabled={status === 'ending'} onClick={() => void end()}>Hang up</button>
    </>
  );
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `enabled` | `boolean` | Voice is turned on in the provider config (`voice: { enabled: true }`). `false`: show no call UI |
| `supported` | `boolean` | This browser can make a call (`RTCPeerConnection` and `navigator.mediaDevices`). Always `false` during server rendering and hydration, then the real answer |
| `available` | `boolean` | `start()` would start a call right now: `enabled`, `supported`, no call is running, and the chat is a new chat or an idle conversation. With `enabled` and `supported` both `true`, `false` means "not right now" (the agent is answering a text message, or a call is already up: render in-call controls from `status`) |
| `status` | `'idle' \| 'connecting' \| 'active' \| 'ending'` | Where the call is |
| `isMuted` | `boolean` | Microphone muted |
| `error` | `string \| null` | Why the last call could not start or ended by itself, as a sentence for the user. Reset by the next `start()`. Also sent to `onError` |
| `start()` | `() => Promise<void>` | Start a call. On a new chat the conversation is created first, without sending a message. Resolves when the call is up or has failed; never rejects |
| `end()` | `() => Promise<void>` | Hang up, reconnect text chat and reload the conversation. Resolves when `status` is `'idle'` |
| `toggleMute()` | `() => void` | Mute / unmute |

The hook is safe to call when voice is not enabled and during server rendering (it reports `available: false` and `supported: false`; `enabled` is the same on the server and in the browser). It works under React StrictMode.

While a call is up:

- `useChat().status` is the new value **`'in_call'`** (the chat's own WebSocket is closed for the duration; the voice socket feeds the same store).
- `useChat().messages` receives the call's transcripts (`sender: 'human'` / `'ai'` text messages) and tool calls, in the same shapes as text chat, so existing renderers work unchanged.
- `useChat().send(text)` sends the text to the agent on the call and adds it to the list. It rejects while the call is still connecting.
- `useChat().cancel()` has nothing to cancel, and `isWaitingForResponse` stays `false` (the agent answers aloud).
- `useChat().usage` is not updated; it is refreshed from the server when the call ends.

`<ChatView />` ends the call when it unmounts. A headless UI manages that itself: call `end()` when your call controls go away. A call also ends on its own when the conversation changes (`createNew()`, `switchTo()`, `clearCurrent()`, `deleteContext()` of the current conversation, `useChat().disconnect()`) and when the provider unmounts. `createNew()` is normally a no-op on a chat that is still empty; during a call it never is: it ends the call and starts a new chat.

The underlying store is `useAjentifyStores().voiceCall` (`VoiceCallStore`; built by `createVoiceCallStore` inside `createStores`).

## Theming

Every visual surface is themed through **plain CSS custom properties** under the `--aj-*` namespace. v0.2 ships them as **full CSS colors** (not HSL channels), so any color format works — `oklch(...)`, `#hex`, `rgb(...)`, `hsl(...)`. Alpha modulation is done internally via `color-mix(...)`.

```css
:root {
  --aj-primary: oklch(0.55 0.18 270);
  --aj-radius: 1rem;
}
.dark {
  --aj-background: #0a0a0a;
  --aj-foreground: #fafafa;
}
```

Layout / spacing knobs are CSS variables too:

```css
:root {
  --aj-panel-width: 480px;
  --aj-messages-padding-x: 1.5rem;
  --aj-messages-padding-y: 2rem;
  --aj-messages-gap: 1rem;
  --aj-bubble-padding-x: 1rem;
  --aj-bubble-padding-y: 0.625rem;
  --aj-bubble-radius: 1.25rem;
  --aj-prose-font-size: 0.9375rem;
}
```

### shadcn / Radix Themes / Mantine bridge

Hand the chat your host's CSS variables — full colors pass through directly:

```tsx
<AjentifyProvider config={{ onAjentifyProxyRequest, themeBridge: 'shadcn' }}>
```

Or supply a custom map:

```tsx
themeBridge={{
  tokens: {
    background: '--mantine-color-body',
    foreground: '--mantine-color-text',
    primary:    '--mantine-color-blue-6',
    border:     '--mantine-color-default-border',
  },
}}
```

### Per-slot overrides

Every component still accepts a `classNames` prop for one-off tweaks; in most apps the CSS variables alone are enough.

## SSR / Next.js

All components and hooks that touch browser APIs are marked `"use client"`. Put `<AjentifyProvider>` inside a client component near the root. `TokenStreamingClient`, the types, and `@ajentify/chat/server` are server-safe.
