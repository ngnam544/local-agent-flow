import { validateFlow } from "./dag.mjs";
import { captureGitBaseline, diffGitFromBaseline } from "./git.mjs";
import { acquireSessionLock, acquireWorkspaceLock } from "./locks.mjs";
import { canonicalizeWorkspace, makeId, truncateText } from "./paths.mjs";
import {
  appendRunEvent,
  createDurableRun,
  loadRunState,
  reconcileOrphanRuns,
  TERMINAL_RUN_STATES,
  updateRunState,
  writeNodeReport,
} from "./store.mjs";
import { renderNodePrompt } from "./templates.mjs";

function formatNodeReportMarkdown({ runId, node, attemptId, result, git, prompt }) {
  const lines = [
    `# Node Report: ${node.label || node.id} (${node.adapter})`,
    "",
    `- **Run ID:** \`${runId}\``,
    `- **Node ID:** \`${node.id}\` (\`${attemptId}\`)`,
    `- **Status:** \`${result.status}\``,
    `- **Access:** \`${node.access}\``,
    `- **Effective Model:** \`${result.effectiveModel || node.model || "default"}\``,
    `- **Session ID:** \`${result.sessionId || "n/a"}\``,
    `- **Exit Code:** \`${result.exitCode ?? "n/a"}\``,
    "",
    "## Output",
    "",
    result.output || "(empty)",
    "",
  ];
  if (git) {
    lines.push("## Git Changes Attributable to This Node", "");
    if (git.newlyTouchedFiles.length > 0) {
      for (const f of git.newlyTouchedFiles) lines.push(`- \`${f}\``);
    } else {
      lines.push("- (none)");
    }
    lines.push("", "```text", git.diffStat || "(no unstaged diff)", "```", "");
  }
  if (result.error) {
    lines.push("## Error", "", "```text", result.error, "```", "");
  }
  lines.push("## Prompt Sent", "", "```text", truncateText(prompt || "", 4000), "```", "");
  return lines.join("\n");
}

/**
 * Authoritative Run Supervisor:
 * - Owns the single run state machine (QUEUED -> RUNNING -> SUCCEEDED/FAILED/CANCELLING->CANCELLED/UNKNOWN).
 * - Enforces cross-run workspace locks and verified cancellation.
 * - Executes strict DAG waves deterministically and triggers decoupled origin callbacks.
 */
export class RunSupervisor {
  constructor({ adapters, callbackRouter = null, userConfig = {} }) {
    this.adapters = adapters; // Map<id, Adapter>
    this.callbackRouter = callbackRouter;
    this.userConfig = userConfig;
    this.activeRuns = new Map(); // runId -> { cancelling, activeHandles: Map<nodeId, handle>, promise }
    reconcileOrphanRuns();
  }

  /**
   * Durably creates a run and starts execution asynchronously.
   * Returns only AFTER durable state.json + flow.snapshot.json are persisted.
   */
  dispatchRun({
    flow,
    projectPath,
    input,
    origin = { host: "cli", threadId: null },
    nodeOverrides = {},
    wait = false,
  }) {
    const canonicalCwd = canonicalizeWorkspace(projectPath);

    // Apply safe per-node overrides (model / sessionId only — never escalation of access or callbacks)
    const effectiveFlow = JSON.parse(JSON.stringify(flow));
    for (const n of effectiveFlow.nodes) {
      const ov = nodeOverrides?.[n.id];
      if (ov && typeof ov === "object") {
        if (ov.model) n.model = String(ov.model).trim();
        if (ov.sessionId) n.sessionId = String(ov.sessionId).trim();
      }
    }

    const validation = validateFlow(effectiveFlow, this.adapters);
    if (!validation.valid) {
      const err = new Error(`Invalid flow "${effectiveFlow.id}": ${validation.errors.join("; ")}`);
      err.code = "INVALID_FLOW";
      err.validationErrors = validation.errors;
      throw err;
    }

    const runId = makeId("run");
    const { state } = createDurableRun({
      runId,
      flow: effectiveFlow,
      projectPath: canonicalCwd,
      input: String(input || ""),
      origin: {
        host: origin?.host || "cli",
        threadId: origin?.threadId ? String(origin.threadId).trim() : null,
      },
    });

    appendRunEvent(runId, {
      type: "run_queued",
      flowId: effectiveFlow.id,
      projectPath: canonicalCwd,
      origin: state.origin,
    });

    const ctx = {
      cancelling: false,
      activeHandles: new Map(),
      promise: null,
    };
    this.activeRuns.set(runId, ctx);

    const execPromise = this._executeRun(runId, effectiveFlow, validation, canonicalCwd, String(input || ""), ctx)
      .finally(() => {
        this.activeRuns.delete(runId);
      });
    ctx.promise = execPromise;

    if (wait) {
      return execPromise;
    }

    return {
      runId,
      status: "QUEUED",
      flowId: effectiveFlow.id,
      projectPath: canonicalCwd,
      origin: state.origin,
      done: execPromise,
    };
  }

  /**
   * Verified cancellation:
   * Transitions RUNNING -> CANCELLING atomically, cancels every active adapter
   * handle, waits for process termination confirmation, and records CANCELLED
   * or UNKNOWN (never silently lies that a live agent stopped).
   */
  async cancelRun(runId, reason = "Cancelled by user") {
    const state = loadRunState(runId);
    if (!state) throw new Error(`Run not found: ${runId}`);
    if (TERMINAL_RUN_STATES.has(state.status)) {
      return { ok: true, status: state.status, alreadyTerminal: true };
    }

    const active = this.activeRuns.get(runId);
    if (active) {
      active.cancelling = true;
    }

    updateRunState(runId, (st) => {
      if (TERMINAL_RUN_STATES.has(st.status)) return st;
      st.status = "CANCELLING";
      st.error = reason;
      return st;
    });
    appendRunEvent(runId, { type: "run_cancelling", reason });

    let allConfirmed = true;
    if (active) {
      const cancelPromises = [];
      for (const [nodeId, handle] of active.activeHandles.entries()) {
        cancelPromises.push(
          Promise.resolve(handle.cancel(reason))
            .then((res) => {
              if (res && res.confirmed === false) allConfirmed = false;
              appendRunEvent(runId, {
                type: "node_cancel_ack",
                nodeId,
                confirmed: res?.confirmed !== false,
                method: res?.method || "cancel",
              });
            })
            .catch(() => {
              allConfirmed = false;
            })
        );
      }
      await Promise.all(cancelPromises);
      await Promise.race([active.promise, new Promise((r) => setTimeout(r, 4000))]);
    } else {
      // Run belongs to another or crashed process; cannot confirm cancellation directly
      allConfirmed = false;
    }

    const finalState = updateRunState(runId, (st) => {
      if (TERMINAL_RUN_STATES.has(st.status)) return st;
      st.status = allConfirmed ? "CANCELLED" : "UNKNOWN";
      st.finishedAt = new Date().toISOString();
      if (!allConfirmed) {
        st.error = `${reason} (cancellation could not be confirmed for all child processes)`;
      }
      st.callback.state = "skipped";
      st.callback.detail = "Skipped due to cancellation";
      return st;
    });

    return {
      ok: allConfirmed,
      status: finalState.status,
      confirmed: allConfirmed,
    };
  }

  async _executeRun(runId, flow, validation, canonicalCwd, input, runCtx) {
    const runStartedMs = Date.now();
    const nowIso = new Date().toISOString();

    updateRunState(runId, (st) => {
      if (st.status !== "QUEUED") return st;
      st.status = "RUNNING";
      st.startedAt = nowIso;
      return st;
    });
    appendRunEvent(runId, { type: "run_started", flowId: flow.id });

    const nodeOutputs = new Map();
    const budget = flow.defaults?.globalPromptBudgetChars || 24000;
    let runFailedError = null;

    try {
      for (const wave of validation.waves) {
        if (runCtx.cancelling || loadRunState(runId)?.status === "CANCELLING") {
          break;
        }

        await Promise.all(
          wave.map(async (nodeId) => {
            const node = validation.nodeMap.get(nodeId);
            const parentIds = validation.parents.get(nodeId) || [];
            const joinPolicy = node.joinPolicy || "all_success";

            // Join policy check
            if (joinPolicy === "all_success") {
              const failedParent = parentIds.find((pid) => {
                const res = nodeOutputs.get(pid);
                return !res || res.status !== "SUCCESS";
              });
              if (failedParent) {
                updateRunState(runId, (st) => {
                  st.nodes[nodeId].status = "SKIPPED";
                  st.nodes[nodeId].error = `Skipped because upstream node "${failedParent}" did not succeed.`;
                  return st;
                });
                appendRunEvent(runId, { type: "node_skipped", nodeId, failedParent });
                nodeOutputs.set(nodeId, { status: "SKIPPED", output: "" });
                return;
              }
            }

            if (runCtx.cancelling) {
              updateRunState(runId, (st) => {
                st.nodes[nodeId].status = "CANCELLED";
                return st;
              });
              nodeOutputs.set(nodeId, { status: "CANCELLED", output: "" });
              return;
            }

            const res = await this._executeNode({
              runId,
              flow,
              node,
              parentIds,
              canonicalCwd,
              input,
              nodeOutputs,
              globalBudgetChars: budget,
              runCtx,
            });
            nodeOutputs.set(nodeId, res);

            if (res.status !== "SUCCESS" && res.status !== "CANCELLED" && !runFailedError) {
              runFailedError = `Node "${nodeId}" ended with ${res.status}: ${res.error || "unknown error"}`;
            }
          })
        );
      }
    } catch (err) {
      runFailedError = err.message || String(err);
    }

    const durationSeconds = Math.round(((Date.now() - runStartedMs) / 1000) * 10) / 10;
    const finishedAt = new Date().toISOString();

    const finalState = updateRunState(runId, (st) => {
      if (TERMINAL_RUN_STATES.has(st.status)) return st;
      st.finishedAt = finishedAt;
      st.durationSeconds = durationSeconds;
      if (runCtx.cancelling || st.status === "CANCELLING") {
        st.status = "CANCELLED";
        st.callback.state = "skipped";
        st.callback.detail = "Skipped due to cancellation";
      } else if (runFailedError) {
        st.status = "FAILED";
        st.error = runFailedError;
      } else {
        st.status = "SUCCEEDED";
      }
      return st;
    });

    appendRunEvent(runId, {
      type: "run_finished",
      status: finalState.status,
      durationSeconds,
      error: finalState.error,
    });

    // Auto-cleanup temporary flow-spawned sessions according to policy (default: on_success)
    const cleanupPolicy =
      flow.defaults?.cleanupSessions || this.userConfig.cleanupSessions || "on_success";
    const shouldAutoClean =
      (cleanupPolicy === "on_success" && finalState.status === "SUCCEEDED") ||
      cleanupPolicy === "always";

    if (shouldAutoClean) {
      await this.cleanupRunSessions(runId).catch(() => {});
    } else {
      updateRunState(runId, (st) => {
        if (!st.cleanup) st.cleanup = { policy: cleanupPolicy };
        st.cleanup.policy = cleanupPolicy;
        st.cleanup.state = "kept";
        st.cleanup.updatedAt = new Date().toISOString();
        return st;
      });
    }

    const refreshedState = loadRunState(runId) || finalState;

    // Decoupled Callback Delivery (never on CANCELLED runs)
    if (
      this.callbackRouter &&
      refreshedState.status !== "CANCELLED" &&
      refreshedState.callback?.policy === "on_terminal" &&
      refreshedState.origin?.threadId
    ) {
      await this._deliverRunCallback(runId, refreshedState, flow, nodeOutputs);
    }

    return loadRunState(runId);
  }

  /**
   * Safely deletes ONLY temporary sessions spawned fresh by this run (`sessionSource === "new"`).
   * Hard invariants:
   * - NEVER deletes `origin.threadId` (the user's calling conversation).
   * - NEVER deletes `sessionSource === "pinned"` (user-supplied conversation IDs).
   * - Deduplicates shared `reuseSessionFrom` sessions and marks all sharing nodes cleaned.
   */
  async cleanupRunSessions(runId) {
    const st = loadRunState(runId);
    if (!st) throw new Error(`Run not found: ${runId}`);
    if (!TERMINAL_RUN_STATES.has(st.status)) {
      throw new Error(`Cannot clean sessions while run ${runId} is still ${st.status}`);
    }

    const originThreadId = st.origin?.threadId ? String(st.origin.threadId).trim() : null;
    const targets = new Map(); // key `${adapter}:${sessionId}` -> { adapterId, sessionId, ephemeral, nodeIds: [] }

    // 1) Collect fresh spawned sessions (`sessionSource === "new"`)
    for (const ns of Object.values(st.nodes || {})) {
      if (ns.sessionSource !== "new") continue;
      if (ns.sessionCleaned) continue;
      const sid = ns.sessionId ? String(ns.sessionId).trim() : "";
      if (!sid && !ns.ephemeral) continue;
      if (originThreadId && sid === originThreadId) continue;

      const key = `${ns.adapter}:${sid || ns.id}`;
      if (!targets.has(key)) {
        targets.set(key, {
          adapterId: ns.adapter,
          sessionId: sid || null,
          ephemeral: Boolean(ns.ephemeral),
          nodeIds: [ns.id],
        });
      } else {
        targets.get(key).nodeIds.push(ns.id);
      }
    }

    // Also include downstream `reused:<id>` nodes in nodeIds so their UI badge marks cleaned too
    for (const ns of Object.values(st.nodes || {})) {
      if (!ns.sessionId || !String(ns.sessionSource || "").startsWith("reused:")) continue;
      const key = `${ns.adapter}:${String(ns.sessionId).trim()}`;
      if (targets.has(key) && !targets.get(key).nodeIds.includes(ns.id)) {
        targets.get(key).nodeIds.push(ns.id);
      }
    }

    const results = [];
    let cleanedCount = 0;

    for (const t of targets.values()) {
      const adapter = this.adapters.get(t.adapterId);
      if (!adapter || typeof adapter.cleanupSession !== "function") {
        results.push({
          adapter: t.adapterId,
          sessionId: t.sessionId,
          cleaned: false,
          method: "unsupported",
        });
        continue;
      }
      try {
        const res = await adapter.cleanupSession({
          sessionId: t.sessionId,
          projectPath: st.projectPath,
          userConfig: this.userConfig,
          ephemeral: t.ephemeral,
        });
        const ok = Boolean(res?.cleaned);
        if (ok) cleanedCount += 1;
        results.push({
          adapter: t.adapterId,
          sessionId: t.sessionId,
          nodeIds: t.nodeIds,
          cleaned: ok,
          method: res?.method || "cleanupSession",
          error: res?.error || null,
        });
      } catch (err) {
        results.push({
          adapter: t.adapterId,
          sessionId: t.sessionId,
          nodeIds: t.nodeIds,
          cleaned: false,
          method: "error",
          error: truncateText(err.message || String(err), 300),
        });
      }
    }

    const cleanedNodeIds = new Set(
      results.filter((r) => r.cleaned).flatMap((r) => r.nodeIds || [])
    );
    const nowIso = new Date().toISOString();

    updateRunState(runId, (cur) => {
      for (const nid of cleanedNodeIds) {
        if (cur.nodes?.[nid]) cur.nodes[nid].sessionCleaned = true;
      }
      cur.cleanup = {
        policy: cur.cleanup?.policy || "on_success",
        state: "done",
        cleanedCount: (cur.cleanup?.cleanedCount || 0) + cleanedCount,
        results,
        updatedAt: nowIso,
      };
      return cur;
    });

    appendRunEvent(runId, {
      type: "sessions_cleaned",
      cleanedCount,
      results,
    });

    return { runId, cleanedCount, results };
  }

  async _executeNode({
    runId,
    flow,
    node,
    parentIds,
    canonicalCwd,
    input,
    nodeOutputs,
    globalBudgetChars,
    runCtx,
  }) {
    const adapter = this.adapters.get(node.adapter);
    if (!adapter) {
      const res = {
        status: "ERROR",
        output: "",
        error: `Adapter "${node.adapter}" is not registered.`,
      };
      updateRunState(runId, (st) => {
        st.nodes[node.id].status = "FAILED";
        st.nodes[node.id].error = res.error;
        return st;
      });
      return res;
    }

    const attemptId = "attempt-1";
    const nodeStartedMs = Date.now();
    const prompt = renderNodePrompt({
      node,
      input,
      projectPath: canonicalCwd,
      parentIdsOrdered: parentIds,
      nodeOutputs,
      globalBudgetChars,
    });

    // Lock mode: shared reader ONLY when node is read-only AND adapter enforces read-only
    const needsExclusiveLock =
      node.access === "write" || adapter.capabilities?.readOnlyEnforcement !== "enforced";

    const effectiveSessionId =
      node.sessionId ||
      (node.reuseSessionFrom ? nodeOutputs.get(node.reuseSessionFrom)?.sessionId || null : null);
    const sessionSource = node.sessionId
      ? "pinned"
      : node.reuseSessionFrom
      ? `reused:${node.reuseSessionFrom}`
      : "new";

    let wsLock = null;
    let sessLock = null;

    try {
      wsLock = await acquireWorkspaceLock({
        canonicalWorkspace: canonicalCwd,
        mode: needsExclusiveLock ? "write" : "read",
        runId,
        nodeId: node.id,
        waitTimeoutMs: 0,
      });

      if (effectiveSessionId) {
        sessLock = await acquireSessionLock({
          adapterId: adapter.id,
          sessionId: effectiveSessionId,
          runId,
          nodeId: node.id,
          waitTimeoutMs: 5000,
        });
      }

      const gitBaseline = await captureGitBaseline(canonicalCwd);

      updateRunState(runId, (st) => {
        const ns = st.nodes[node.id];
        ns.status = "RUNNING";
        ns.attempt = 1;
        ns.startedAt = new Date().toISOString();
        ns.sessionId = effectiveSessionId || ns.sessionId || null;
        ns.sessionSource = sessionSource;
        ns.currentActivity = `Starting ${adapter.name || adapter.id}...`;
        return st;
      });
      appendRunEvent(runId, {
        type: "node_started",
        nodeId: node.id,
        attemptId,
        adapter: adapter.id,
        access: node.access,
        lockMode: needsExclusiveLock ? "exclusive" : "shared",
        sessionId: effectiveSessionId,
        sessionSource,
      });

      const { artifactDir } = writeNodeReport(runId, node.id, attemptId, "(running...)");

      const emit = (evt) => {
        if (!evt || typeof evt !== "object") return;
        appendRunEvent(runId, {
          nodeId: node.id,
          attemptId,
          ...evt,
        });
        updateRunState(runId, (st) => {
          const ns = st.nodes[node.id];
          if (evt.type === "tool_start") {
            ns.toolCallsCount = (ns.toolCallsCount || 0) + 1;
            ns.currentActivity = `Running ${evt.toolName || "tool"}${evt.summary ? `: ${evt.summary}` : ""}`;
          } else if (evt.type === "tool_done") {
            ns.currentActivity = `Finished ${evt.toolName || "tool"}`;
          } else if (evt.type === "text_delta") {
            ns.currentActivity = "Writing response...";
          } else if (evt.type === "status" && evt.message) {
            ns.currentActivity = truncateText(String(evt.message), 160);
          } else if (evt.type === "init" && evt.sessionId) {
            ns.sessionId = evt.sessionId;
          }
          return st;
        });
      };

      const timeoutSec =
        node.timeoutSeconds > 0
          ? node.timeoutSeconds
          : flow.defaults?.timeoutSeconds > 0
          ? flow.defaults.timeoutSeconds
          : 0;

      const cleanupPolicy =
        flow.defaults?.cleanupSessions || this.userConfig.cleanupSessions || "on_success";
      const isReusedDownstream = flow.nodes.some((other) => other.reuseSessionFrom === node.id);
      const useEphemeral = !effectiveSessionId && !isReusedDownstream && cleanupPolicy === "always";
      const useNoPersist = !effectiveSessionId && !isReusedDownstream && cleanupPolicy !== "keep";

      const handle = adapter.start(
        {
          runId,
          nodeId: node.id,
          attemptId,
          projectPath: canonicalCwd,
          prompt,
          access: node.access,
          model: node.model || null,
          preset: node.preset || null,
          sessionId: effectiveSessionId,
          ephemeral: useEphemeral,
          noPersist: useNoPersist,
          startupTimeoutMs: 45000,
          timeoutMs: timeoutSec > 0 ? timeoutSec * 1000 : 0,
          artifactDir,
          userConfig: this.userConfig,
        },
        emit
      );

      runCtx.activeHandles.set(node.id, handle);

      // Guard against late cancel arriving right before activeHandles.set()
      if (runCtx.cancelling) {
        await handle.cancel("Cancelled before start");
      }

      const rawResult = await handle.result;
      runCtx.activeHandles.delete(node.id);

      const git = await diffGitFromBaseline(canonicalCwd, gitBaseline);
      const durationSeconds = Math.round(((Date.now() - nodeStartedMs) / 1000) * 10) / 10;

      const reportMd = formatNodeReportMarkdown({
        runId,
        node,
        attemptId,
        result: rawResult,
        git,
        prompt,
      });
      const { reportFile } = writeNodeReport(runId, node.id, attemptId, reportMd);

      const normalizedStatus =
        runCtx.cancelling && rawResult.status !== "SUCCESS"
          ? "CANCELLED"
          : rawResult.status || "ERROR";

      updateRunState(runId, (st) => {
        const ns = st.nodes[node.id];
        ns.status =
          normalizedStatus === "SUCCESS"
            ? "SUCCEEDED"
            : normalizedStatus === "CANCELLED"
            ? "CANCELLED"
            : "FAILED";
        ns.finishedAt = new Date().toISOString();
        ns.durationSeconds = durationSeconds;
        ns.effectiveModel = rawResult.effectiveModel || node.model || null;
        ns.sessionId = rawResult.sessionId || ns.sessionId || null;
        ns.ephemeral = Boolean(rawResult.ephemeral);
        if (rawResult.ephemeral) ns.sessionCleaned = true;
        ns.reportFile = reportFile;
        ns.outputPreview = truncateText(rawResult.output || "", 4000);
        ns.error = rawResult.error || null;
        ns.git = git;
        ns.usage = rawResult.usage || null;
        ns.currentActivity =
          normalizedStatus === "SUCCESS"
            ? "Done"
            : rawResult.error || normalizedStatus;
        return st;
      });

      appendRunEvent(runId, {
        type: "node_finished",
        nodeId: node.id,
        attemptId,
        status: normalizedStatus,
        durationSeconds,
        reportFile,
      });

      return {
        ...rawResult,
        sessionId: rawResult.sessionId || effectiveSessionId || null,
        status: normalizedStatus,
        reportFile,
        git,
        durationSeconds,
      };
    } catch (err) {
      const durationSeconds = Math.round(((Date.now() - nodeStartedMs) / 1000) * 10) / 10;
      const errMsg = err.message || String(err);
      updateRunState(runId, (st) => {
        const ns = st.nodes[node.id];
        ns.status = "FAILED";
        ns.finishedAt = new Date().toISOString();
        ns.durationSeconds = durationSeconds;
        ns.error = errMsg;
        ns.currentActivity = `Error: ${truncateText(errMsg, 120)}`;
        return st;
      });
      appendRunEvent(runId, {
        type: "node_finished",
        nodeId: node.id,
        attemptId,
        status: "ERROR",
        error: errMsg,
      });
      return { status: "ERROR", output: "", error: errMsg, git: null };
    } finally {
      runCtx.activeHandles.delete(node.id);
      if (sessLock) await sessLock.release();
      if (wsLock) await wsLock.release();
    }
  }

  async _deliverRunCallback(runId, finalState, flow, nodeOutputs) {
    updateRunState(runId, (st) => {
      st.callback.state = "sending";
      st.callback.updatedAt = new Date().toISOString();
      return st;
    });

    // Pick terminal leaf nodes in deterministic flow order
    const lastWave = flow.nodes.filter(
      (n) => !flow.edges.some((e) => e.source === n.id)
    );
    const summaryParts = lastWave.map((n) => {
      const res = nodeOutputs.get(n.id);
      return [
        `### ${n.label || n.id} (${n.adapter} · ${res?.status || "UNKNOWN"})`,
        res?.reportFile ? `Report: ${res.reportFile}` : "",
        truncateText(res?.output || res?.error || "(no output)", 4000),
      ]
        .filter(Boolean)
        .join("\n");
    });

    const sessionChain = flow.nodes
      .map((n) => {
        const sid = finalState.nodes?.[n.id]?.sessionId || nodeOutputs.get(n.id)?.sessionId;
        return `${n.id}(${n.adapter}:${sid ? sid.slice(0, 8) : "n/a"})`;
      })
      .join(" -> ");

    const cleanupNote =
      finalState.cleanup?.state === "done"
        ? `Temp chats cleaned: ${finalState.cleanup.cleanedCount}`
        : `Temp chats policy: ${finalState.cleanup?.policy || "on_success"}`;

    const message = [
      `[LOCAL-AGENT-FLOW CALLBACK | run=${runId} | flow=${flow.id} | status=${finalState.status} | duration=${finalState.durationSeconds}s]`,
      `Conversations: ${sessionChain} (${cleanupNote})`,
      "",
      summaryParts.join("\n\n"),
      "",
      "Note: This is an automated completion callback. Do not recursively trigger another flow unless the user explicitly asks.",
    ].join("\n");

    try {
      const res = await this.callbackRouter.deliver({
        origin: finalState.origin,
        projectPath: finalState.projectPath,
        runId,
        message,
      });
      updateRunState(runId, (st) => {
        st.callback.state = res.state || (res.delivered ? "accepted" : "failed");
        st.callback.method = res.method || null;
        st.callback.detail = res.detail || res.error || null;
        st.callback.updatedAt = new Date().toISOString();
        return st;
      });
      appendRunEvent(runId, {
        type: "callback_result",
        state: res.state,
        method: res.method,
        detail: res.detail || res.error || null,
      });
    } catch (err) {
      updateRunState(runId, (st) => {
        st.callback.state = "failed";
        st.callback.detail = err.message || String(err);
        st.callback.updatedAt = new Date().toISOString();
        return st;
      });
      appendRunEvent(runId, {
        type: "callback_result",
        state: "failed",
        detail: err.message || String(err),
      });
    }
  }
}
