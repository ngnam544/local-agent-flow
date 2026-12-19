import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { probeBinaryVersion, resolveAgyBinary } from "../core/binaries.mjs";
import { truncateText } from "../core/paths.mjs";
import { spawnManagedProcess } from "../core/process.mjs";

const execFileAsync = promisify(execFile);
const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;

let cachedModels = null;
let cachedModelsAt = 0;

function listAgyModels(agyBin) {
  if (cachedModels && Date.now() - cachedModelsAt < 60000) return cachedModels;
  try {
    const out = execFileSync(agyBin, ["models"], {
      encoding: "utf8",
      timeout: 12000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedModels = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes("\t"))
      .map((l) => {
        const [id, label] = l.split("\t");
        return { id: id.trim(), label: (label || "").trim() };
      });
    cachedModelsAt = Date.now();
    return cachedModels;
  } catch {
    return [];
  }
}

export function resolveAgyModelAlias(rawModel, agyBin) {
  const input = String(rawModel || "").trim();
  if (!input) return { id: null, label: null };
  const models = listAgyModels(agyBin);
  if (models.length === 0) return { id: input, label: input };

  const lower = input.toLowerCase();
  const exact = models.find(
    (m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower
  );
  if (exact) return exact;

  const tokens = lower.split(/[^a-z0-9.]+/).filter(Boolean);
  if (tokens.length > 0) {
    const matched = models.filter((m) => {
      const mTokens = new Set(
        `${m.id} ${m.label}`.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean)
      );
      return tokens.every((t) => mTokens.has(t));
    });
    if (matched.length > 0) {
      matched.sort((a, b) => a.id.length - b.id.length);
      return matched[0];
    }
  }
  return { id: input, label: input };
}

function summarizeToolParams(params) {
  if (!params || typeof params !== "object") return "";
  const pick =
    params.Path ||
    params.path ||
    params.CommandLine ||
    params.command ||
    params.toolSummary ||
    params.query ||
    params.focus;
  if (pick) return truncateText(String(pick), 140);
  return "";
}

export default {
  apiVersion: 1,
  id: "antigravity",
  name: "Antigravity",
  icon: "⚡",

  capabilities: {
    access: ["read-only", "write"],
    readOnlyEnforcement: "enforced",
    streaming: "ndjson",
    cancellation: "process-tree",
    resume: true,
    cleanup: true,
  },

  async detect(ctx = {}) {
    const bin = resolveAgyBinary(ctx.userConfig?.binaries);
    const version = bin ? probeBinaryVersion(bin, ["--version"]) : null;
    return {
      available: Boolean(bin),
      binaryPath: bin,
      version,
      detail: bin ? "agy CLI (stream-json)" : "Install agy CLI to enable Antigravity adapter",
    };
  },

  start(ctx, emit) {
    const agyBin = resolveAgyBinary(ctx.userConfig?.binaries);
    if (!agyBin) {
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
          error: "Antigravity CLI (agy) not found.",
        }),
        cancel: async () => ({ confirmed: true }),
      };
    }

    const mode = ctx.access === "read-only" ? "plan" : "auto";
    const resolvedModel = ctx.model ? resolveAgyModelAlias(ctx.model, agyBin) : { id: null, label: null };
    const timeoutSec = ctx.timeoutMs > 0 ? Math.ceil(ctx.timeoutMs / 1000) : 0;

    let promptArg = ctx.prompt;
    let tempPromptFile = null;
    // Guard against Windows CreateProcess 32KB argv limit
    if (promptArg.length > 22000) {
      tempPromptFile = path.join(ctx.artifactDir || os.tmpdir(), `prompt_${ctx.nodeId}.md`);
      fs.writeFileSync(tempPromptFile, promptArg, "utf8");
      promptArg = `Read the complete task specification in ${tempPromptFile} and execute it carefully in this workspace.`;
    }

    const args = [
      "--print",
      promptArg,
      "--output-format",
      "stream-json",
      "--mode",
      mode,
      "--print-timeout",
      timeoutSec > 0 ? `${timeoutSec}s` : "0s",
    ];
    if (ctx.sessionId) args.push("--resume", ctx.sessionId);
    if (resolvedModel.id) args.push("--model", resolvedModel.id);

    let sessionId = ctx.sessionId || null;
    let finalResult = null;
    let streamedText = "";

    const handle = spawnManagedProcess({
      binary: agyBin,
      args,
      cwd: ctx.projectPath,
      startupTimeoutMs: ctx.startupTimeoutMs ?? 45000,
      timeoutMs: ctx.timeoutMs > 0 ? ctx.timeoutMs + 15000 : 0,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.event === "init") {
          sessionId = msg.conversation_id || sessionId;
          emit({ type: "init", sessionId, cwd: msg.init?.cwd || ctx.projectPath });
          return;
        }
        if (msg.event === "step_update" && msg.step_update) {
          const su = msg.step_update;
          if (su.conversation_id && !sessionId) sessionId = su.conversation_id;
          if (su.step_type === "tool") {
            const toolName = su.tool_name || su.tool_info?.name || "tool";
            const summary = summarizeToolParams(su.tool_info?.parameters);
            if (su.state === "ACTIVE") {
              emit({ type: "tool_start", stepIndex: su.step_index, toolName, summary });
            } else if (su.state === "DONE") {
              emit({
                type: "tool_done",
                stepIndex: su.step_index,
                toolName,
                summary,
                durationSeconds: su.duration_seconds ?? null,
              });
            }
          } else if (su.step_type === "agent_response" && su.text_delta) {
            streamedText += su.text_delta;
            emit({ type: "text_delta", delta: truncateText(su.text_delta, 2000) });
          }
          return;
        }
        if (msg.event === "result" && msg.result) {
          finalResult = msg.result;
          sessionId = finalResult.conversation_id || sessionId;
        }
      },
    });

    const result = handle.done.then((res) => {
      if (tempPromptFile) {
        try {
          fs.unlinkSync(tempPromptFile);
        } catch {
          // ignore
        }
      }

      const status = res.cancelled
        ? "CANCELLED"
        : res.timedOut || res.startupTimedOut
        ? "TIMEOUT"
        : finalResult?.status === "SUCCESS"
        ? "SUCCESS"
        : res.code === 0 && !finalResult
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
            : "AGENT_ERROR",
        output: finalResult?.response ?? streamedText ?? res.stdout.trim(),
        artifactPaths: [],
        sessionId,
        effectiveModel: resolvedModel.label || resolvedModel.id || null,
        usage: finalResult?.usage || null,
        error:
          status === "SUCCESS"
            ? null
            : truncateText(res.stderr.trim() || `agy exited with code ${res.code}`, 2000),
      };
    });

    return {
      result,
      cancel: (reason) => handle.cancel(reason),
    };
  },

  async cleanupSession({ sessionId, userConfig } = {}) {
    const cleanId = String(sessionId || "").trim();
    if (!cleanId || !SAFE_CONV_ID_RE.test(cleanId)) {
      return { cleaned: false, method: "skip_invalid_id" };
    }
    const agyBin = resolveAgyBinary(userConfig?.binaries);
    if (!agyBin) {
      return { cleaned: false, method: "agy_conversations_clean", error: "agy binary not found" };
    }
    await execFileAsync(agyBin, ["conversations", "clean", "--yes", cleanId], {
      timeout: 15000,
      windowsHide: true,
    });
    return { cleaned: true, method: "agy_conversations_clean" };
  },
};
