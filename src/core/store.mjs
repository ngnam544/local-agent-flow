import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSafeId, ensureFlowDirs } from "./paths.mjs";
import { getProcessStartHint, isPidAlive } from "./process.mjs";

export const TERMINAL_RUN_STATES = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN"]);

export function getRunDir(runId) {
  const safeId = assertSafeId(runId, "runId");
  const { runs } = ensureFlowDirs();
  return path.join(runs, safeId);
}

export function getRunPaths(runId) {
  const dir = getRunDir(runId);
  return {
    dir,
    stateFile: path.join(dir, "state.json"),
    flowSnapshotFile: path.join(dir, "flow.snapshot.json"),
    eventsFile: path.join(dir, "events.jsonl"),
    nodesDir: path.join(dir, "nodes"),
  };
}

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function createDurableRun({ runId, flow, projectPath, input, origin, callbackPolicy }) {
  const p = getRunPaths(runId);
  fs.mkdirSync(p.nodesDir, { recursive: true });

  const now = new Date().toISOString();
  const immutableFlow = JSON.parse(JSON.stringify(flow));
  writeJsonAtomic(p.flowSnapshotFile, immutableFlow);

  const nodesState = {};
  for (const n of immutableFlow.nodes) {
    nodesState[n.id] = {
      id: n.id,
      adapter: n.adapter,
      label: n.label || n.id,
      role: n.role || "",
      access: n.access || "read-only",
      model: n.model || "",
      status: "PENDING",
      attempt: 0,
      startedAt: null,
      finishedAt: null,
      durationSeconds: null,
      currentActivity: "",
      toolCallsCount: 0,
      effectiveModel: null,
      sessionId: null,
      sessionSource: null,
      sessionCleaned: false,
      ephemeral: false,
      reportFile: null,
      outputPreview: "",
      error: null,
      git: null,
      usage: null,
    };
  }

  const state = {
    schemaVersion: 1,
    runId,
    revision: 1,
    seq: 0,
    flowId: immutableFlow.id,
    flowName: immutableFlow.name || immutableFlow.id,
    projectPath,
    projectName: path.basename(projectPath),
    input,
    status: "QUEUED",
    owner: {
      pid: process.pid,
      processHint: getProcessStartHint(),
      claimedAt: now,
    },
    origin: origin || { host: "cli", threadId: null },
    cleanup: {
      policy: immutableFlow.defaults?.cleanupSessions || "on_success",
      state: "pending",
      cleanedCount: 0,
      updatedAt: null,
    },
    callback: {
      policy: callbackPolicy || (origin?.threadId ? "on_terminal" : "none"),
      state: origin?.threadId ? "pending" : "skipped",
      method: null,
      detail: null,
      updatedAt: now,
    },
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    durationSeconds: null,
    error: null,
    nodes: nodesState,
  };

  writeJsonAtomic(p.stateFile, state);
  return { state, paths: p };
}

export function loadRunState(runId) {
  const p = getRunPaths(runId);
  return readJsonSafe(p.stateFile);
}

export function loadFlowSnapshot(runId) {
  const p = getRunPaths(runId);
  return readJsonSafe(p.flowSnapshotFile);
}

export function updateRunState(runId, mutator) {
  const p = getRunPaths(runId);
  const current = readJsonSafe(p.stateFile);
  if (!current) throw new Error(`Run not found: ${runId}`);
  const next = mutator(current) || current;
  next.revision = (current.revision || 0) + 1;
  next.updatedAt = new Date().toISOString();
  writeJsonAtomic(p.stateFile, next);
  return next;
}

export function appendRunEvent(runId, evt) {
  const p = getRunPaths(runId);
  const current = readJsonSafe(p.stateFile);
  const nextSeq = (current?.seq || 0) + 1;
  if (current) {
    current.seq = nextSeq;
    writeJsonAtomic(p.stateFile, current);
  }
  const record = {
    seq: nextSeq,
    ts: new Date().toISOString(),
    ...evt,
  };
  fs.appendFileSync(p.eventsFile, JSON.stringify(record) + "\n", "utf8");
  return record;
}

export function readRunEvents(runId, fromIndex = 0) {
  const p = getRunPaths(runId);
  if (!fs.existsSync(p.eventsFile)) return [];
  const raw = fs.readFileSync(p.eventsFile, "utf8");
  const lines = raw.split(/\r?\n/);
  const events = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    try {
      events.push(JSON.parse(s));
    } catch {
      // tolerate trailing partial write
    }
  }
  return fromIndex > 0 ? events.slice(fromIndex) : events;
}

export function writeNodeReport(runId, nodeId, attemptId, markdown) {
  const p = getRunPaths(runId);
  const safeNode = assertSafeId(nodeId, "nodeId");
  const safeAttempt = assertSafeId(attemptId, "attemptId");
  const dir = path.join(p.nodesDir, safeNode, safeAttempt);
  fs.mkdirSync(dir, { recursive: true });
  const reportFile = path.join(dir, "report.md");
  fs.writeFileSync(reportFile, markdown, "utf8");
  return { artifactDir: dir, reportFile };
}

export function listRuns(limit = 30) {
  const { runs } = ensureFlowDirs();
  if (!fs.existsSync(runs)) return [];
  const entries = fs
    .readdirSync(runs, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const stateFile = path.join(runs, d.name, "state.json");
      if (!fs.existsSync(stateFile)) return null;
      return { stateFile, mtime: fs.statSync(stateFile).mtimeMs };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);

  return entries.map((e) => readJsonSafe(e.stateFile)).filter(Boolean);
}

/**
 * Reconciles runs left in QUEUED/RUNNING/CANCELLING when their owning supervisor
 * process is no longer alive. Marks them UNKNOWN without replaying uncertain writes.
 */
export function reconcileOrphanRuns() {
  const runs = listRuns(100);
  const reconciled = [];
  for (const run of runs) {
    if (TERMINAL_RUN_STATES.has(run.status)) continue;
    const ownerPid = run.owner?.pid;
    if (ownerPid && ownerPid !== process.pid && !isPidAlive(ownerPid)) {
      const now = new Date().toISOString();
      updateRunState(run.runId, (st) => {
        if (TERMINAL_RUN_STATES.has(st.status)) return st;
        st.status = "UNKNOWN";
        st.finishedAt = now;
        st.error = `Supervisor process (pid ${ownerPid}) terminated unexpectedly; run left in ${run.status}.`;
        for (const n of Object.values(st.nodes || {})) {
          if (n.status === "RUNNING" || n.status === "CANCELLING") {
            n.status = "UNKNOWN";
            n.finishedAt = now;
            n.error = "Orphaned after supervisor exit";
          }
        }
        return st;
      });
      appendRunEvent(run.runId, {
        type: "run_reconciled",
        status: "UNKNOWN",
        reason: `Orphaned owner pid ${ownerPid}`,
      });
      reconciled.push(run.runId);
    }
  }
  return reconciled;
}

export function writeHeartbeat(name, payload = {}) {
  const { heartbeats } = ensureFlowDirs();
  const safeName = assertSafeId(name, "heartbeatName");
  const file = path.join(heartbeats, `${safeName}.json`);
  const existing = readJsonSafe(file);
  const pids = Array.isArray(existing?.pids) ? existing.pids.filter(isPidAlive) : [];
  if (!pids.includes(process.pid)) pids.push(process.pid);
  writeJsonAtomic(file, {
    name: safeName,
    pid: process.pid,
    pids,
    lastSeenAt: new Date().toISOString(),
    ...payload,
  });
}

export function readHeartbeat(name, maxAgeMs = 20000) {
  const { heartbeats } = ensureFlowDirs();
  const safeName = assertSafeId(name, "heartbeatName");
  const file = path.join(heartbeats, `${safeName}.json`);
  const data = readJsonSafe(file);
  if (!data) return { alive: false, pids: [], data: null };
  const livePids = (Array.isArray(data.pids) ? data.pids : [data.pid]).filter(isPidAlive);
  const fresh = data.lastSeenAt ? Date.now() - Date.parse(data.lastSeenAt) < maxAgeMs : false;
  return {
    alive: livePids.length > 0 && (fresh || data.alive === true),
    pids: livePids,
    data,
  };
}
