#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAdapterRegistry, loadFlows, loadUserConfig } from "../src/core/registry.mjs";
import { ensureFlowDirs } from "../src/core/paths.mjs";
import { listRuns, TERMINAL_RUN_STATES } from "../src/core/store.mjs";
import { RunSupervisor } from "../src/core/supervisor.mjs";
import { createCallbackRouter } from "../src/integrations/callbacks.mjs";
import { BUILTIN_ADAPTERS, startMcpServer } from "../src/integrations/mcp_server.mjs";
import { createDashboardServer } from "../src/server/http_server.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = __filename;
const BUNDLED_SKILL_PATH = path.resolve(__dirname, "..", "src", "templates", "SKILL.md");

const MARKER_START = "# >>> local-agent-flow >>>";
const MARKER_END = "# <<< local-agent-flow <<<";

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/d", "/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // non-fatal
  }
}

function backupFileVersioned(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const bakPath = `${filePath}.bak.${stamp}`;
  fs.copyFileSync(filePath, bakPath);
  return bakPath;
}

function tomlSingleQuoted(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

async function cmdDoctor() {
  const userConfig = loadUserConfig();
  const dirs = ensureFlowDirs();
  const { adapters, warnings } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
  const flows = loadFlows();

  console.log(`\nLocal Agent Flow — Doctor`);
  console.log(`Node:     ${process.version} (${process.platform}/${process.arch})`);
  console.log(`Home Dir: ${dirs.home}`);
  console.log(`\nAdapters:`);
  for (const adp of adapters.values()) {
    const det = await adp.detect({ userConfig }).catch((e) => ({ available: false, detail: e.message }));
    const mark = det.available ? "[OK]" : "[--]";
    const scope = adp.builtin ? "built-in" : "user";
    const ro = adp.capabilities?.readOnlyEnforcement || "unknown";
    console.log(
      `  ${mark} ${adp.id.padEnd(14)} (${scope}, read-only=${ro})  ${det.version || ""}  ${det.binaryPath || det.detail || ""}`
    );
  }
  console.log(`\nFlows (${flows.length}):`);
  for (const f of flows) {
    console.log(`  - ${f.id} (${f._scope}) — ${f.name} [${f.nodes.length} nodes]`);
  }
  if (warnings.length > 0) {
    console.log(`\nWarnings:`);
    for (const w of warnings) console.log(`  ! ${w}`);
  }
  console.log("");
}

async function cmdUi(flags) {
  const userConfig = loadUserConfig();
  const { adapters } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
  const callbackRouter = createCallbackRouter({ userConfig });
  const supervisor = new RunSupervisor({ adapters, callbackRouter, userConfig });
  const port = Number(flags.port) || userConfig.uiPort || 4789;
  const srv = createDashboardServer({ supervisor, adapters, userConfig, port });
  const info = await srv.listen(port);
  console.log(`Local Agent Flow Studio listening at ${info.url}`);
  if (!flags["no-open"]) {
    openBrowser(info.url);
  }
}

async function cmdRun(positional, flags) {
  const flowId = positional[0];
  const projectPath = flags.project || process.cwd();
  const input = flags.task || flags.input;
  if (!flowId || !input) {
    console.error("Usage: agent-flow run <flow-id> --project <dir> --task \"<prompt>\"");
    process.exit(1);
  }

  const userConfig = loadUserConfig();
  const { adapters } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
  const flows = loadFlows({ projectPath });
  const flow = flows.find((f) => f.id === flowId);
  if (!flow) {
    console.error(`Flow "${flowId}" not found. Available: ${flows.map((f) => f.id).join(", ")}`);
    process.exit(1);
  }

  const callbackRouter = createCallbackRouter({ userConfig });
  const supervisor = new RunSupervisor({ adapters, callbackRouter, userConfig });
  console.log(`Running flow "${flow.id}" in ${projectPath}...`);
  const finalState = await supervisor.dispatchRun({
    flow,
    projectPath,
    input,
    origin: { host: "cli", threadId: null },
    wait: true,
  });

  console.log(`\nRun ${finalState.runId}: ${finalState.status} (${finalState.durationSeconds}s)`);
  for (const n of Object.values(finalState.nodes || {})) {
    console.log(`  - ${n.id} (${n.adapter}): ${n.status} | report: ${n.reportFile || "n/a"}`);
  }
  process.exit(finalState.status === "SUCCEEDED" ? 0 : 1);
}

function cmdInstall(flags) {
  const installCodex = Boolean(flags.codex || (!flags.codex && !flags.antigravity));
  const installAgy = Boolean(flags.antigravity || (!flags.codex && !flags.antigravity));
  const nodeExe = process.execPath;

  if (installCodex) {
    const codexConfig = path.join(os.homedir(), ".codex", "config.toml");
    if (fs.existsSync(path.dirname(codexConfig))) {
      const bak = backupFileVersioned(codexConfig);
      let raw = fs.existsSync(codexConfig) ? fs.readFileSync(codexConfig, "utf8") : "";
      const blockRe = new RegExp(`${MARKER_START}[\\s\\S]*?${MARKER_END}\\r?\\n?`, "g");
      raw = raw.replace(blockRe, "").trimEnd();
      const block = [
        "",
        MARKER_START,
        "[mcp_servers.local_agent_flow]",
        `command = ${tomlSingleQuoted(nodeExe)}`,
        `args = [${tomlSingleQuoted(CLI_PATH)}, 'mcp', '--host', 'codex']`,
        "startup_timeout_sec = 30",
        "tool_timeout_sec = 120",
        MARKER_END,
        "",
      ].join("\n");
      fs.writeFileSync(codexConfig, `${raw}\n${block}`, "utf8");
      console.log(`[OK] Registered MCP server in ${codexConfig}${bak ? ` (backup: ${path.basename(bak)})` : ""}`);

      if (fs.existsSync(BUNDLED_SKILL_PATH)) {
        const codexSkillDir = path.join(os.homedir(), ".codex", "skills", "local-agent-flow");
        fs.mkdirSync(codexSkillDir, { recursive: true });
        fs.copyFileSync(BUNDLED_SKILL_PATH, path.join(codexSkillDir, "SKILL.md"));
        console.log(`[OK] Installed Codex agent skill at ${path.join(codexSkillDir, "SKILL.md")}`);
      }
    } else {
      console.log(`[SKIP] ~/.codex not found; skipped Codex MCP registration.`);
    }
  }

  if (installAgy) {
    const agyPluginsDir = path.join(os.homedir(), ".gemini", "config", "plugins");
    if (fs.existsSync(path.dirname(agyPluginsDir))) {
      const pluginDir = path.join(agyPluginsDir, "local-agent-flow");
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, "plugin.json"),
        JSON.stringify(
          {
            name: "local-agent-flow",
            displayName: "Local Agent Flow",
            version: "1.0.0",
            description: "Run customizable multi-agent DAG workflows across local Codex, Antigravity, Claude Code, and user adapters.",
          },
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify(
          {
            mcpServers: {
              "local-agent-flow": {
                command: nodeExe,
                args: [CLI_PATH, "mcp", "--host", "antigravity"],
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );
      if (fs.existsSync(BUNDLED_SKILL_PATH)) {
        const agySkillDir = path.join(pluginDir, "skills", "local-agent-flow");
        fs.mkdirSync(agySkillDir, { recursive: true });
        fs.copyFileSync(BUNDLED_SKILL_PATH, path.join(agySkillDir, "SKILL.md"));
      }
      console.log(`[OK] Installed Antigravity plugin + skill at ${pluginDir}`);
    } else {
      console.log(`[SKIP] ~/.gemini/config not found; skipped Antigravity plugin install.`);
    }
  }

  console.log(`\n[TIP] For Claude Code CLI, register with:`);
  console.log(`  claude mcp add local-agent-flow -- "${nodeExe}" "${CLI_PATH}" mcp --host claude-code`);
  console.log(`  (See docs/agent-guide.md for CLAUDE.md / AGENTS.md snippets.)`);
}

function cmdUninstall() {
  const codexConfig = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(codexConfig)) {
    const raw = fs.readFileSync(codexConfig, "utf8");
    const blockRe = new RegExp(`\\r?\\n?${MARKER_START}[\\s\\S]*?${MARKER_END}\\r?\\n?`, "g");
    if (blockRe.test(raw)) {
      const bak = backupFileVersioned(codexConfig);
      fs.writeFileSync(codexConfig, raw.replace(blockRe, "\n").trimEnd() + "\n", "utf8");
      console.log(`[OK] Removed local_agent_flow block from ${codexConfig} (backup: ${path.basename(bak)})`);
    }
  }

  const codexSkillDir = path.join(os.homedir(), ".codex", "skills", "local-agent-flow");
  if (fs.existsSync(codexSkillDir)) {
    fs.rmSync(codexSkillDir, { recursive: true, force: true });
    console.log(`[OK] Removed Codex agent skill ${codexSkillDir}`);
  }

  const pluginDir = path.join(os.homedir(), ".gemini", "config", "plugins", "local-agent-flow");
  if (fs.existsSync(pluginDir)) {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    console.log(`[OK] Removed Antigravity plugin ${pluginDir}`);
  }
}

async function cmdClean(flags) {
  const userConfig = loadUserConfig();
  const { adapters } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
  const supervisor = new RunSupervisor({ adapters, userConfig });

  if (flags.run) {
    const res = await supervisor.cleanupRunSessions(String(flags.run));
    console.log(`Cleaned ${res.cleanedCount} temporary session(s) for run ${res.runId}.`);
    return;
  }

  const completed = listRuns(50).filter((r) => TERMINAL_RUN_STATES.has(r.status));
  let total = 0;
  for (const r of completed) {
    const res = await supervisor.cleanupRunSessions(r.runId).catch(() => ({ cleanedCount: 0 }));
    total += res.cleanedCount || 0;
  }
  console.log(`Swept ${completed.length} completed run(s); deleted ${total} temporary CLI session(s).`);
}

function printHelp() {
  console.log(`
Local Agent Flow — Zero-API-key DAG orchestrator for local AI coding agents

Usage:
  agent-flow ui [--port 4789] [--no-open]   Start the Visual Flow Studio (127.0.0.1)
  agent-flow doctor                         Inspect Node, adapters, and flows
  agent-flow run <flow> --project <dir> --task "<prompt>"
  agent-flow clean [--run <runId>]          Delete temporary one-shot CLI chats from completed runs
  agent-flow mcp [--host codex|antigravity] Start universal stdio MCP server
  agent-flow install [--codex] [--antigravity]
  agent-flow uninstall
`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseFlags(rest);

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "doctor") return await cmdDoctor();
  if (cmd === "ui") return await cmdUi(flags);
  if (cmd === "mcp") return await startMcpServer({ hostLabel: flags.host || "mcp" });
  if (cmd === "run") return await cmdRun(positional, flags);
  if (cmd === "clean") return await cmdClean(flags);
  if (cmd === "install") return cmdInstall(flags);
  if (cmd === "uninstall") return cmdUninstall();

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`[local-agent-flow] ${err.message}`);
  process.exit(1);
});
