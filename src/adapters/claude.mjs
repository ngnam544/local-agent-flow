import { probeBinaryVersion, resolveClaudeBinary } from "../core/binaries.mjs";
import { truncateText } from "../core/paths.mjs";
import { spawnManagedProcess } from "../core/process.mjs";

/**
 * Reference Adapter Contract v1 implementation for Claude Code CLI.
 * Uses documented headless streaming:
 *   claude -p --output-format stream-json --verbose --include-partial-messages
 */
export default {
  apiVersion: 1,
  id: "claude-code",
  name: "Claude Code",
  icon: "🟠",

  capabilities: {
    access: ["read-only", "write"],
    readOnlyEnforcement: "enforced",
    streaming: "ndjson",
    cancellation: "process-tree",
    resume: true,
    cleanup: true,
  },

  async detect(ctx = {}) {
    const bin = resolveClaudeBinary(ctx.userConfig?.binaries);
    const version = bin ? probeBinaryVersion(bin, ["--version"]) : null;
    return {
      available: Boolean(bin),
      binaryPath: bin,
      version,
      detail: bin
        ? "Claude Code CLI (stream-json)"
        : "Install Claude Code CLI (`npm i -g @anthropic-ai/claude-code`)",
    };
  },

  start(ctx, emit) {
    const claudeBin = resolveClaudeBinary(ctx.userConfig?.binaries);
    if (!claudeBin) {
      return {
        result: Promise.resolve({
          status: "ERROR",
          exitCode: -1,
          signal: null,
          errorCode: "BINARY_NOT_FOUND",
          output: "",
          artifactPaths: [],
          sessionId: null,
          effectiveModel: null,
          usage: null,
          error: "Claude Code CLI (claude) not found.",
        }),
        cancel: async () => ({ confirmed: true }),
      };
    }

    const useNoPersist = Boolean(!ctx.sessionId && (ctx.noPersist || ctx.ephemeral));
    const permissionMode = ctx.access === "read-only" ? "plan" : "acceptEdits";
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      permissionMode,
    ];
    if (useNoPersist) args.push("--no-session-persistence");
    if (ctx.sessionId) args.push("--resume", ctx.sessionId);
    if (ctx.model) args.push("--model", ctx.model);

    let sessionId = ctx.sessionId || null;
    let finalResultText = null;
    let streamedText = "";
    let usage = null;
    let effectiveModel = ctx.model || null;

    const handle = spawnManagedProcess({
      binary: claudeBin,
      args,
      cwd: ctx.projectPath,
      stdinText: ctx.prompt,
      startupTimeoutMs: ctx.startupTimeoutMs ?? 45000,
      timeoutMs: ctx.timeoutMs ?? 0,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.session_id && !sessionId) {
          sessionId = msg.session_id;
          emit({ type: "init", sessionId, cwd: ctx.projectPath });
        }
        if (msg.type === "stream_event" && msg.event?.type === "content_block_delta") {
          const delta = msg.event?.delta?.text;
          if (delta) {
            streamedText += delta;
            emit({ type: "text_delta", delta: truncateText(delta, 2000) });
          }
          return;
        }
        if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
          if (msg.message.model) effectiveModel = msg.message.model;
          for (const block of msg.message.content) {
            if (block.type === "tool_use") {
              emit({
                type: "tool_start",
                toolName: block.name || "tool",
                summary: truncateText(JSON.stringify(block.input || {}), 120),
              });
            }
          }
          return;
        }
        if (msg.type === "result") {
          if (typeof msg.result === "string") finalResultText = msg.result;
          if (msg.usage) usage = msg.usage;
        }
      },
    });

    const result = handle.done.then((res) => {
      const status = res.cancelled
        ? "CANCELLED"
        : res.timedOut || res.startupTimedOut
        ? "TIMEOUT"
        : res.code === 0
        ? "SUCCESS"
        : "ERROR";

      return {
        status,
        exitCode: res.code,
        signal: res.signal,
        errorCode:
          status === "SUCCESS"
            ? null
            : res.startupTimedOut
            ? "STARTUP_TIMEOUT"
            : res.timedOut
            ? "TIMEOUT"
            : res.cancelled
            ? "CANCELLED"
            : "CLAUDE_ERROR",
        output: (finalResultText ?? streamedText).trim(),
        artifactPaths: [],
        sessionId,
        ephemeral: useNoPersist,
        effectiveModel,
        usage,
        error:
          status === "SUCCESS"
            ? null
            : truncateText(res.stderr.trim() || `claude exited with code ${res.code}`, 2000),
      };
    });

    return {
      result,
      cancel: (reason) => handle.cancel(reason),
    };
  },

  async cleanupSession({ ephemeral } = {}) {
    if (ephemeral) {
      return { cleaned: true, method: "claude_no_session_persistence" };
    }
    return { cleaned: false, method: "unsupported_post_hoc" };
  },
};
