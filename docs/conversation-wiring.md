# Conversation Wiring — How Conversations Connect Across Agents

When you have multiple chats open in **Codex**, **Antigravity**, and **Claude Code**, `local-agent-flow` never guesses which conversation belongs to which task. Every link is **explicit, recorded in `state.json`, and visible in the Visual Flow Studio**.

---

## The 3 Layers of Conversation Linking

```text
[Origin Chat]                         (Layer 3: origin.host + origin.threadId)
     │  flow_run(...)
     ▼
┌────────────────────────────── Run ID: run_xxx ──────────────────────────────┐
│                                                                             │
│  Node 1: spec (codex)            ──► captures 🧵 T1 (new or pinned)         │
│       │  DAG edge ({{prev.output}})                                         │
│       ▼                                                                     │
│  Node 2: build (antigravity)     ──► captures 🧵 A1 (new or pinned)         │
│       │  DAG edge ({{nodes.spec.output}}, {{nodes.build.output}})           │
│       ▼                                                                     │
│  Node 3: audit (codex)           ──► reuseSessionFrom: "spec" ⇒ resumes 🧵 T1│
│                                                                             │
└─────────────────────────────────────┬───────────────────────────────────────┘
                                      │  Callback (ONLY if origin.threadId set)
                                      ▼
                            [Origin Chat 🧵 origin]
```

### Layer 1: Node-to-Node Data Passing (Automatic via DAG Edges)
- Every arrow `A → B` drawn in Visual Flow Studio (or in `edges[]`) connects **Node A's output** to **Node B's prompt** via `{{prev.output}}` (single parent) or `{{nodes.<id>.output}}` (multi-parent fan-in).
- By default, each node spawns a **fresh conversation** (`sessionSource: "new"`) so unrelated runs never mix context.
- As soon as an adapter starts, it emits `init { sessionId }` and persists the real conversation/thread UUID into `~/.local-agent-flow/runs/<runId>/state.json` under `nodes.<id>.sessionId`.

### Layer 2: Same-Agent Conversation Continuity (`reuseSessionFrom` & `sessionId`)
You have **two deterministic ways** to keep using the exact same conversation instead of creating a new one:

1. **Within the same flow (`reuseSessionFrom`):**
   - Set `"reuseSessionFrom": "spec"` on a downstream node using the **same adapter** (for example, `audit` reusing `spec`'s Codex thread in `codex-antigravity-audit.flow.json`).
   - In Visual Flow Studio: click a node → choose **Reuse chat from node** in the right inspector.
   - The DAG validator enforces that the referenced node is an upstream ancestor with the **same adapter**.
   - At runtime, Node 3 automatically resumes Node 1's captured conversation (`codex exec resume <T1>`, `agy --resume <A1>`, or `claude --resume <C1>`).

2. **Pinning an existing external conversation (`sessionId`):**
   - **In Visual Flow Studio:** click any node → paste an existing UUID into **Conversation ID (optional)** (shown as `📌 a1b2c3d4` on the node card).
   - **Per-run via MCP (`flow_run`):** pass `node_overrides: { "<nodeId>": { "sessionId": "<uuid>" } }`.
   - **Safety lock:** Whenever a `sessionId` is pinned or reused, `RunSupervisor` acquires an exclusive cross-run `session-lock` so two concurrent runs can never corrupt the same conversation.

### Layer 3: Connecting Back to the Originating Chat (`origin` → Callback)
- When an agent calls `flow_run`, it can pass explicit `origin_host` + `origin_thread_id`.
- On completion, `CallbackRouter` sends the summary (including the full `Conversations: spec(codex:...) -> build(antigravity:...) -> audit(codex:...)` chain) **strictly back to that exact `origin_thread_id`**.
- If `origin_thread_id` is omitted (e.g. launched from UI or CLI), no callback is guessed — the full report and all captured `sessionId`s remain saved locally and visible in the Dashboard.

---

## How to See Which Conversation Connected to Which

1. **In Visual Flow Studio (`node bin/cli.mjs ui`):**
   - **Top Live Banner** shows `Origin: <host> · 🧵 <originId> → <callbackState>`.
   - **Every Node Card** displays its live short conversation badge: `🧵 a1b2c3d4` (captured), `📌 a1b2c3d4` (pinned), or `🔗 spec` (reused from upstream node).
   - **Click any Node** during/after a run to see the full **Conversation ID** with a **Copy ID** button and exact **Links** (`spec → build → audit`).
2. **Via MCP (`flow_status({ run_id })`):**
   - Returns `origin`, `callback`, and `nodes.<id>.sessionId` + `nodes.<id>.sessionSource` (`"new"`, `"pinned"`, or `"reused:<nodeId>"`).
3. **In Saved Reports (`~/.local-agent-flow/runs/<runId>/nodes/<nodeId>/attempt-1/report.md`):**
   - Header includes `Run ID`, `Node ID`, `Effective Model`, and `Session ID`.

---

## Where to Find a Conversation / Thread ID in Each Tool

| Agent | Conversation ID Format | How to Get It |
| :--- | :--- | :--- |
| **Codex** | Thread UUID (`1111...`) | Copy from Visual Flow Studio (`Copy ID`), `flow_status`, or Codex CLI `exec --json` (`thread_id`). |
| **Antigravity** | Conversation UUID (`aaaa...`) | Copy from Visual Flow Studio (`Copy ID`), `flow_status`, or Antigravity conversation folder name under `~/.gemini/antigravity/brain/<uuid>`. |
| **Claude Code** | Session UUID | Copy from Visual Flow Studio (`Copy ID`), `flow_status`, or `claude --resume` session picker (`session_id`). |

---

## Automatic Cleanup of Temporary One-Shot Chats (`cleanupSessions`)

Without cleanup, every automated run would leave behind cluttering one-shot chats in Codex, Antigravity, and Claude Code.

By default, every flow uses `"cleanupSessions": "on_success"`:
1. **When the full flow (including the final Audit step) finishes `SUCCEEDED`:**
   - All node outputs, prompts, and git diffs are permanently saved in `~/.local-agent-flow/runs/<runId>/nodes/<nodeId>/attempt-1/report.md`.
   - `RunSupervisor` automatically deletes ONLY temporary conversations spawned fresh by that run (`sessionSource === "new"`):
     - **Codex:** `codex delete --force <sessionId>` (or `--ephemeral` under `"always"`)
     - **Antigravity:** `agy conversations clean --yes <sessionId>`
     - **Claude Code:** `--no-session-persistence` on standalone fresh nodes
2. **Hard Safety Guarantees:**
   - **Never** deletes `origin.threadId` (the main chat that called `flow_run`).
   - **Never** deletes `sessionSource === "pinned"` (existing conversations you explicitly pinned).
   - If a run **FAILS** under `"on_success"`, the failed chat is kept alive so you can inspect or `--resume` it to debug, then clean up later with `node bin/cli.mjs clean` (or `flow_clean` / the `🧹 Clean temp chats` button in Studio).
