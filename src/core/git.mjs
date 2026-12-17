import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { truncateText } from "./paths.mjs";

const execFileAsync = promisify(execFile);

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trimEnd();
  } catch {
    return null;
  }
}

function fingerprintFile(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return `dir:${st.mtimeMs}`;
    if (st.size <= 512 * 1024) {
      const h = crypto.createHash("sha1").update(fs.readFileSync(absPath)).digest("hex").slice(0, 12);
      return `sha1:${h}:${st.size}`;
    }
    return `stat:${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

function parsePorcelain(raw) {
  const entries = new Map();
  if (!raw) return entries;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop().trim();
    }
    filePath = filePath.replace(/^"|"$/g, "");
    if (filePath) entries.set(filePath, status);
  }
  return entries;
}

/**
 * Captures a baseline including content fingerprints of already-dirty files
 * so we accurately detect files modified AGAIN by an agent without blaming
 * pre-existing untouched user edits on the agent.
 */
export async function captureGitBaseline(cwd) {
  const isRepo = (await runGit(cwd, ["rev-parse", "--is-inside-work-tree"])) === "true";
  if (!isRepo) return { isGitRepo: false };

  const head = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
  const porcelain = await runGit(cwd, ["status", "--porcelain"]);
  const statusMap = parsePorcelain(porcelain);
  const fingerprints = new Map();
  for (const rel of statusMap.keys()) {
    fingerprints.set(rel, fingerprintFile(path.join(cwd, rel)));
  }

  return {
    isGitRepo: true,
    head,
    statusMap,
    fingerprints,
  };
}

export async function diffGitFromBaseline(cwd, baseline) {
  if (!baseline?.isGitRepo) return null;

  const postPorcelain = await runGit(cwd, ["status", "--porcelain"]);
  const postMap = parsePorcelain(postPorcelain);
  const diffStat = await runGit(cwd, ["diff", "--stat"]);

  const attributable = [];
  for (const [rel, status] of postMap.entries()) {
    const abs = path.join(cwd, rel);
    const postFp = fingerprintFile(abs);
    const preStatus = baseline.statusMap.get(rel);
    const preFp = baseline.fingerprints.get(rel);
    if (!preStatus || preStatus !== status || preFp !== postFp) {
      attributable.push(`${status} ${rel}`);
    }
  }
  // Also catch files that were dirty before and deleted/restored during the run
  for (const [rel] of baseline.statusMap.entries()) {
    if (!postMap.has(rel)) {
      attributable.push(`R  ${rel} (reverted/staged)`);
    }
  }

  return {
    head: baseline.head || null,
    preExistingDirtyCount: baseline.statusMap.size,
    newlyTouchedFiles: attributable,
    diffStat: truncateText(diffStat || "(no unstaged diff)", 4000),
  };
}
