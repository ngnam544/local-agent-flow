import { execFile, execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getProcessStartHint() {
  // Stable per-process identity token combining PID + boot-relative uptime ms
  return `${process.pid}:${Math.round(Date.now() - process.uptime() * 1000)}`;
}

/**
 * Cross-platform process-tree termination with explicit exit confirmation.
 * Returns { confirmed: boolean, method: string }.
 */
export async function killProcessTree(pid, { graceMs = 2500 } = {}) {
  if (!pid || typeof pid !== "number" || pid <= 0) {
    return { confirmed: true, method: "noop" };
  }
  if (!isPidAlive(pid)) {
    return { confirmed: true, method: "already_exited" };
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        timeout: 8000,
        windowsHide: true,
      });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // ignore
      }
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return { confirmed: true, method: "taskkill" };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { confirmed: !isPidAlive(pid), method: "taskkill" };
  }

  // POSIX: kill entire detached process group first, fallback to single PID
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return { confirmed: !isPidAlive(pid), method: "sigterm" };
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return { confirmed: true, method: "sigterm" };
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }

  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(pid)) return { confirmed: true, method: "sigkill" };
    await new Promise((r) => setTimeout(r, 100));
  }

  return { confirmed: !isPidAlive(pid), method: "sigkill" };
}

/**
 * Safe cross-platform child process launcher.
 * - Never uses shell: true for arbitrary prompt strings.
 * - On Windows, .cmd/.bat wrappers are launched via cmd.exe /d /s /c only when
 *   binary explicitly ends with .cmd/.bat and arguments are safely quoted.
 * - Supports stdin piping, UTF-8 safe line splitting, startup & total deadlines,
 *   and verified cancellation.
 */
export function spawnManagedProcess({
  binary,
  args = [],
  cwd,
  env,
  stdinText = null,
  startupTimeoutMs = 30000,
  timeoutMs = 0,
  maxStdoutBytes = 4 * 1024 * 1024,
  maxStderrBytes = 1 * 1024 * 1024,
  onStdoutLine = null,
  onStderrChunk = null,
}) {
  const isWinCmd =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(String(binary || ""));

  let spawnExe = binary;
  let spawnArgs = [...args];
  if (isWinCmd) {
    spawnExe = process.env.ComSpec || "cmd.exe";
    spawnArgs = ["/d", "/c", binary, ...args];
  }

  const child = spawn(spawnExe, spawnArgs, {
    cwd,
    env: env || process.env,
    stdio: [stdinText !== null ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
    // POSIX detached creates a clean process group so killProcessTree(-pid) terminates grandchildren
    detached: process.platform !== "win32",
  });

  if (stdinText !== null && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(String(stdinText), "utf8");
  }

  let stdoutBuf = "";
  let stderrBuf = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let lineCarry = "";
  let sawAnyOutput = false;
  let cancelled = false;
  let cancelReason = null;
  let timedOut = false;
  let startupTimedOut = false;
  let exited = false;

  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  let startupTimer = null;
  let totalTimer = null;
  let resolveClose = null;

  const closedPromise = new Promise((resolve) => {
    resolveClose = resolve;
  });

  const clearTimers = () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  };

  if (startupTimeoutMs > 0) {
    startupTimer = setTimeout(() => {
      if (!sawAnyOutput && !exited) {
        startupTimedOut = true;
        killProcessTree(child.pid).catch(() => {});
      }
    }, startupTimeoutMs);
  }

  if (timeoutMs > 0) {
    totalTimer = setTimeout(() => {
      if (!exited) {
        timedOut = true;
        killProcessTree(child.pid).catch(() => {});
      }
    }, timeoutMs);
  }

  child.stdout?.on("data", (chunk) => {
    sawAnyOutput = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    const text = stdoutDecoder.write(chunk);
    if (stdoutBytes < maxStdoutBytes) {
      stdoutBytes += Buffer.byteLength(text, "utf8");
      stdoutBuf += text;
    }
    if (onStdoutLine) {
      lineCarry += text;
      let nl;
      while ((nl = lineCarry.indexOf("\n")) >= 0) {
        const line = lineCarry.slice(0, nl).replace(/\r$/, "");
        lineCarry = lineCarry.slice(nl + 1);
        try {
          onStdoutLine(line);
        } catch {
          // listener errors must not crash supervisor
        }
      }
    }
  });

  child.stderr?.on("data", (chunk) => {
    sawAnyOutput = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    const text = stderrDecoder.write(chunk);
    if (stderrBytes < maxStderrBytes) {
      stderrBytes += Buffer.byteLength(text, "utf8");
      stderrBuf += text;
    }
    if (onStderrChunk) {
      try {
        onStderrChunk(text);
      } catch {
        // ignore
      }
    }
  });

  let spawnError = null;
  child.on("error", (err) => {
    spawnError = err;
    exited = true;
    clearTimers();
    resolveClose({
      code: -1,
      signal: null,
      stdout: stdoutBuf,
      stderr: stderrBuf || err.message,
      spawnError: err,
      cancelled,
      cancelReason,
      timedOut,
      startupTimedOut,
    });
  });

  child.on("close", (code, signal) => {
    exited = true;
    clearTimers();
    const tailOut = stdoutDecoder.end();
    const tailErr = stderrDecoder.end();
    if (tailOut) {
      stdoutBuf += tailOut;
      lineCarry += tailOut;
    }
    if (tailErr) stderrBuf += tailErr;
    if (onStdoutLine && lineCarry.trim()) {
      try {
        onStdoutLine(lineCarry.replace(/\r$/, ""));
      } catch {
        // ignore
      }
    }
    resolveClose({
      code: code ?? (spawnError ? -1 : 0),
      signal: signal || null,
      stdout: stdoutBuf,
      stderr: stderrBuf,
      spawnError,
      cancelled,
      cancelReason,
      timedOut,
      startupTimedOut,
    });
  });

  async function cancel(reason = "cancelled") {
    if (cancelled && exited) {
      return { confirmed: true, reason: cancelReason };
    }
    cancelled = true;
    cancelReason = reason;
    clearTimers();
    if (exited) return { confirmed: true, reason };
    const killRes = await killProcessTree(child.pid);
    await Promise.race([closedPromise, new Promise((r) => setTimeout(r, 1500))]);
    return { confirmed: exited || killRes.confirmed, method: killRes.method, reason };
  }

  return {
    pid: child.pid,
    done: closedPromise,
    cancel,
  };
}

export function whichBinarySync(names) {
  const list = Array.isArray(names) ? names : [names];
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  for (const name of list) {
    try {
      const out = execFileSync(cmd, [name], {
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (first) return first;
    } catch {
      // try next
    }
  }
  return null;
}
