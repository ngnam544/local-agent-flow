---
name: local-agent-flow
description: Delegate tasks across local AI coding agents (Codex, Antigravity, Claude Code, custom CLI adapters) via the local-agent-flow MCP server with strict fire-and-stop token hygiene and explicit conversation wiring.
---

# Local Agent Flow — Agent Skill

Use this skill whenever the user asks you to delegate work to another local AI agent, run a multi-agent workflow (e.g. `Codex -> Antigravity -> Codex Audit` or `Parallel Dual Review`), or inspect/stop a running flow.

## Tools Available (`local-agent-flow` MCP server)
- `flow_list({ project_path? })` — list available flows and installed local adapters.
- `flow_run({ flow_id, project_path, input, origin_host?, origin_thread_id?, node_overrides? })` — persist and dispatch a flow asynchronously.
- `flow_status({ run_id? })` — inspect a specific run (including every node's `sessionId`, `reportFile`, `git`, and `callback.state`) or list the 10 most recent runs.
- `flow_stop({ run_id, reason? })` — request verified process-tree cancellation.
- `flow_clean({ run_id? })` — delete temporary flow-spawned CLI chats on demand (note: flows with `cleanupSessions: "on_success"` already auto-clean temporary chats right when the run succeeds, while never touching pinned chats or `origin_thread_id`).

## Hard Rules (MUST FOLLOW)

1. **Discover first, never guess:** Call `flow_list` before dispatching if you are unsure of the exact `flow_id` or which adapters are installed.
2. **Fire-and-STOP (Zero Token Burn):**
   - `flow_run` returns `status: "DISPATCHED"` immediately with `run_id` and `dashboard_url`.
   - **STOP your turn immediately** after confirming dispatch to the user (include `run_id` and `dashboard_url`).
   - **NEVER** loop, sleep, or repeatedly poll `flow_status` waiting for completion.
3. **Explicit Conversation Wiring (Never Guess Threads):**
   - **Callback back to THIS chat:** Pass `origin_host` (`"codex"` | `"antigravity"` | `"claude-code"`) and `origin_thread_id` ONLY when you know the exact current conversation/thread UUID. If you do not know it, omit `origin_thread_id` (the report is still saved locally and visible in the Dashboard).
   - **Continue a specific downstream conversation:** When the user asks to continue an existing conversation in a downstream agent (or gives you a conversation/thread UUID), pass it via `node_overrides`:
     ```json
     {
       "build": { "sessionId": "<target-conversation-uuid>", "model": "optional-model" }
     }
     ```
   - **Check which conversation ran where:** Call `flow_status({ run_id })` once after completion — each node entry exposes `nodes.<id>.sessionId`, `nodes.<id>.sessionSource` (`"new"`, `"pinned"`, or `"reused:<nodeId>"`), and `nodes.<id>.reportFile`.
4. **One-Loop Discipline on Completion Callback:**
   - When you receive a `[LOCAL-AGENT-FLOW CALLBACK | run=...]` message, inspect the actual workspace files / `git diff` and report a concise **PASS / PASS WITH NOTES / FAIL** verdict to the user.
   - **NEVER** automatically re-dispatch another `flow_run` from a callback unless the user explicitly instructs you to retry.
