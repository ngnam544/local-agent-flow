import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { whichBinarySync } from "./process.mjs";

const cache = new Map();

export function clearBinaryCache() {
  cache.clear();
}

export function resolveCodexBinary(configBinaries = {}) {
  if (configBinaries.codex && fs.existsSync(configBinaries.codex)) {
    return configBinaries.codex;
  }
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  if (cache.has("codex")) return cache.get("codex");

  let found = null;

  if (process.platform === "win32") {
    try {
      const installLoc = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
        ],
        { encoding: "utf8", timeout: 6000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (installLoc) {
        const candidate = path.join(installLoc, "app", "resources", "codex.exe");
        if (fs.existsSync(candidate)) found = candidate;
      }
    } catch {
      // ignore
    }
  } else if (process.platform === "darwin") {
    const macCandidate = "/Applications/Codex.app/Contents/Resources/codex";
    if (fs.existsSync(macCandidate)) found = macCandidate;
  }

  if (!found) {
    found = whichBinarySync(process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"]);
  }

  cache.set("codex", found);
  return found;
}

export function resolveAgyBinary(configBinaries = {}) {
  if (configBinaries.antigravity && fs.existsSync(configBinaries.antigravity)) {
    return configBinaries.antigravity;
  }
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  if (cache.has("agy")) return cache.get("agy");

  let found = null;
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(candidate)) found = candidate;
  } else {
    for (const p of [
      path.join(os.homedir(), ".local", "bin", "agy"),
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
    ]) {
      if (fs.existsSync(p)) {
        found = p;
        break;
      }
    }
  }

  if (!found) {
    found = whichBinarySync(process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"]);
  }

  cache.set("agy", found);
  return found;
}

export function resolveClaudeBinary(configBinaries = {}) {
  if (configBinaries.claude && fs.existsSync(configBinaries.claude)) {
    return configBinaries.claude;
  }
  if (process.env.CLAUDE_BIN && fs.existsSync(process.env.CLAUDE_BIN)) {
    return process.env.CLAUDE_BIN;
  }
  if (cache.has("claude")) return cache.get("claude");

  const found = whichBinarySync(
    process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"]
  );
  cache.set("claude", found);
  return found;
}

export function probeBinaryVersion(binary, versionArgs = ["--version"]) {
  if (!binary) return null;
  try {
    const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
    const exe = isWinCmd ? process.env.ComSpec || "cmd.exe" : binary;
    const args = isWinCmd ? ["/d", "/c", binary, ...versionArgs] : versionArgs;
    const out = execFileSync(exe, args, {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}
