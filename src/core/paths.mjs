import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function getFlowHome() {
  if (process.env.LOCAL_AGENT_FLOW_HOME) {
    return path.resolve(process.env.LOCAL_AGENT_FLOW_HOME);
  }
  return path.join(os.homedir(), ".local-agent-flow");
}

export function getFlowDirs() {
  const home = getFlowHome();
  return {
    home,
    runs: path.join(home, "runs"),
    flows: path.join(home, "flows"),
    adapters: path.join(home, "adapters"),
    state: path.join(home, "state"),
    locks: path.join(home, "state", "locks"),
    heartbeats: path.join(home, "state", "heartbeats"),
    configFile: path.join(home, "config.json"),
  };
}

export function ensureFlowDirs() {
  const dirs = getFlowDirs();
  for (const key of ["home", "runs", "flows", "adapters", "state", "locks", "heartbeats"]) {
    fs.mkdirSync(dirs[key], { recursive: true });
  }
  return dirs;
}

export function assertSafeId(value, label = "id") {
  const s = String(value ?? "").trim();
  if (!SAFE_ID_RE.test(s) || s.includes("..")) {
    throw new Error(`Invalid ${label}: "${s}"`);
  }
  return s;
}

export function assertContainedPath(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed directory: ${targetPath}`);
  }
  return resolvedTarget;
}

export function stripWinExtendedPrefix(p) {
  return String(p || "").replace(/^\\\\\?\\/, "");
}

export function canonicalizeWorkspace(inputPath) {
  const raw = stripWinExtendedPrefix(String(inputPath || "").trim());
  if (!raw) throw new Error("projectPath is required");
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Workspace path does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolved}`);
  }
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return fs.realpathSync(resolved);
  }
}

export function workspaceKey(canonicalPath) {
  const normalized =
    process.platform === "win32"
      ? canonicalPath.replace(/[\\/]+$/, "").toLowerCase()
      : canonicalPath.replace(/\/+$/, "") || "/";
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

export function truncateText(text, maxChars) {
  if (typeof text !== "string") return "";
  if (!maxChars || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function makeId(prefix = "run") {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${prefix}_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
}
