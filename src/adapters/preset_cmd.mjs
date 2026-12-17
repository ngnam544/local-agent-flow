import { truncateText } from "../core/paths.mjs";
import { spawnManagedProcess, whichBinarySync } from "../core/process.mjs";

/**
 * Approved Command Preset Adapter (replaces unrestricted shell execution).
 * Only executes named presets explicitly defined in ~/.local-agent-flow/config.json
 * (defaults: test, lint, build) with fixed argument arrays and zero shell interpolation.
 */
export default {
  apiVersion: 1,
  id: "preset-cmd",
  name: "Command Preset",
  icon: "🧪",

  capabilities: {
    access: ["write"], // Tests/builds may write caches, artifacts, or lockfiles
    readOnlyEnforcement: "none",
    streaming: "text",
    cancellation: "process-tree",
    resume: false,
  },

  async detect(ctx = {}) {
    const presets = ctx.userConfig?.presets || {};
    const names = Object.keys(presets);
    return {
      available: names.length > 0,
      binaryPath: "presets",
      version: `${names.length} presets`,
      detail: `Approved presets: ${names.join(", ") || "(none)"}`,
    };
  },

  start(ctx, emit) {
    const presets = ctx.userConfig?.presets || {};
    const presetName = ctx.preset || "test";
    const preset = presets[presetName];

    if (!preset || !preset.command || !Array.isArray(preset.args)) {
      return {
        result: Promise.resolve({
          status: "ERROR",
          exitCode: -1,
          signal: null,
          errorCode: "PRESET_NOT_APPROVED",
          output: "",
          artifactPaths: [],
          sessionId: null,
          effectiveModel: presetName,
          usage: null,
          error: `Preset "${presetName}" is not configured in ~/.local-agent-flow/config.json. Arbitrary shell commands are disabled for security.`,
        }),
        cancel: async () => ({ confirmed: true }),
      };
    }

    const bin =
      whichBinarySync(
        process.platform === "win32"
          ? [`${preset.command}.cmd`, `${preset.command}.exe`, preset.command]
          : [preset.command]
      ) || preset.command;

    emit({
      type: "tool_start",
      toolName: `preset:${presetName}`,
      summary: `${preset.command} ${preset.args.join(" ")}`,
    });

    const handle = spawnManagedProcess({
      binary: bin,
      args: preset.args.map(String),
      cwd: ctx.projectPath,
      startupTimeoutMs: ctx.startupTimeoutMs ?? 30000,
      timeoutMs: ctx.timeoutMs ?? 0,
      onStdoutLine: (line) => {
        if (line.trim()) emit({ type: "text_delta", delta: truncateText(line + "\n", 1000) });
      },
    });

    const result = handle.done.then((res) => {
      emit({
        type: "tool_done",
        toolName: `preset:${presetName}`,
        summary: `exit ${res.code}`,
      });
      const status = res.cancelled
        ? "CANCELLED"
        : res.timedOut || res.startupTimedOut
        ? "TIMEOUT"
        : res.code === 0
        ? "SUCCESS"
        : "ERROR";

      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n\n");
      return {
        status,
        exitCode: res.code,
        signal: res.signal,
        errorCode: status === "SUCCESS" ? null : "PRESET_FAILED",
        output: truncateText(combined, 16000),
        artifactPaths: [],
        sessionId: null,
        effectiveModel: preset.label || presetName,
        usage: null,
        error: status === "SUCCESS" ? null : `Preset "${presetName}" exited with code ${res.code}`,
      };
    });

    return {
      result,
      cancel: (reason) => handle.cancel(reason),
    };
  },
};
