import fs from "node:fs";
import path from "node:path";
import { assertSafeId, truncateText } from "./paths.mjs";
import { spawnManagedProcess, whichBinarySync } from "./process.mjs";

const ALLOWED_OUTPUT_FORMATS = new Set(["text", "json", "ndjson"]);

/**
 * Validates and builds a restricted declarative JSON CLI adapter conforming
 * to Adapter Contract v1.
 * Security rules:
 * - Fixed executable resolution (no shell interpolation).
 * - Arguments must be an explicit array; prompt delivered via stdin by default.
 * - Cannot claim enforced read-only (always reported honestly as "advisory").
 * - Explicit envAllowlist only.
 */
export function createDeclarativeAdapter(def, sourcePath) {
  if (!def || typeof def !== "object") {
    throw new Error(`Invalid declarative adapter JSON in ${sourcePath}`);
  }
  if (def.schemaVersion !== 1) {
    throw new Error(`Adapter ${sourcePath}: schemaVersion must be 1`);
  }
  const id = assertSafeId(def.id, "adapter.id");
  const name = String(def.name || id).trim();
  const icon = String(def.icon || "🔌").slice(0, 4);
  const outputFormat = ALLOWED_OUTPUT_FORMATS.has(def.outputFormat)
    ? def.outputFormat
    : "text";

  if (!def.binary || (typeof def.binary !== "string" && typeof def.binary !== "object")) {
    throw new Error(`Adapter "${id}" must define binary`);
  }
  if (!Array.isArray(def.args)) {
    throw new Error(`Adapter "${id}" must define args as an array of strings`);
  }

  const promptViaStdin = def.promptViaStdin !== false;
  const envAllowlist = Array.isArray(def.envAllowlist)
    ? def.envAllowlist.map(String)
    : ["PATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "ComSpec", "SystemRoot"];

  function resolveBinary() {
    const candidate =
      typeof def.binary === "string"
        ? def.binary
        : def.binary[process.platform] || def.binary.default;
    if (!candidate) return null;
    if (path.isAbsolute(candidate)) {
      return fs.existsSync(candidate) ? candidate : null;
    }
    return whichBinarySync(candidate);
  }

  return {
    apiVersion: 1,
    id,
    name,
    icon,
    declarative: true,
    sourcePath,
    capabilities: {
      access: Array.isArray(def.access) ? def.access : ["read-only", "write"],
      // Honest: generic CLI adapters do not guarantee OS/sandbox read-only enforcement
      readOnlyEnforcement: "advisory",
      streaming: outputFormat === "ndjson" ? "ndjson" : "text",
      cancellation: "process-tree",
      resume: false,
    },

    async detect() {
      const bin = resolveBinary();
      return {
        available: Boolean(bin),
        binaryPath: bin,
        version: null,
        detail: bin ? `Declarative CLI (${outputFormat})` : "Binary not found on PATH",
      };
    },

    start(ctx, emit) {
      const bin = resolveBinary();
      if (!bin) {
        return {
          result: Promise.resolve({
            status: "ERROR",
            exitCode: -1,
            signal: null,
            errorCode: "BINARY_NOT_FOUND",
            output: "",
            artifactPaths: [],
            sessionId: null,
            effectiveModel: ctx.model || null,
            usage: null,
            error: `Binary for declarative adapter "${id}" not found.`,
          }),
          cancel: async () => ({ confirmed: true }),
        };
      }

      const env = {};
      for (const k of envAllowlist) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }

      const args = def.args.map((a) => {
        const s = String(a);
        if (s === "{{prompt}}") return ctx.prompt;
        if (s === "{{model}}") return ctx.model || "";
        if (s === "{{project_path}}") return ctx.projectPath;
        return s;
      }).filter((a, idx) => {
        // Drop empty model flag pair if model wasn't supplied
        if (a === "" && def.args[idx] === "{{model}}") return false;
        return true;
      });

      emit({ type: "init", adapter: id, cwd: ctx.projectPath });

      let lastText = "";
      const handle = spawnManagedProcess({
        binary: bin,
        args,
        cwd: ctx.projectPath,
        env,
        stdinText: promptViaStdin ? ctx.prompt : null,
        startupTimeoutMs: ctx.startupTimeoutMs ?? 30000,
        timeoutMs: ctx.timeoutMs ?? 0,
        onStdoutLine: (line) => {
          if (!line.trim()) return;
          if (outputFormat === "ndjson") {
            try {
              const obj = JSON.parse(line);
              const delta = obj.delta || obj.text || obj.response || "";
              if (delta) {
                lastText += String(delta);
                emit({ type: "text_delta", delta: truncateText(String(delta), 2000) });
              }
            } catch {
              emit({ type: "status", message: truncateText(line, 300) });
            }
          } else {
            lastText += (lastText ? "\n" : "") + line;
            emit({ type: "text_delta", delta: truncateText(line + "\n", 1000) });
          }
        },
      });

      const result = handle.done.then((res) => {
        let output = res.stdout.trim();
        if (outputFormat === "json" && output) {
          try {
            const parsed = JSON.parse(output);
            output = String(parsed.response || parsed.output || parsed.text || output);
          } catch {
            // keep raw stdout
          }
        } else if (outputFormat === "ndjson" && lastText) {
          output = lastText.trim();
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
              : "NON_ZERO_EXIT",
          output,
          artifactPaths: [],
          sessionId: null,
          effectiveModel: ctx.model || null,
          usage: null,
          error:
            status === "SUCCESS"
              ? null
              : truncateText(res.stderr || `Process exited with code ${res.code}`, 2000),
        };
      });

      return {
        result,
        cancel: (reason) => handle.cancel(reason),
      };
    },
  };
}
