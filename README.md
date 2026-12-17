# Local Agent Flow

A **local, zero-API-key visual DAG workflow orchestrator** that connects the AI coding agents already installed and authenticated on your machine (**Codex**, **Antigravity**, **Claude Code**, and any custom CLI agent) into customizable, observable workflows.

- **Zero runtime backend dependencies** (Node.js ≥ 20.12 / 22 / 24 LTS built-ins only)
- **Zero extra API keys** — reuses your existing local CLI subscriptions
- **3 Ready-to-Run Starter Flows** — `codex-claude-audit` (`Codex → Claude Code → Codex Audit`), `codex-antigravity-audit` (`Codex → Antigravity → Codex Audit`), and `parallel-dual-review` (`Antigravity + Claude → Codex Synthesis`)
- **Visual Flow Studio (React Flow)** — drag & drop custom flows, swap node adapters in 1 click, pin or reuse Conversation IDs across steps, and watch every node run live
- **Safety-first core** — strict DAG validation, cross-run workspace locks, verified process-tree cancellation (`STOP`), repo-trust isolation, and authenticated localhost UI (`127.0.0.1`)
- **4 clean extension seams** — plug in new CLI agents with a 15-line JSON file or a small JS adapter without touching core code

---

## Quick Start

```bash
# 1. Check detected local agents (Codex, Antigravity, Claude Code, presets)
node bin/cli.mjs doctor

# 2. Launch the Visual Flow Studio on http://127.0.0.1:4789
node bin/cli.mjs ui

# 3. (Optional) Register the universal MCP server into Codex & Antigravity
node bin/cli.mjs install
```

### Run directly from CLI
```bash
# Works out of the box with Codex + Claude Code (or codex-antigravity-audit / parallel-dual-review)
node bin/cli.mjs run codex-claude-audit \
  --project /path/to/your/repo \
  --task "Add input validation to the signup endpoint and add unit tests"
```

---

## Architecture Overview

1. **Authoritative Run Supervisor (`src/core/supervisor.mjs`):** Single state machine (`QUEUED → RUNNING → SUCCEEDED / FAILED / CANCELLING → CANCELLED / UNKNOWN`) with durable JSON + NDJSON journals under `~/.local-agent-flow/runs/`.
2. **Cross-Run Workspace Locks (`src/core/locks.mjs`):** Shared locks for verified `read-only` nodes; exclusive locks for `write` / `advisory` nodes across all concurrent UI, CLI, and MCP runs.
3. **Adapter Contract v1 (`src/adapters/`):** Handle-based lifecycle (`start(ctx, emit) → { result, cancel }`) with honest `readOnlyEnforcement` declarations (`enforced` | `advisory` | `none`).
4. **Decoupled Callback Router (`src/integrations/callbacks.mjs`):** Delivers completion reports strictly to an explicit originating host/thread (never infers threads across projects).
5. **Hardened Localhost Studio (`src/server/http_server.mjs`):** Loopback-only (`127.0.0.1`), exact `Host` & `Origin` validation, `HttpOnly; SameSite=Strict` session cookie + `X-Flow-Token` CSRF header on reads, streams, and mutations, plus `CSP` + `frame-ancestors 'none'`.

---

## Extending & Using Local Agent Flow

- **AI Agent Guide (Codex / Antigravity / Claude Code setup & rules):** see [docs/agent-guide.md](./docs/agent-guide.md)
- **Conversation Wiring (how conversations/threads connect across nodes & callbacks):** see [docs/conversation-wiring.md](./docs/conversation-wiring.md)
- **Add a new AI CLI agent (15-line JSON or JS module):** see [docs/creating-adapters.md](./docs/creating-adapters.md)
- **Write or share custom `.flow.json` DAGs:** see [docs/flow-schema.md](./docs/flow-schema.md)
- **Hands-free permissions setup (Codex / Antigravity / Claude):** see [docs/permissions.md](./docs/permissions.md)

## License

MIT — see [LICENSE](./LICENSE).
