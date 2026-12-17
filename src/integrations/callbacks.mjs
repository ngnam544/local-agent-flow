import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveCodexBinary } from "../core/binaries.mjs";
import { truncateText } from "../core/paths.mjs";

const execFileAsync = promisify(execFile);

/**
 * Decoupled Callback Router:
 * - Callbacks belong strictly to the originating host (`origin.host` + explicit `origin.threadId`).
 * - NEVER infers or guesses thread IDs across projects.
 * - Distinguishes queue acceptance (`accepted`) vs resume warning (`accepted` with warning note)
 *   vs hard failure (`failed`).
 */
export function createCallbackRouter({ userConfig = {} } = {}) {
  return {
    async deliver({ origin, projectPath, message }) {
      if (!origin || !origin.threadId) {
        return {
          delivered: false,
          state: "skipped",
          method: "none",
          detail: "No explicit origin threadId provided; report saved locally.",
        };
      }

      if (origin.host === "codex") {
        const codexBin = resolveCodexBinary(userConfig.binaries);
        if (!codexBin) {
          return {
            delivered: false,
            state: "failed",
            method: "codex_queue",
            error: "codex binary not found for callback delivery",
          };
        }

        const safeMsg = truncateText(message, 10000);
        try {
          const { stdout, stderr } = await execFileAsync(
            codexBin,
            ["queue", "--thread", origin.threadId, "--message", safeMsg, "--resume"],
            {
              cwd: projectPath,
              timeout: 30000,
              windowsHide: true,
              maxBuffer: 2 * 1024 * 1024,
            }
          );
          const outStr = (stdout || "").trim();
          const errStr = (stderr || "").trim();
          // Codex queue may exit 0 even when --resume emits a warning
          const resumeWarning = /warning|failed to resume|active writer/i.test(`${outStr}\n${errStr}`);
          return {
            delivered: true,
            state: "accepted",
            method: "codex_queue",
            detail: resumeWarning
              ? `Queued (resume warning: ${truncateText(errStr || outStr, 300)})`
              : outStr || "Queued in Codex thread",
          };
        } catch (err) {
          return {
            delivered: false,
            state: "failed",
            method: "codex_queue",
            error: truncateText(err.stderr || err.message || "codex queue failed", 500),
          };
        }
      }

      // Other hosts (UI, CLI, Antigravity without explicit callback hook): local report only
      return {
        delivered: false,
        state: "skipped",
        method: origin.host,
        detail: `Origin host "${origin.host}" reads completion from Dashboard / local report.`,
      };
    },
  };
}
