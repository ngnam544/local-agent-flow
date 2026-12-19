import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDeclarativeAdapter } from "./declarative_adapter.mjs";
import { assertSafeId, ensureFlowDirs } from "./paths.mjs";
import { readJsonSafe, writeJsonAtomic } from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_FLOWS_DIR = path.resolve(__dirname, "..", "flows");

export const RESERVED_ADAPTER_IDS = new Set([
  "codex",
  "antigravity",
  "claude-code",
  "preset-cmd",
]);

/**
 * Strips any untrusted or privilege-escalating fields from imported or
 * project-local flow JSON definitions (zero unauthorized callbacks/hooks/env).
 */
export function sanitizeFlowDefinition(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map((n) => ({
        id: String(n.id || "").trim(),
        adapter: String(n.adapter || "").trim(),
        label: String(n.label || n.id || "").trim(),
        role: String(n.role || "").trim(),
        access: n.access === "write" ? "write" : "read-only",
        model: n.model ? String(n.model).trim() : "",
        sessionId: n.sessionId ? String(n.sessionId).trim() : undefined,
        reuseSessionFrom: n.reuseSessionFrom ? String(n.reuseSessionFrom).trim() : undefined,
        preset: n.preset ? String(n.preset).trim() : undefined,
        joinPolicy: n.joinPolicy === "all_settled" ? "all_settled" : "all_success",
        timeoutSeconds:
          n.timeoutSeconds !== undefined && Number(n.timeoutSeconds) > 0
            ? Math.min(21600, Math.max(30, Number(n.timeoutSeconds)))
            : 0,
        position:
          n.position && typeof n.position.x === "number" && typeof n.position.y === "number"
            ? { x: Math.round(n.position.x), y: Math.round(n.position.y) }
            : { x: 80, y: 120 },
        promptTemplate: typeof n.promptTemplate === "string" ? n.promptTemplate : "",
      }))
    : [];

  const edges = Array.isArray(raw.edges)
    ? raw.edges.map((e, i) => ({
        id: String(e.id || `e${i + 1}`),
        source: String(e.source || "").trim(),
        target: String(e.target || "").trim(),
      }))
    : [];

  return {
    schemaVersion: Number(raw.schemaVersion) || 1,
    id: String(raw.id || "").trim(),
    name: String(raw.name || raw.id || "").trim(),
    description: String(raw.description || "").trim(),
    defaults: {
      timeoutSeconds:
        raw.defaults?.timeoutSeconds > 0
          ? Math.min(21600, Number(raw.defaults.timeoutSeconds))
          : 0,
      globalPromptBudgetChars:
        raw.defaults?.globalPromptBudgetChars > 1000
          ? Math.min(100000, Number(raw.defaults.globalPromptBudgetChars))
          : 24000,
      cleanupSessions: ["on_success", "always", "keep"].includes(raw.defaults?.cleanupSessions)
        ? raw.defaults.cleanupSessions
        : "on_success",
    },
    nodes,
    edges,
  };
}

/**
 * Trust-first Adapter Registry:
 * - Built-in adapters have reserved IDs and can NEVER be overridden.
 * - Loads user-global adapters (~/.local-agent-flow/adapters/*.json and *.mjs).
 * - NEVER loads or imports project-local executable adapters from untrusted repos.
 */
export async function loadAdapterRegistry(builtInAdapters = []) {
  const map = new Map();
  const warnings = [];

  for (const adp of builtInAdapters) {
    map.set(adp.id, { ...adp, builtin: true });
  }

  const { adapters: userAdaptersDir } = ensureFlowDirs();
  if (!fs.existsSync(userAdaptersDir)) {
    return { adapters: map, warnings };
  }

  const files = fs.readdirSync(userAdaptersDir).sort();
  for (const file of files) {
    const full = path.join(userAdaptersDir, file);
    if (file.endsWith(".json")) {
      try {
        const raw = JSON.parse(fs.readFileSync(full, "utf8"));
        const adp = createDeclarativeAdapter(raw, full);
        if (RESERVED_ADAPTER_IDS.has(adp.id)) {
          warnings.push(`Ignored user adapter "${adp.id}" (${file}): reserved built-in ID.`);
          continue;
        }
        map.set(adp.id, { ...adp, builtin: false });
      } catch (err) {
        warnings.push(`Failed to load declarative adapter ${file}: ${err.message}`);
      }
    } else if (file.endsWith(".mjs")) {
      try {
        const mod = await import(pathToFileURL(full).href);
        const adp = mod.default || mod.adapter;
        if (!adp || adp.apiVersion !== 1 || typeof adp.start !== "function" || typeof adp.detect !== "function") {
          warnings.push(`Ignored ${file}: does not export valid Adapter Contract v1`);
          continue;
        }
        const safeId = assertSafeId(adp.id, "adapter.id");
        if (RESERVED_ADAPTER_IDS.has(safeId)) {
          warnings.push(`Ignored user adapter "${safeId}" (${file}): reserved built-in ID.`);
          continue;
        }
        map.set(safeId, { ...adp, id: safeId, builtin: false, sourcePath: full });
      } catch (err) {
        warnings.push(`Failed to import user adapter ${file}: ${err.message}`);
      }
    }
  }

  return { adapters: map, warnings };
}

/**
 * Loads flows from built-in defaults, user-global (~/.local-agent-flow/flows),
 * and optionally pure-data project flows (<project>/.agent-flow/flows/*.flow.json).
 * Never executes any code from project directories.
 */
export function loadFlows({ projectPath = null } = {}) {
  const { flows: userFlowsDir } = ensureFlowDirs();
  const byId = new Map();

  const ingestDir = (dir, scope) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith(".flow.json") && !file.endsWith(".json")) continue;
      const raw = readJsonSafe(path.join(dir, file));
      const clean = sanitizeFlowDefinition(raw);
      if (!clean || !clean.id) continue;
      byId.set(clean.id, { ...clean, _scope: scope, _file: path.join(dir, file) });
    }
  };

  ingestDir(BUILTIN_FLOWS_DIR, "builtin");
  ingestDir(userFlowsDir, "user");
  if (projectPath) {
    ingestDir(path.join(projectPath, ".agent-flow", "flows"), "project");
  }

  return [...byId.values()];
}

export function saveUserFlow(flowDef) {
  const clean = sanitizeFlowDefinition(flowDef);
  const safeId = assertSafeId(clean.id, "flow.id");
  const { flows: userFlowsDir } = ensureFlowDirs();
  const target = path.join(userFlowsDir, `${safeId}.flow.json`);
  writeJsonAtomic(target, clean);
  return { flow: clean, file: target };
}

export function deleteUserFlow(flowId) {
  const safeId = assertSafeId(flowId, "flowId");
  const { flows: userFlowsDir } = ensureFlowDirs();
  const target = path.join(userFlowsDir, `${safeId}.flow.json`);
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

export function loadUserConfig() {
  const { configFile } = ensureFlowDirs();
  const cfg = readJsonSafe(configFile) || {};
  return {
    presets: {
      test: { command: "npm", args: ["test"], label: "npm test" },
      lint: { command: "npm", args: ["run", "lint"], label: "npm run lint" },
      build: { command: "npm", args: ["run", "build"], label: "npm run build" },
      ...(cfg.presets || {}),
    },
    binaries: cfg.binaries || {},
    cleanupSessions: ["on_success", "always", "keep"].includes(cfg.cleanupSessions)
      ? cfg.cleanupSessions
      : "on_success",
    experimentalDesktopSidecar: Boolean(cfg.experimentalDesktopSidecar),
    uiPort: Number(cfg.uiPort) || 4789,
  };
}
