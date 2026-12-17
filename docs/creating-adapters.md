# Creating Custom Adapters

Drop user-global adapters into `~/.local-agent-flow/adapters/` (`%USERPROFILE%\.local-agent-flow\adapters\` on Windows).

> **Security Note:** Built-in adapter IDs (`codex`, `antigravity`, `claude-code`, `preset-cmd`) are reserved and cannot be overridden. Project-local executable adapters are disabled by default so cloning an untrusted repository can never execute code.

---

## Option 1: Zero-Code Declarative JSON Adapter (`*.json`)

Best for any CLI agent that accepts a prompt on `stdin` (or argv) and prints text, JSON, or NDJSON.

Save as `~/.local-agent-flow/adapters/gemini-cli.json`:

```json
{
  "schemaVersion": 1,
  "id": "gemini-cli",
  "name": "Gemini CLI",
  "icon": "✨",
  "binary": {
    "win32": "gemini.cmd",
    "default": "gemini"
  },
  "args": ["-p", "-"],
  "promptViaStdin": true,
  "outputFormat": "text",
  "envAllowlist": ["PATH", "HOME", "USERPROFILE", "GEMINI_API_KEY"]
}
```

Core handles spawning, UTF-8 streaming, timeouts, process-tree cancellation, and git diff attribution automatically. Declarative adapters are always reported honestly as `readOnlyEnforcement: "advisory"`.

---

## Option 2: JavaScript Adapter (`*.mjs` — Adapter Contract v1)

For full streaming tool events, session resumption, and enforced read-only flags:

```js
import { spawnManagedProcess, whichBinarySync } from "local-agent-flow/src/core/process.mjs";

export default {
  apiVersion: 1,
  id: "opencode",
  name: "OpenCode",
  icon: "🔷",

  capabilities: {
    access: ["read-only", "write"],
    readOnlyEnforcement: "advisory", // "enforced" | "advisory" | "none"
    streaming: "text",               // "ndjson" | "text" | "none"
    cancellation: "process-tree",
    resume: false,
  },

  async detect() {
    const bin = whichBinarySync("opencode");
    return { available: Boolean(bin), binaryPath: bin, version: null };
  },

  start(ctx, emit) {
    const bin = whichBinarySync("opencode");
    const handle = spawnManagedProcess({
      binary: bin,
      args: ["run"],
      cwd: ctx.projectPath,
      stdinText: ctx.prompt,
      timeoutMs: ctx.timeoutMs,
      onStdoutLine: (line) => emit({ type: "text_delta", delta: line + "\n" }),
    });

    const result = handle.done.then((res) => ({
      status: res.cancelled ? "CANCELLED" : res.code === 0 ? "SUCCESS" : "ERROR",
      exitCode: res.code,
      signal: res.signal,
      errorCode: res.code === 0 ? null : "NON_ZERO_EXIT",
      output: res.stdout.trim(),
      artifactPaths: [],
      sessionId: null,
      effectiveModel: ctx.model || null,
      usage: null,
      error: res.code === 0 ? null : res.stderr.trim(),
    }));

    return { result, cancel: (reason) => handle.cancel(reason) };
  },
};
```
