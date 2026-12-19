# AI Agent Guide (Codex, Antigravity, Claude Code)

This guide explains how **AI coding agents** connect to `local-agent-flow` over MCP and how to instruct them so they delegate cleanly, burn **zero polling tokens**, and wire the exact right conversations together.

---

## 1. One-Command Install (MCP + Bundled Agent Skill)

```bash
node bin/cli.mjs install
```

What this installs automatically:
- **Codex Desktop / CLI:**
  - Registers `[mcp_servers.local_agent_flow]` in `~/.codex/config.toml` (with timestamped backup).
  - Installs the official skill at `~/.codex/skills/local-agent-flow/SKILL.md`.
- **Antigravity Desktop / CLI:**
  - Installs the plugin at `~/.gemini/config/plugins/local-agent-flow/` (`plugin.json`, `mcp_config.json`, and `skills/local-agent-flow/SKILL.md`).
- **Claude Code CLI:**
  - Run the printed 1-line command:
    ```bash
    claude mcp add local-agent-flow -- node /abs/path/to/local-agent-flow/bin/cli.mjs mcp --host claude-code
    ```

Restart your agent app (or reload MCP servers) after installing.

---

## 2. The 4 Hard Rules for Every AI Agent

The bundled [src/templates/SKILL.md](../src/templates/SKILL.md) enforces four rules. If you use a custom agent or project-level `AGENTS.md` / `CLAUDE.md`, paste the block below:

```markdown
## Local Agent Flow Delegation Rules
1. Call `flow_list` first to confirm available `flow_id`s and installed adapters.
2. Dispatch with `flow_run` and **STOP YOUR TURN IMMEDIATELY** once it returns `status: "DISPATCHED"`.
   - Reply to the user with the `run_id` and `dashboard_url`.
   - NEVER sleep, loop, or poll `flow_status` waiting for the run to finish.
3. Pass explicit conversation wiring only when known:
   - Callback to THIS chat: `origin_host` + `origin_thread_id` (omit if unknown; never guess).
   - Continue a specific downstream chat: `node_overrides: { "<node_id>": { "sessionId": "<uuid>" } }`.
4. When a completion callback arrives (`[LOCAL-AGENT-FLOW CALLBACK ...]`), inspect the workspace / `git diff` and report a concise PASS / PASS WITH NOTES / FAIL verdict. Do not re-dispatch automatically unless the user asks.
```

---

## 3. Canonical MCP Tool Reference

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `flow_list` | List flows & detected local adapters | `project_path?` |
| `flow_run` | Durably dispatch a DAG asynchronously (returns immediately) | `flow_id`, `project_path`, `input`, `origin_host?`, `origin_thread_id?`, `node_overrides?` |
| `flow_status` | Read live/final run state, every node's `sessionId`, `reportFile`, `git` diff, and `callback.state` | `run_id?` (omit for 10 most recent runs) |
| `flow_stop` | Verified process-tree cancellation (`CANCELLING → CANCELLED`) | `run_id`, `reason?` |
| `flow_clean` | Delete temporary flow-spawned CLI chats on demand (auto-runs by default on `SUCCEEDED`) | `run_id?` (omit to sweep recent completed runs) |

### Example `flow_run` Call (Codex Delegating to Antigravity + Self Audit)

```json
{
  "flow_id": "codex-antigravity-audit",
  "project_path": "/abs/path/to/my-app",
  "input": "Add email validation to POST /signup and add unit tests.",
  "origin_host": "codex",
  "origin_thread_id": "11111111-2222-3333-4444-555555555555",
  "node_overrides": {
    "build": {
      "model": "default"
    }
  }
}
```

### Example Continuing an Existing Downstream Conversation

```json
{
  "flow_id": "codex-antigravity-audit",
  "project_path": "/abs/path/to/my-app",
  "input": "Fix the 2 edge cases noted in the previous audit.",
  "origin_host": "codex",
  "origin_thread_id": "11111111-2222-3333-4444-555555555555",
  "node_overrides": {
    "spec": { "sessionId": "11111111-2222-3333-4444-555555555555" },
    "build": { "sessionId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }
  }
}
```

---

## 4. Recommended 1-Loop Operating Pattern

```text
You (in Codex / Claude / UI)
   │
   ├─► flow_run(codex-antigravity-audit) ──► returns DISPATCHED immediately (0 polling tokens)
   │
   │   [Visual Flow Studio @ http://127.0.0.1:4789 shows live node status, conversation IDs & STOP button]
   │
   ◄── Completion Callback / Local Report (includes Conversation Chain + git diff + report paths)
   │
   └─► Final read-only review & verdict to User (1 loop done)
```

For full details on how conversations and threads link together across agents, see [docs/conversation-wiring.md](./conversation-wiring.md).
