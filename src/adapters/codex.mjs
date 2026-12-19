import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { probeBinaryVersion, resolveCodexBinary } from "../core/binaries.mjs";
import { truncateText } from "../core/paths.mjs";
import { spawnManagedProcess } from "../core/process.mjs";

const execFileAsync = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default {
  apiVersion: 1,
  id: "codex",
  name: "Codex",
  icon: "🧠",

  capabilities: {
    access: ["read-only", "write"],
    readOnlyEnforcement: "enforced",
    streaming: "ndjson",
    cancellation: "process-tree",
    resume: true,
    cleanup: true,
  },

  async detect(ctx = {}) {
    const bin = resolveCodexBinary(ctx.userConfig?.binaries);
    const version = bin ? probeBinaryVersion(bin, ["--version"]) : null;
    return {
      available: Boolean(bin),
      binaryPath: bin,
      version,
      detail: bin ? "codex CLI (exec --json)" : "Install OpenAI Codex Desktop or CLI",
    };
  },

  start(ctx, emit) {
    const codexBin = resolveCodexBinary(ctx.userConfig?.binaries);
    if (!codexBin) {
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
          error: "OpenAI Codex CLI (codex) not found.",
        }),
        cancel: async () => ({ confirmed: true }),
      };
    }

    const lastMsgFile = path.join(ctx.artifactDir, "codex_last_message.md");
    const sandboxFlag = ctx.access === "read-only" ? "read-only" : "workspace-write";

    const useEphemeral = Boolean(!ctx.sessionId && ctx.ephemeral);
    const args = [];
    if (ctx.sessionId) {
      args.push("exec", "resume", ctx.sessionId, "--json", "-o", lastMsgFile, "--skip-git-repo-check");
      if (ctx.model) args.push("-m", ctx.model);
      args.push("-");
    } else {
      args.push(
        "exec",
        "-C",
        ctx.projectPath,
        "-s",
        sandboxFlag,
        "--json",
        "-o",
        lastMsgFile,
        "--skip-git-repo-check"
      );
      if (useEphemeral) args.push("--ephemeral");
      if (ctx.model) args.push("-m", ctx.model);
      args.push("-");
    }

    let sessionId = ctx.sessionId || null;
    let lastAgentText = "";
    let usage = null;

    const handle = spawnManagedProcess({
      binary: codexBin,
      args,
      cwd: ctx.projectPath,
      stdinText: ctx.prompt,
      startupTimeoutMs: ctx.startupTimeoutMs ?? 45000,
      timeoutMs: ctx.timeoutMs ?? 0,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }
        if (evt.thread_id && !sessionId) {
          sessionId = evt.thread_id;
          emit({ type: "init", sessionId, cwd: ctx.projectPath });
        }
        if (evt.type === "item.started" && evt.item) {
          if (evt.item.type === "command_execution") {
            emit({
              type: "tool_start",
              toolName: "command_execution",
              summary: truncateText(evt.item.command || "", 140),
            });
          } else if (evt.item.type === "file_change") {
            emit({ type: "tool_start", toolName: "file_change", summary: "Editing files" });
          }
        } else if (evt.type === "item.completed" && evt.item) {
          if (evt.item.type === "agent_message" && evt.item.text) {
            lastAgentText = evt.item.text;
            emit({ type: "text_delta", delta: truncateText(evt.item.text, 2000) });
          } else if (evt.item.type === "command_execution") {
            emit({
              type: "tool_done",
              toolName: "command_execution",
              summary: truncateText(evt.item.command || "", 140),
            });
          } else if (evt.item.type === "file_change") {
            emit({ type: "tool_done", toolName: "file_change", summary: "Files updated" });
          }
        } else if (evt.type === "turn.completed" && evt.usage) {
          usage = evt.usage;
        }
      },
    });

    const result = handle.done.then((res) => {
      let finalOutput = lastAgentText;
      if (fs.existsSync(lastMsgFile)) {
        try {
          const fromFile = fs.readFileSync(lastMsgFile, "utf8").trim();
          if (fromFile) finalOutput = fromFile;
        } catch {
          // ignore
        }
      }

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
            : "CODEX_ERROR",
        output: finalOutput || "",
        artifactPaths: fs.existsSync(lastMsgFile) ? [lastMsgFile] : [],
        sessionId,
        ephemeral: useEphemeral,
        effectiveModel: ctx.model || null,
        usage,
        error:
          status === "SUCCESS"
            ? null
            : truncateText(res.stderr.trim() || `codex exited with code ${res.code}`, 2000),
      };
    });

    return {
      result,
      cancel: (reason) => handle.cancel(reason),
    };
  },

  async cleanupSession({ sessionId, projectPath, userConfig, ephemeral } = {}) {
    if (ephemeral) {
      return { cleaned: true, method: "codex_ephemeral" };
    }
    if (!sessionId || !UUID_RE.test(String(sessionId).trim())) {
      return { cleaned: false, method: "skip_non_uuid" };
    }
    const codexBin = resolveCodexBinary(userConfig?.binaries);
    if (!codexBin) {
      return { cleaned: false, method: "codex_delete", error: "codex binary not found" };
    }
    const cwd = projectPath && fs.existsSync(projectPath) ? projectPath : os.homedir();
    try {
      await execFileAsync(codexBin, ["delete", "--force", String(sessionId).trim()], {
        cwd,
        timeout: 15000,
        windowsHide: true,
      });
      return { cleaned: true, method: "codex_delete" };
    } catch {
      await execFileAsync(codexBin, ["archive", String(sessionId).trim()], {
        cwd,
        timeout: 15000,
        windowsHide: true,
      });
      return { cleaned: true, method: "codex_archive" };
    }
  },
};
