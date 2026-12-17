# Safe Hands-Free Permissions Guide

`local-agent-flow` **never** modifies your host app permission files or bypasses security checks. Configure execution policies directly through each tool's official settings:

## 1. Antigravity (`agy` CLI & Desktop)
- **CLI baseline (`agy`):** `read-only` nodes run with `--mode plan`; `write` nodes run with `--mode auto`. Ensure your parent workspace directory is trusted in `~/.gemini/antigravity-cli/settings.json` (run `agy` once interactively in that folder and approve trust).
- **Antigravity Desktop App (optional):** In **Settings → Global Settings** (or per-project **Project Settings**), configure:
  - Tool Execution Policy: `Always Proceed` (or `Proceed in Sandbox`)
  - Non-Workspace File Access: `Allow` (if delegating to repositories not added as Antigravity projects)

## 2. OpenAI Codex
- `read-only` nodes run with `codex exec -s read-only`.
- `write` nodes run with `codex exec -s workspace-write`.
- Approve project trust via Codex Desktop App or `~/.codex/config.toml` (`[projects.'...'] trust_level = "trusted"`).

## 3. Claude Code
- `read-only` nodes run with `--permission-mode plan`.
- `write` nodes run with `--permission-mode acceptEdits`.

## 4. Approved Command Presets (`preset-cmd`)
Arbitrary shell execution is disabled by default. Configure named presets in `~/.local-agent-flow/config.json`:

```json
{
  "presets": {
    "test": { "command": "npm", "args": ["test"], "label": "npm test" },
    "pytest": { "command": "pytest", "args": ["-q"], "label": "pytest" }
  }
}
```
