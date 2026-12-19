# Flow Schema v1 (`*.flow.json`)

Workflows are strict, acyclic DAGs stored in `~/.local-agent-flow/flows/` (user-global) or `<project>/.agent-flow/flows/` (project-local pure data).

## Schema Fields

- `schemaVersion`: must be `1`
- `id`: safe identifier (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
- `name`, `description`: human-readable metadata
- `defaults`:
  - `timeoutSeconds`: `0` (unlimited, default) or positive integer
  - `globalPromptBudgetChars`: total character budget across all interpolated upstream outputs (default `24000`)
  - `cleanupSessions`: `"on_success"` (default — automatically deletes flow-spawned temporary CLI conversations once the entire flow succeeds, preserving pinned user chats and local `report.md` files), `"always"`, or `"keep"`
- `nodes[]`:
  - `id`, `adapter`, `label`, `role`, `access` (`"read-only"` | `"write"`)
  - `model` (optional), `preset` (for `preset-cmd` adapter)
  - `sessionId` (optional): pin an existing conversation/thread UUID for this node (`resume` mode)
  - `reuseSessionFrom` (optional): upstream ancestor node ID with the **same adapter** whose captured conversation ID will be reused automatically
  - `joinPolicy`: `"all_success"` (default) or `"all_settled"`
  - `position`: `{ x, y }` for the visual canvas
  - `promptTemplate`: prompt string with validated template variables
- `edges[]`: `{ id, source, target }` (cycles and self-loops are rejected)

## Template Variables

| Variable | Rule |
| :--- | :--- |
| `{{input}}` | User task input |
| `{{project_path}}` | Canonicalized workspace path |
| `{{prev.output}}`, `{{prev.report_file}}` | **Legal only when node has exactly 1 parent** |
| `{{nodes.<id>.output}}`, `{{nodes.<id>.report_file}}`, `{{nodes.<id>.status}}` | Required for fan-in nodes; `<id>` must be an upstream ancestor |
| `{{git.diff_stat}}`, `{{git.newly_touched}}` | Git diff summary from the deterministic last parent |

All upstream outputs are wrapped in `<<<UNTRUSTED_DATA ...>>>` delimiters and capped proportionally to `globalPromptBudgetChars`.
