import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addEdge,
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  useEdgesState,
  useNodesState,
} from "@xyflow/react";
import AgentNode from "./AgentNode.jsx";
import { DICT, fmtTime } from "./i18n.js";

const nodeTypes = { agent: AgentNode };

function getCsrfToken() {
  return document.querySelector('meta[name="laf-csrf"]')?.getAttribute("content") || "";
}

async function apiFetch(url, options = {}) {
  const headers = {
    "X-Flow-Token": getCsrfToken(),
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export default function App() {
  const [lang, setLang] = useState("en");
  const t = DICT[lang];

  const [railTab, setRailTab] = useState("palette");
  const [health, setHealth] = useState(null);
  const [flows, setFlows] = useState([]);
  const [selectedFlowId, setSelectedFlowId] = useState("");
  const [runs, setRuns] = useState([]);
  const [activeRunId, setActiveRunId] = useState(
    () => new URLSearchParams(location.search).get("run") || null
  );
  const [activeRun, setActiveRun] = useState(null);
  const [runFlowSnapshot, setRunFlowSnapshot] = useState(null);
  const [tickNow, setTickNow] = useState(Date.now());

  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const [selectedNodeId, setSelectedNodeId] = useState(null);

  const [runModalOpen, setRunModalOpen] = useState(false);
  const [projectPath, setProjectPath] = useState("");
  const [taskInput, setTaskInput] = useState("");
  const [toast, setToast] = useState("");

  const importInputRef = useRef(null);
  const streamAbortRef = useRef(null);

  const notify = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2800);
  }, []);

  const adaptersById = useMemo(() => {
    const m = new Map();
    for (const a of health?.adapters || []) m.set(a.id, a);
    return m;
  }, [health]);

  const loadBootstrap = useCallback(async () => {
    try {
      const [h, f, r] = await Promise.all([
        apiFetch("/api/health"),
        apiFetch("/api/flows"),
        apiFetch("/api/runs"),
      ]);
      setHealth(h);
      setFlows(f.flows || []);
      setRuns(r.runs || []);
      setSelectedFlowId((prev) => prev || f.flows?.[0]?.id || "");
    } catch (err) {
      notify(err.message);
    }
  }, [notify]);

  useEffect(() => {
    loadBootstrap();
    const iv = setInterval(() => {
      apiFetch("/api/runs")
        .then((r) => setRuns(r.runs || []))
        .catch(() => {});
    }, 3500);
    return () => clearInterval(iv);
  }, [loadBootstrap]);

  useEffect(() => {
    const iv = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const currentFlow = useMemo(
    () => flows.find((f) => f.id === selectedFlowId) || null,
    [flows, selectedFlowId]
  );

  // Sync canvas nodes/edges from either Live Run snapshot or Editable Flow
  useEffect(() => {
    const sourceFlow = activeRunId ? runFlowSnapshot : currentFlow;
    if (!sourceFlow) return;

    const rfNodes = (sourceFlow.nodes || []).map((n) => {
      const adp = adaptersById.get(n.adapter);
      const liveNode = activeRun?.nodes?.[n.id] || null;
      let liveSeconds = null;
      if (liveNode?.durationSeconds != null) {
        liveSeconds = liveNode.durationSeconds;
      } else if (liveNode?.status === "RUNNING" && liveNode.startedAt) {
        liveSeconds = Math.max(0, Math.round((tickNow - Date.parse(liveNode.startedAt)) / 1000));
      }

      return {
        id: n.id,
        type: "agent",
        position: n.position || { x: 80, y: 120 },
        data: {
          ...n,
          icon: adp?.icon || "⚡",
          tReadOnly: t.readOnly,
          tWrite: t.write,
          lang,
          liveStatus: liveNode?.status || null,
          liveActivity: liveNode?.currentActivity || null,
          liveSessionId: liveNode?.sessionId || null,
          liveSessionSource: liveNode?.sessionSource || null,
          effectiveModel: liveNode?.effectiveModel || null,
          liveSeconds,
        },
      };
    });

    const rfEdges = (sourceFlow.edges || []).map((e) => {
      const srcLive = activeRun?.nodes?.[e.source]?.status;
      return {
        id: e.id || `${e.source}-${e.target}`,
        source: e.source,
        target: e.target,
        animated: srcLive === "RUNNING",
        markerEnd: { type: MarkerType.ArrowClosed, color: srcLive === "SUCCEEDED" ? "#38d39f" : "#58a6ff" },
        style: { stroke: srcLive === "SUCCEEDED" ? "#38d39f" : "#58a6ff", strokeWidth: 2 },
      };
    });

    setNodes(rfNodes);
    setEdges(rfEdges);
  }, [activeRunId, runFlowSnapshot, currentFlow, activeRun, adaptersById, tickNow, lang, t, setNodes, setEdges]);

  // Authenticated fetch-based SSE stream for active run
  useEffect(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    if (!activeRunId) {
      setActiveRun(null);
      setRunFlowSnapshot(null);
      return;
    }

    const controller = new AbortController();
    streamAbortRef.current = controller;

    (async () => {
      try {
        const init = await apiFetch(`/api/runs/${encodeURIComponent(activeRunId)}`);
        setActiveRun(init.run);
        setRunFlowSnapshot(init.flow);

        const resp = await fetch(
          `/api/runs/${encodeURIComponent(activeRunId)}/stream?offset=${(init.events || []).length}`,
          {
            headers: { "X-Flow-Token": getCsrfToken() },
            credentials: "same-origin",
            signal: controller.signal,
          }
        );
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let carry = "";
        let eventName = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          carry += decoder.decode(value, { stream: true });
          const lines = carry.split("\n");
          carry = lines.pop() || "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:") && eventName === "run") {
              try {
                setActiveRun(JSON.parse(line.slice(5).trim()));
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // aborted or disconnected
      }
    })();

    return () => controller.abort();
  }, [activeRunId]);

  const onConnect = useCallback(
    (params) => {
      if (activeRunId) return;
      setEdges((eds) =>
        addEdge(
          {
            ...params,
            markerEnd: { type: MarkerType.ArrowClosed, color: "#58a6ff" },
            style: { stroke: "#58a6ff", strokeWidth: 2 },
          },
          eds
        )
      );
    },
    [activeRunId, setEdges]
  );

  const addAdapterNode = useCallback(
    (adapter, pos = null) => {
      if (activeRunId) setActiveRunId(null);
      const id = `${adapter.id.replace(/[^a-z0-9]/gi, "_")}_${Date.now().toString(36).slice(-4)}`;
      const isPreset = adapter.id === "preset-cmd";
      const newNode = {
        id,
        type: "agent",
        position: pos || { x: 140 + (nodes.length % 4) * 90, y: 120 + (nodes.length % 3) * 80 },
        data: {
          id,
          adapter: adapter.id,
          label: adapter.name,
          role: isPreset ? "qa" : "build",
          access: isPreset ? "write" : "read-only",
          model: "",
          preset: isPreset ? "test" : undefined,
          promptTemplate: "{{input}}",
          icon: adapter.icon || "⚡",
          tReadOnly: t.readOnly,
          tWrite: t.write,
          lang,
        },
      };
      setNodes((nds) => [...nds, newNode]);
      setSelectedNodeId(id);
    },
    [activeRunId, nodes.length, setNodes, t, lang]
  );

  const buildFlowPayloadFromCanvas = useCallback(() => {
    const base = currentFlow || {
      schemaVersion: 1,
      id: `custom_${Date.now().toString(36)}`,
      name: "Custom Flow",
      description: "",
      defaults: { timeoutSeconds: 0, globalPromptBudgetChars: 24000 },
    };
    return {
      schemaVersion: 1,
      id: base.id,
      name: base.name,
      description: base.description || "",
      defaults: base.defaults || { timeoutSeconds: 0, globalPromptBudgetChars: 24000 },
      nodes: nodes.map((n) => ({
        id: n.id,
        adapter: n.data.adapter,
        label: n.data.label,
        role: n.data.role || "",
        access: n.data.access === "write" ? "write" : "read-only",
        model: n.data.model || "",
        sessionId: n.data.sessionId || undefined,
        reuseSessionFrom: n.data.reuseSessionFrom || undefined,
        preset: n.data.preset || undefined,
        joinPolicy: n.data.joinPolicy || "all_success",
        position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
        promptTemplate: n.data.promptTemplate || "",
      })),
      edges: edges.map((e, i) => ({
        id: e.id || `e${i + 1}`,
        source: e.source,
        target: e.target,
      })),
    };
  }, [currentFlow, nodes, edges]);

  const handleSaveFlow = async () => {
    try {
      const payload = buildFlowPayloadFromCanvas();
      const res = await apiFetch("/api/flows", { method: "POST", body: JSON.stringify(payload) });
      await loadBootstrap();
      setSelectedFlowId(res.flow.id);
      notify(t.savedToast);
    } catch (err) {
      notify(err.message);
    }
  };

  const handleNewFlow = () => {
    setActiveRunId(null);
    const id = `flow_${Date.now().toString(36).slice(-5)}`;
    const blank = {
      schemaVersion: 1,
      id,
      name: `Custom Flow (${id})`,
      description: "",
      defaults: { timeoutSeconds: 0, globalPromptBudgetChars: 24000 },
      nodes: [],
      edges: [],
    };
    setFlows((prev) => [blank, ...prev]);
    setSelectedFlowId(id);
    setNodes([]);
    setEdges([]);
    setSelectedNodeId(null);
  };

  const handleExport = () => {
    const payload = buildFlowPayloadFromCanvas();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${payload.id}.flow.json`;
    a.click();
  };

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await apiFetch("/api/flows", { method: "POST", body: JSON.stringify(parsed) });
      await loadBootstrap();
      setActiveRunId(null);
      setSelectedFlowId(res.flow.id);
      notify(`Imported ${res.flow.id}`);
    } catch (err) {
      notify(err.message);
    } finally {
      e.target.value = "";
    }
  };

  const handleStartRun = async () => {
    try {
      const flow = buildFlowPayloadFromCanvas();
      const res = await apiFetch("/api/runs", {
        method: "POST",
        body: JSON.stringify({ flow, projectPath, input: taskInput }),
      });
      setRunModalOpen(false);
      setTaskInput("");
      setActiveRunId(res.runId);
      setRailTab("runs");
      history.replaceState(null, "", `/?run=${encodeURIComponent(res.runId)}`);
    } catch (err) {
      notify(err.message);
    }
  };

  const handleStopRun = async () => {
    if (!activeRunId) return;
    try {
      await apiFetch(`/api/runs/${encodeURIComponent(activeRunId)}/stop`, { method: "POST" });
      notify(t.stoppedToast);
    } catch (err) {
      notify(err.message);
    }
  };

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) || null,
    [nodes, selectedNodeId]
  );

  const updateSelectedNodeField = (key, value) => {
    if (!selectedNodeId || activeRunId) return;
    setNodes((nds) =>
      nds.map((n) =>
        n.id === selectedNodeId ? { ...n, data: { ...n.data, [key]: value } } : n
      )
    );
  };

  const deleteSelectedNode = () => {
    if (!selectedNodeId || activeRunId) return;
    setNodes((nds) => nds.filter((n) => n.id !== selectedNodeId));
    setEdges((eds) => eds.filter((e) => e.source !== selectedNodeId && e.target !== selectedNodeId));
    setSelectedNodeId(null);
  };

  const liveNodeState = activeRun && selectedNodeId ? activeRun.nodes?.[selectedNodeId] : null;
  const isRunActive = activeRun && ["QUEUED", "RUNNING", "CANCELLING"].includes(activeRun.status);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <div className="brand-mark">⚡</div>
            <span>{t.brand}</span>
          </div>
          <select
            value={selectedFlowId}
            onChange={(e) => {
              setActiveRunId(null);
              setSelectedFlowId(e.target.value);
              history.replaceState(null, "", "/");
            }}
          >
            {flows.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <button onClick={handleNewFlow}>+ {t.newFlow}</button>
          {!activeRunId && <button onClick={handleSaveFlow}>{t.save}</button>}
          <button onClick={handleExport}>{t.exportJson}</button>
          <button onClick={() => importInputRef.current?.click()}>{t.importJson}</button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json"
            style={{ display: "none" }}
            onChange={handleImportFile}
          />
        </div>

        <div className="topbar-right">
          {(health?.adapters || []).slice(0, 4).map((a) => (
            <span className="chip" key={a.id} title={a.detail || ""}>
              <span className={`dot ${a.available ? "ok" : "idle"}`} />
              {a.name}
            </span>
          ))}
          <button onClick={() => setLang((l) => (l === "en" ? "vi" : "en"))}>
            {lang.toUpperCase()}
          </button>
          <button className="primary" onClick={() => setRunModalOpen(true)}>
            ▶ {t.run}
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className="rail">
          <div className="rail-tabs">
            <div
              className={`rail-tab ${railTab === "palette" ? "active" : ""}`}
              onClick={() => setRailTab("palette")}
            >
              {t.tabPalette}
            </div>
            <div
              className={`rail-tab ${railTab === "runs" ? "active" : ""}`}
              onClick={() => setRailTab("runs")}
            >
              {t.tabRuns} ({runs.length})
            </div>
          </div>

          <div className="rail-body">
            {railTab === "palette" ? (
              <>
                <div className="rail-hint">{t.dragHint}</div>
                {(health?.adapters || []).map((adp) => (
                  <div
                    key={adp.id}
                    className="palette-card"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/laf-adapter", adp.id);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                  >
                    <div className="palette-left">
                      <span>{adp.icon || "🔌"}</span>
                      <span className="palette-name">{adp.name}</span>
                    </div>
                    <button onClick={() => addAdapterNode(adp)} style={{ padding: "3px 8px" }}>
                      +
                    </button>
                  </div>
                ))}
              </>
            ) : runs.length === 0 ? (
              <div className="rail-hint">{t.noRuns}</div>
            ) : (
              runs.map((r) => {
                const dotCls =
                  r.status === "RUNNING" || r.status === "QUEUED"
                    ? "run"
                    : r.status === "SUCCEEDED"
                    ? "ok"
                    : r.status === "FAILED" || r.status === "UNKNOWN"
                    ? "err"
                    : "idle";
                return (
                  <div
                    key={r.runId}
                    className={`run-card ${r.runId === activeRunId ? "active" : ""}`}
                    onClick={() => {
                      setActiveRunId(r.runId);
                      history.replaceState(null, "", `/?run=${encodeURIComponent(r.runId)}`);
                    }}
                  >
                    <div className="run-row1">
                      <span>{r.projectName}</span>
                      <span className={`dot ${dotCls}`} />
                    </div>
                    <div className="run-row2">
                      <span>{r.flowId}</span>
                      <span>{r.durationSeconds != null ? fmtTime(r.durationSeconds, lang) : r.status}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <div
          className="canvas-wrap"
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
          }}
          onDrop={(e) => {
            e.preventDefault();
            const adpId = e.dataTransfer.getData("application/laf-adapter");
            const adp = adaptersById.get(adpId);
            if (!adp) return;
            const rect = e.currentTarget.getBoundingClientRect();
            addAdapterNode(adp, { x: e.clientX - rect.left - 110, y: e.clientY - rect.top - 30 });
          }}
        >
          {activeRun && (
            <div className="live-banner">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className={`dot ${isRunActive ? "run" : activeRun.status === "SUCCEEDED" ? "ok" : "err"}`} />
                <strong>{activeRun.projectName}</strong>
                <span style={{ color: "var(--muted)", fontSize: 12 }}>
                  {activeRun.status} · {activeRun.flowName}
                </span>
                {activeRun.origin && (
                  <span className="tag tag-model" title={activeRun.origin.threadId || activeRun.origin.host}>
                    {t.originLabel}: {activeRun.origin.host}
                    {activeRun.origin.threadId ? ` · 🧵 ${String(activeRun.origin.threadId).slice(0, 8)}` : ""}
                    {activeRun.callback?.state && activeRun.callback.state !== "pending"
                      ? ` → ${activeRun.callback.state}`
                      : ""}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {isRunActive && (
                  <button className="danger" onClick={handleStopRun}>
                    🛑 {t.stop}
                  </button>
                )}
                <button
                  onClick={() => {
                    setActiveRunId(null);
                    history.replaceState(null, "", "/");
                  }}
                >
                  ✎ {t.backToEdit}
                </button>
              </div>
            </div>
          )}

          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={activeRunId ? undefined : onNodesChange}
            onEdgesChange={activeRunId ? undefined : onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, n) => setSelectedNodeId(n.id)}
            onPaneClick={() => setSelectedNodeId(null)}
            fitView
          >
            <Background color="#242e42" gap={22} />
            <Controls />
          </ReactFlow>
        </div>

        {selectedNode && (
          <aside className="inspector">
            <h3>
              <span>
                {selectedNode.data.icon} {selectedNode.data.label}
              </span>
              <button onClick={() => setSelectedNodeId(null)} style={{ padding: "2px 7px" }}>
                ×
              </button>
            </h3>

            {!activeRunId ? (
              <>
                <div className="field">
                  <label>{t.label}</label>
                  <input
                    value={selectedNode.data.label || ""}
                    onChange={(e) => updateSelectedNodeField("label", e.target.value)}
                  />
                </div>
                {selectedNode.data.adapter === "preset-cmd" ? (
                  <div className="field">
                    <label>{t.preset}</label>
                    <select
                      value={selectedNode.data.preset || "test"}
                      onChange={(e) => updateSelectedNodeField("preset", e.target.value)}
                    >
                      {(health?.presets || ["test", "lint", "build"]).map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <>
                    <div className="field">
                      <label>{t.access}</label>
                      <select
                        value={selectedNode.data.access || "read-only"}
                        onChange={(e) => updateSelectedNodeField("access", e.target.value)}
                      >
                        <option value="read-only">{t.readOnly}</option>
                        <option value="write">{t.write}</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>{t.model}</label>
                      <input
                        placeholder="e.g. carbon high, default"
                        value={selectedNode.data.model || ""}
                        onChange={(e) => updateSelectedNodeField("model", e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>{t.reuseSession}</label>
                      <select
                        value={selectedNode.data.reuseSessionFrom || ""}
                        onChange={(e) => updateSelectedNodeField("reuseSessionFrom", e.target.value)}
                      >
                        <option value="">{t.newChat}</option>
                        {nodes
                          .filter(
                            (other) =>
                              other.id !== selectedNode.id &&
                              other.data.adapter === selectedNode.data.adapter
                          )
                          .map((other) => (
                            <option key={other.id} value={other.id}>
                              🔗 {other.data.label || other.id} ({other.id})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div className="field">
                      <label>{t.sessionId}</label>
                      <input
                        placeholder={t.sessionPlaceholder}
                        value={selectedNode.data.sessionId || ""}
                        onChange={(e) => updateSelectedNodeField("sessionId", e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>{t.prompt}</label>
                      <textarea
                        value={selectedNode.data.promptTemplate || ""}
                        onChange={(e) => updateSelectedNodeField("promptTemplate", e.target.value)}
                      />
                    </div>
                  </>
                )}
                <button className="danger" onClick={deleteSelectedNode}>
                  {t.deleteNode}
                </button>
              </>
            ) : (
              <>
                <div className="chip">
                  <span className={`dot ${liveNodeState?.status === "RUNNING" ? "run" : liveNodeState?.status === "SUCCEEDED" ? "ok" : "err"}`} />
                  {liveNodeState?.status || "PENDING"}
                </div>
                {liveNodeState?.sessionId && (
                  <div className="field">
                    <label>
                      🧵 Conversation ID {liveNodeState.sessionSource ? `(${liveNodeState.sessionSource})` : ""}
                    </label>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <input readOnly value={liveNodeState.sessionId} style={{ fontFamily: "monospace", fontSize: 11 }} />
                      <button
                        onClick={() => {
                          navigator.clipboard?.writeText(liveNodeState.sessionId);
                          notify(t.copiedToast);
                        }}
                      >
                        {t.copyId}
                      </button>
                    </div>
                  </div>
                )}
                {(() => {
                  const ins = edges.filter((e) => e.target === selectedNode.id).map((e) => e.source);
                  const outs = edges.filter((e) => e.source === selectedNode.id).map((e) => e.target);
                  if (ins.length === 0 && outs.length === 0) return null;
                  return (
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>
                      {t.wiredTo}: {ins.length ? ins.join(", ") : "input"} → <strong>{selectedNode.id}</strong> →{" "}
                      {outs.length ? outs.join(", ") : activeRun?.origin?.threadId ? `callback(${activeRun.origin.host})` : "report"}
                    </div>
                  );
                })()}
                {liveNodeState?.error && (
                  <div style={{ color: "var(--red)", fontSize: 12 }}>{liveNodeState.error}</div>
                )}
                <details className="box" open>
                  <summary>{t.output}</summary>
                  <pre>{liveNodeState?.outputPreview || "(waiting...)"}</pre>
                </details>
                {liveNodeState?.git && (
                  <details className="box">
                    <summary>
                      {t.gitChanges} ({liveNodeState.git.newlyTouchedFiles?.length || 0})
                    </summary>
                    <pre>
                      {(liveNodeState.git.newlyTouchedFiles || []).join("\n") +
                        "\n\n" +
                        (liveNodeState.git.diffStat || "")}
                    </pre>
                  </details>
                )}
              </>
            )}
          </aside>
        )}
      </div>

      {runModalOpen && (
        <div className="modal-bg" onClick={(e) => e.target === e.currentTarget && setRunModalOpen(false)}>
          <div className="modal">
            <h3>{t.runModalTitle}</h3>
            <div className="field">
              <label>{t.projectPath}</label>
              <input
                placeholder="C:\path\to\project or /path/to/project"
                value={projectPath}
                onChange={(e) => setProjectPath(e.target.value)}
              />
            </div>
            <div className="field">
              <label>{t.taskInput}</label>
              <textarea
                placeholder="Describe the task..."
                value={taskInput}
                onChange={(e) => setTaskInput(e.target.value)}
              />
            </div>
            <div className="modal-actions">
              <button onClick={() => setRunModalOpen(false)}>{t.cancel}</button>
              <button className="primary" onClick={handleStartRun} disabled={!projectPath.trim() || !taskInput.trim()}>
                ▶ {t.startNow}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
