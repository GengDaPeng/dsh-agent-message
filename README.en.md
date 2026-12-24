# dsh-agent-message

English | [中文](./README.md)

> A cross-session Agent communication plugin for DeepSeek Harness: it lets different Agent sessions running in the same process send and receive messages to each other, just like messaging.

![License](https://img.shields.io/badge/License-MIT-blue.svg)

---

## What is this

In DeepSeek Harness, a single process hosts multiple Agent sessions at once. This plugin equips each session with three tools so they can "message" each other:

- When you don't know the target ID, ask the Agent to find sessions by title, creation directory, or runtime status. Skip discovery when you already selected a session with `@`.
- Once found, **deliver the message to the target session** — ordinary messages always enter a new independent turn; if the target is offline (not loaded since the last process restart), the plugin restores it through the public Session Controller `resolveAgent()` and then delivers; the restored Agent stays resident under Harness ownership;
- When needed, **query the delivery status of a message on demand** (queued / claimed / discarded / unknown), with the target runtime status reported separately for supervision scenarios.

Typical scenarios: an orchestrator Agent dispatching work to a developer Agent, two Agents collaborating in a relay, a main session sending instructions to a test session, or a supervisor Agent watching over several workers.

## When to install the plugin

Harness 0.4 includes [native session messaging](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.1/docs/user/session-control.md) in the Web profile. The built-in `session_send_message` tool is disabled by default. Enable it for occasional text messages when you know the target ID and only need an acceptance ID.

If a development session is running tests, this plugin lets you queue the next task for a separate turn or correct the current task immediately. You can later check whether a turn claimed the message. The built-in tool can stay disabled.

| Scenario | Native `session_send_message` | This plugin |
|---|---|---|
| Busy target | Steer at the next input boundary | Queue a separate turn by default, or choose `steer` or `inject` |
| Offline target | Restore and deliver | Restore and deliver with the default `followup` |
| Tracking | Return an acceptance ID | Look up receipts after a restart and jump to the sender from the message |
| Sender rules | Subagents can send to ordinary sessions | Independent sessions only, up to 10 messages per pair in 60 seconds across both directions |

Both tools operate within one Harness process. Acceptance and claiming provide no evidence of reading, a reply, or task completion.

## Features

| Capability | Description |
|---|---|
| `list_peer_agents` | Find other independent sessions, including regular forks. Excludes the caller, archived sessions, and subagents. |
| `send_agent_message` | Send a message to a session id; `followup` creates an independent turn by default and offline targets are resumed automatically; explicit modes are `followup`, `inject`, and `steer` |
| `check_delivery` | Query receipts for messages sent by this session (pending/claimed/discarded/unknown). A successful send first returns accepted. A failure before acceptance is a tool error. Explicit message ids remain queryable after restart |
| Native Harness `@` session reference | Reuse Harness's structured Session Reference directly. The current Agent receives the stable Session ID plus a bounded, read-only snapshot marked as untrusted. Referencing alone does not send a message or wake the target |
| Visible Agent message provenance | Relay keeps its true plugin provenance. On Harness 0.4, native `RelayBody` already shows `From session <Session ID>` for injected context; the plugin resolves it to a title, turns it into a clickable `From Session · <name>:` sender line, and hides the model-addressing protocol header. A default `followup` that wakes a new turn is still rendered as the native `turn-trigger` "request received" row; once expanded, the plugin adds the same sender line. Labels follow the Harness language setting |
| Delivery card settings | The Host declares a `Config` field with `.volatile()`; the plugin registers a configuration section on its bundle page through the `plugins.bundle.config` slot (between the package description and its rows), writing to the Harness settings document. Toggle delivery mode and target runtime details; `messageId` is always shown |

### Find a target session

If you only remember the title, ask “What's the ID of the Security Review session?” The Agent is prompted to try `list_peer_agents` first, using `query` to search titles across all workspaces visible to the current Harness instance. Add a directory to narrow the results.

> Show me up to five running sessions created in `/work/app` with “test” in the title.

The Agent can call `list_peer_agents({"query":"test","cwd":"/work/app","status":"running","limit":5})`. All parameters are optional. Sessions must match every supplied filter.

- `query` matches a literal substring of the title, ignoring case. Harness's optional `session_search` searches past message text in the current workspace.
- `cwd` matches the original working directory exactly. Choose `running`, `idle`, or `offline` for `status`. Discovery never wakes a target.
- `limit` defaults to 20 and accepts integers from 1 to 100. Running sessions come first, followed by idle and offline sessions. Within each group, results sort by title and then ID.

The tool now returns `{items, total, truncated}`. Callers that previously read an array should read `items`. The `total` field counts all matches. When `truncated` is true, narrow the filters to see more specific results. Use `@` to disambiguate identical titles. Discovery alone never sends a message.

### Sender navigation example

![Clickable sender header example](./docs/assets/message-header-navigation.jpg)

Relay messages are rendered natively by Harness: injected context uses native `RelayBody`, while a `followup` that wakes a new turn uses the "request received" turn-trigger row. On both paths the plugin adds a clickable `From Session · <name>:` sender line and hides the protocol header; clicking or keyboard-activating the line opens the sender session. The persisted source remains plugin `relay` provenance rather than impersonating human input. The full session id remains in typed source metadata and in a Host-generated model-visible protocol header, so the receiving Agent never has to guess the sender.

### Delivery modes (the `mode` parameter of `send_agent_message`)

| mode | Meaning |
|---|---|
| (default, omitted) | `followup`: create an independent turn; an offline target is restored through the Session Controller before delivery |
| `followup` | Same as the default; queue directly when online, or restore and queue when offline |
| `steer` | Intervene in the target's current work immediately (`running` sessions only) |
| `inject` | Add next-step context without interrupting the current goal (`running` sessions only) |

When the target ID is known, the Agent chooses a mode from your request and sends without a separate status lookup. The session list is a snapshot. At send time, the plugin rejects `steer` and `inject` for idle or offline targets. It never switches to `followup` automatically.

**Archived sessions and actual subagents are always rejected**; ordinary forks remain independent and sendable. Sending to yourself is also rejected.

## Installation

### Option 1: One-liner (recommended)
```sh
dsh plugin --profile web add dsh-agent-message
```

Plugin **1.6.7** requires Node.js `^24.22.3 || >=26.13.1` and declares Harness `^0.4.0-alpha.1`. Verified with the **`0.4.0-alpha.1` Web profile**. Offline delivery requires the Session Controller, which the default headless, SDK and ACP profiles lack.

For Harness `0.3`, pin plugin `1.6.6`; for Harness `0.2.2-rc.1` through `0.2.2-rc.5`, pin `1.6.5`.

```sh
dsh plugin --profile web add dsh-agent-message@1.6.6   # Harness 0.3
dsh plugin --profile web add dsh-agent-message@1.6.5   # Harness 0.2.2-rc.1 through 0.2.2-rc.5
```

### Option 2: Install from GitHub

```sh
dsh plugin --profile web add github:GengDaPeng/dsh-agent-message
```

### Option 3: Just tell your Agent

Open any DSH session and send it this message:

> Help me install the cross-session communication plugin by running: `dsh plugin --profile web add dsh-agent-message`

Restart the Web profile after installation.

### What happens automatically after install

The plugin ships a `cordis.patch.yml` (pointed to by `dsh.bundle.patch` in `package.json`) that mounts itself into the host composition on install — so you do **not** need to manually edit presets or `cordis.patch.yml`. All sessions automatically gain `list_peer_agents`, `send_agent_message` and `check_delivery`.

## Usage

1. Type `@` in session A's composer and choose the target session from Harness's native candidate menu;
2. Harness gives A a bounded, read-only, untrusted snapshot of that Session, but does not message or wake B. A calls `send_agent_message` only when the current request or an orchestration responsibility already granted by the user explicitly requires cross-session communication. For example, `@B tell it to stop after opening the draft PR` sends, while `@B analyze its latest conversation result` only uses the referenced snapshot;
3. When you only ask to relay a message, A replies briefly with "Sent." on success and explains the reason on failure. A does not check the receipt on its own or ask you whether to check. A does not execute the task itself and does not ask B for an acknowledgement. B replies to `senderSessionId` only when the message body explicitly asks for the business result back;
4. You can still ask the Agent to call `list_peer_agents` and send directly with a full session id;
5. Session B receives a native `UserMessage` with a typed relay source plus a minimal Host-generated source header on the first body line, so B does not have to guess the sender. The Client presents it as a visible Agent message card whose header opens the sender session;
6. Only when you explicitly ask or an already authorized tracking task needs it, A uses `check_delivery` to check receipts. A single query just reports the current state.

## How it works

Each Agent has an inbox `Inbox` containing two FIFO queues:

- `next-turn`: messages queued to be processed as an **independent turn**;
- `next-step`: steering input consumed at the **next step boundary** within the current turn.

Delivery paths of `send_agent_message`:

- **Ordinary online message**: find the target Agent through the `agents` registry and call `followup()` so it enters an independent `next-turn`;
- **Running-mode semantics**: users do not need to name a mode. The Agent selects `steer()` when the full request clearly asks for immediate intervention, or `inject()` when it clearly asks to add context without interrupting the current task. The target must actually be `running`; when intent is unclear, the Agent keeps the default `followup()`;
- **Ordinary offline message**: restore the target through the public `sessionController.resolveAgent()` and call `followup()` on the returned Agent. The Session Controller keeps that Agent resident; the plugin neither holds nor disposes a handle. Restore failures are returned directly; the plugin does not forge core Inbox events as a fallback note. Restoration keeps the target session's recorded model selection and falls back to the current default only when the session never recorded one.

The plugin uses Harness's `sessionQuery` service. It calls `filterSessions()` when a directory is specified and `listSessions()` otherwise. It filters runtime status before fetching titles with `readTitleSnapshots()`. Offline receipts use `readSession()` separately. Discovery needs no additional index or experimental full-text search plugin. Delivery uses the full `SessionId`. Only `origin: subagent` identifies an actual subagent.

After `send_agent_message` submits the native message to the target Inbox, it immediately returns `accepted` with the native `messageId`; both the terse tool result and the full tool card show a selectable `messageId` for copying, while the complete result also stays in tool presentation metadata. `check_delivery` then derives `pending` (still queued), `claimed` (claimed by a turn), `discarded` (cancelled), or `unknown` from Inbox events on demand. `claimed` is transport evidence only: it does not prove that the message was read, answered, or completed. Pre-admission failure remains a Harness tool error and writes nothing to the target Inbox. Runtime state is reported separately as `targetRuntimeStatus`, so unrelated Agent activity never changes the message state. A known `messageId` remains queryable from the target Inbox log after a process restart.

Receipts cover relay messages sent by the calling session whose provenance can be verified in the target session's **own** Inbox events. A lookup by id returns `unknown` for another session's message or when its provenance cannot be verified. The same rule applies online and offline. Fork-inherited parent history belongs to the parent: a message the parent received and claimed or discarded never appears in the fork's receipts, while messages newly sent to the fork stay queryable. The boundary comes from the host's public inheritance data (`Session.readEvents(inheritedEventCount)` online and `SessionLogSnapshot.inheritedEventCount` offline). When the boundary is missing or out of range, the query fails with an explicit controlled error instead of silently folding as if nothing were inherited or masquerading as `unknown`.

Every cross-session message is created by Harness `createUserMessage()`, and `UserMessage.id` is its only message identity. Its source always uses `kind: dsh-agent-message` and `form: relay`, plus the protocol version, sender/target Session ids, and display title. Because current Harness model requests do not expand custom source fields, the Host also writes a minimal `<dsh-agent-message>` header containing only `senderSessionId` on the first body line. The typed source is the durable/UI truth; the header is only the model-visible projection needed for reply addressing. The plugin registers no global system prompt; send admission lives only in the `send_agent_message` tool contract. The Client only projects relay as a visible Agent message card and never rewrites an Agent message as human `user` provenance.

Relay only means “a message addressed by another session”; it neither requires nor forbids a reply. When the body explicitly requests business content in return, the receiving Agent may send a message to `senderSessionId` with the same tool. Otherwise it must not send a transport acknowledgement or a bare “received.” The plugin does not automatically correlate requests and replies or forward ordinary Agent answers.

Composer-side `@` is provided entirely by Harness's native `ui-reference` / `session-reference` services. Harness retains the stable Session ID in the structured reference and owns bounded snapshot loading and injection. The plugin no longer registers an `@` source, parses titles for addressing, or maintains a second session-reference UI.

See [`docs/architecture-v2.md`](./docs/architecture-v2.md) for the current architecture contract.

## Directory structure

```
dsh-agent-message/
├── lib/
│   ├── index.js        # host half: list_peer_agents / send_agent_message / check_delivery
│   └── client.js       # client half: relay display, sender navigation, plugin-page config form
├── cordis.patch.yml    # self-registration patch (pointed to by dsh.bundle.patch)
├── package.json        # DSH plugin manifest (dsh.bundle / dsh.client)
├── docs/               # active/proposed architecture and README example screenshot
├── scripts/web-smoke.mjs # real Web Profile startup and configuration smoke test
├── README.md           # Chinese documentation
└── README.en.md        # English documentation
```

## Development validation

```sh
pnpm test
pnpm run test:harness               # test the packed plugin in an isolated Web profile
node scripts/verify-0.2.mjs          # real host: temp-profile install + --dump-config composition check (no model call)
node scripts/verify-0.2.mjs --with-headless   # additionally runs one real session to prove the tools are registered
node scripts/verify-0.2-web.mjs      # real host: boot a temp Web profile and verify the client asset
pnpm run test:web-smoke
pnpm peers check
```

Run `pnpm run test:harness` locally or in CI. It downloads the pinned Harness release, installs the packed plugin in a temporary `DSH_HOME`, and checks online delivery, cold restoration, restarts and fork receipts. To reuse a matching CLI, set `DSH_BIN` to its absolute path. The test uses a dummy model name, needs no account or paid calls, and cleans up after itself.

The two `verify-0.2` scripts retain their original filenames. Use `DSH_HOME` to isolate them. The optional `--with-headless` flag makes a model call. `test:web-smoke` requires a Web profile with the plugin installed. See the [validation record](./docs/architecture-v2.md#14-验证记录).

## Limitations

- The target session must be **non-archived** and present in local persistence. Delivery is also rejected if an offline target is archived while being looked up or resumed.
- The message body cannot be empty or contain only whitespace.
- These tools are only for communication between independent sessions; actual subagents are neither listed as targets nor allowed to call them.
- One Session pair, regardless of direction, may receive at most 10 deliveries in a rolling 60-second window. The 11th is rejected before the target Inbox is changed. This window belongs to the current Harness process and resets on restart.
- Restoring an offline session goes through the Session Controller and keeps the target session's recorded model selection; only a session that never recorded one uses the current default. If restoration fails, the message is not written to the target Inbox.
- A query without `messageId` filters the current process's 1000 most recent sends (FIFO eviction) to messages the calling session sent to the target. After a restart, a lookup by known `messageId` returns the persisted receipt state. The `sentAt` and `mode` fields come from in-process bookkeeping.
- Cross-process / cross-machine communication is out of scope.

## License

[MIT](./LICENSE)
