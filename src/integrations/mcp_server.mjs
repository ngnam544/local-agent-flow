import readline from "node:readline";
import antigravityAdapter from "../adapters/antigravity.mjs";
import claudeAdapter from "../adapters/claude.mjs";
import codexAdapter from "../adapters/codex.mjs";
import presetCmdAdapter from "../adapters/preset_cmd.mjs";
import { loadAdapterRegistry, loadFlows, loadUserConfig } from "../core/registry.mjs";
import { listRuns, loadRunState, writeHeartbeat } from "../core/store.mjs";
import { RunSupervisor } from "../core/supervisor.mjs";
import { createCallbackRouter } from "./callbacks.mjs";

const SERVER_NAME = "local-agent-flow";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

export const BUILTIN_ADAPTERS = [
  codexAdapter,
  antigravityAdapter,
  claudeAdapter,
  presetCmdAdapter,
];

const TOOLS = [
  {
    name: "flow_list",
    description:
      "List available workflows (built-in, user-global, and project-local pure-data flows) plus detected local AI adapters.",
    inputSchema: {
      type: "object",
      properties: {
        project_path: {
          type: "string",
          description: "Optional project workspace path to include project-local .agent-flow/flows/*.flow.json.",
        },
      },
    },
  },
  {
    name: "flow_run",
    description:
      "Durably dispatch a workflow asynchronously against a local project workspace. Returns DISPATCHED with run_id and dashboard_url immediately once persisted so the caller can stop waiting. Optional explicit origin_host + origin_thread_id enables completion callback.",
    inputSchema: {
      type: "object",
      required: ["flow_id", "project_path", "input"],
      properties: {
        flow_id: {
          type: "string",
          description: "Flow ID from flow_list (e.g. 'codex-antigravity-audit' or 'parallel-dual-review').",
        },
        project_path: {
          type: "string",
          description: "Absolute path of the target project directory.",
        },
        input: {
          type: "string",
          description: "Task specification / prompt input for the workflow.",
        },
        origin_host: {
          type: "string",
          enum: ["codex", "antigravity", "claude-code", "cli", "unknown"],
          description: "Originating host name (for explicit callback routing).",
        },
        origin_thread_id: {
          type: "string",
          description:
            "Optional explicit originating thread/conversation UUID. Never inferred across projects; omit for dashboard/local report only.",
        },
        node_overrides: {
          type: "object",
          description:
            "Optional per-node { model?, sessionId? } map keyed by node ID (cannot escalate access or callback targets).",
        },
      },
    },
  },
  {
    name: "flow_status",
    description: "Inspect the current state, node progress, and report paths of a run (or list recent runs).",
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Specific run_id to inspect. Omit to list the 10 most recent runs.",
        },
      },
    },
  },
  {
    name: "flow_stop",
    description:
      "Request verified cancellation of an active flow run (terminates running agent process trees and confirms state).",
    inputSchema: {
      type: "object",
      required: ["run_id"],
      properties: {
        run_id: { type: "string", description: "Run ID to cancel." },
        reason: { type: "string", description: "Optional cancellation reason." },
      },
    },
  },
  {
    name: "flow_clean",
    description:
      "Delete temporary one-shot CLI conversations spawned by completed flow run(s) while preserving local reports, pinned user sessions, and originating threads.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Specific completed run_id to clean. Omit to sweep the 20 most recent completed runs.",
        },
      },
    },
  },
];

export async function startMcpServer({ hostLabel = "mcp" } = {}) {
  const userConfig = loadUserConfig();
  const { adapters, warnings } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
  const callbackRouter = createCallbackRouter({ userConfig });
  const supervisor = new RunSupervisor({ adapters, callbackRouter, userConfig });
  const uiPort = userConfig.uiPort || 4789;

  writeHeartbeat(`mcp-${hostLabel}`, { version: SERVER_VERSION, alive: true });
  const hb = setInterval(() => {
    writeHeartbeat(`mcp-${hostLabel}`, { version: SERVER_VERSION, alive: true });
  }, 8000);
  hb.unref?.();

  async function handleTool(name, args = {}) {
    writeHeartbeat(`mcp-${hostLabel}`, { version: SERVER_VERSION, alive: true });

    if (name === "flow_list") {
      const flows = loadFlows({ projectPath: args.project_path || null }).map((f) => ({
        id: f.id,
        name: f.name,
        description: f.description,
        scope: f._scope,
        nodes: f.nodes.map((n) => ({
          id: n.id,
          adapter: n.adapter,
          access: n.access,
          model: n.model || null,
        })),
      }));
      const adapterStatus = [];
      for (const adp of adapters.values()) {
        const det = await adp.detect({ userConfig }).catch((e) => ({
          available: false,
          detail: e.message,
        }));
        adapterStatus.push({
          id: adp.id,
          name: adp.name,
          icon: adp.icon,
          builtin: Boolean(adp.builtin),
          capabilities: adp.capabilities,
          ...det,
        });
      }
      return { flows, adapters: adapterStatus, warnings };
    }

    if (name === "flow_run") {
      const flows = loadFlows({ projectPath: args.project_path || null });
      const flow = flows.find((f) => f.id === args.flow_id);
      if (!flow) {
        throw new Error(
          `Flow "${args.flow_id}" not found. Available: ${flows.map((f) => f.id).join(", ")}`
        );
      }
      const dispatched = supervisor.dispatchRun({
        flow,
        projectPath: args.project_path,
        input: args.input,
        origin: {
          host: args.origin_host || "unknown",
          threadId: args.origin_thread_id || null,
        },
        nodeOverrides: args.node_overrides || {},
        wait: false,
      });

      return {
        status: "DISPATCHED",
        run_id: dispatched.runId,
        flow_id: dispatched.flowId,
        project_path: dispatched.projectPath,
        origin: dispatched.origin,
        dashboard_url: `http://127.0.0.1:${uiPort}/?run=${dispatched.runId}`,
        note: "Run persisted durably and started in background. You may end this turn and wait for completion or inspect via flow_status.",
      };
    }

    if (name === "flow_status") {
      if (args.run_id) {
        const st = loadRunState(args.run_id);
        if (!st) throw new Error(`Run not found: ${args.run_id}`);
        return st;
      }
      const recent = listRuns(10).map((r) => ({
        runId: r.runId,
        flowId: r.flowId,
        projectName: r.projectName,
        status: r.status,
        durationSeconds: r.durationSeconds,
        createdAt: r.createdAt,
        callbackState: r.callback?.state || null,
      }));
      return { runs: recent };
    }

    if (name === "flow_stop") {
      return await supervisor.cancelRun(args.run_id, args.reason || "Stopped via MCP");
    }

    if (name === "flow_clean") {
      if (args.run_id) {
        return await supervisor.cleanupRunSessions(args.run_id);
      }
      const recent = listRuns(20).filter((r) =>
        ["SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN"].includes(r.status)
      );
      const summaries = [];
      let totalCleaned = 0;
      for (const r of recent) {
        const res = await supervisor.cleanupRunSessions(r.runId).catch((e) => ({
          runId: r.runId,
          cleanedCount: 0,
          error: e.message,
        }));
        totalCleaned += res.cleanedCount || 0;
        if ((res.cleanedCount || 0) > 0) summaries.push(res);
      }
      return { sweptRuns: recent.length, totalCleaned, runs: summaries };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  function send(obj) {
    process.stdout.write(JSON.stringify(obj) + "\n");
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined) return;

    try {
      if (method === "initialize") {
        const reqVer = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : "2025-03-26";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      }
      if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }
      if (method === "tools/call") {
        try {
          const data = await handleTool(params?.name, params?.arguments || {});
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              isError: false,
            },
          });
        } catch (err) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Error in ${params?.name}: ${err.message}` }],
              isError: true,
            },
          });
        }
        return;
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } });
    }
  });

  process.stdin.on("end", () => {
    clearInterval(hb);
    process.exit(0);
  });
}
