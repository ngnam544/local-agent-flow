import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addEdge,
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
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

function makeEdgeObj(e, status = null) {
  const isOk = status === "SUCCEEDED";
  const color = isOk ? "#38d39f" : "#58a6ff";
  return {
    id: e.id || `${e.source}-${e.target}`,
    source: e.source,
    target: e.target,
    animated: status === "RUNNING",
    markerEnd: { type: MarkerType.ArrowClosed, color },
    style: { stroke: color, strokeWidth: 2 },
  };
}

function FlowStudioInner() {
  const [lang, setLang] = useState("en");
  const t = DICT[lang];

  const [railTab, setRailTab] = useState("palette");
  const [health, setHealth] = useState(null);
  const [flows, setFlows] = useState([]);
  const [selectedFlowId, setSelectedFlowId] = useState("");
  const [draftFlowName, setDraftFlowName] = useState("");
  const [draftCleanupPolicy, setDraftCleanupPolicy] = useState("on_success");
  const [isDirty, setIsDirty] = useState(false);

  const [runs, setRuns] = useState([]);
  const [activeRunId, setActiveRunId] = useState(
    () => new URLSearchParams(location.search).get("run") || null
  );
  const [activeRun, setActiveRun] = useState(null);
  const [runFlowSnapshot, setRunFlowSnapshot] = useState(null);
  const [tickNow, setTickNow] = useState(() => Date.now());

  const [nodes, setNodes, onNodesChangeBase] = useNodesState([]);
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState([]);
  const [selectedNodeId, setSelectedNodeId] = useState(null);

  const [runModalOpen, setRunModalOpen] = useState(false);
  const [projectPath, setProjectPath] = useState("");
  const [taskInput, setTaskInput] = useState("");
  const [toast, setToast] = useState("");

  const importInputRef = useRef(null);
  const streamAbortRef = useRef(null);
  const rfInstanceRef = useRef(null);
  // Tracks which flow was hydrated into the editable canvas so background timers/polls NEVER wipe unsaved work
  const hydratedEditKeyRef = useRef("");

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

  const isRunActive = Boolean(
    activeRunId && activeRun && ["QUEUED", "RUNNING", "CANCELLING"].includes(activeRun.status)
  );

  // Tick timer runs ONLY while viewing a live active run (zero ticks during flow editing!)
  useEffect(() => {
    if (!isRunActive) return;
    const iv = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [isRunActive]);

  const currentFlow = useMemo(
    () => flows.find((f) => f.id === selectedFlowId) || null,
    [flows, selectedFlowId]
  );

  const scheduleFitView = useCallback(() => {
    setTimeout(() => {
      rfInstanceRef.current?.fitView({ padding: 0.22, duration: 180 });
    }, 40);
  }, []);

  // 1) EDIT MODE HYDRATION: Runs ONLY when entering edit mode or switching selectedFlowId
  useEffect(() => {
    if (activeRunId || !currentFlow) return;
    const editKey = `edit:${currentFlow.id}`;
    if (hydratedEditKeyRef.current === editKey) return;
    hydratedEditKeyRef.current = editKey;

    setDraftFlowName(currentFlow.name || currentFlow.id);
    setDraftCleanupPolicy(currentFlow.defaults?.cleanupSessions || "on_success");
    setIsDirty(false);

    const rfNodes = (currentFlow.nodes || []).map((n) => {
      const adp = adaptersById.get(n.adapter);
      return {
        id: n.id,
        type: "agent",
        position: n.position || { x: 80, y: 120 },
        data: {
          ...n,
          icon: adp?.icon || "⚡",
          adapterName: adp?.name || n.adapter,
          adapterAvailable: adp ? Boolean(adp.available) : true,
          adapterDetail: adp?.detail || "",
          tReadOnly: t.readOnly,
          tWrite: t.write,
          tNotInstalled: t.notInstalled,
          lang,
          liveStatus: null,
          liveActivity: null,
          liveSessionId: null,
          liveSessionSource: null,
          effectiveModel: null,
          liveSeconds: null,
        },
      };
    });
    const rfEdges = (currentFlow.edges || []).map((e) => makeEdgeObj(e, null));
    setNodes(rfNodes);
    setEdges(rfEdges);
    scheduleFitView();
  }, [activeRunId, currentFlow, adaptersById, lang, t, setNodes, setEdges, scheduleFitView]);

  // 2) IN-PLACE DISPLAY REFRESH IN EDIT MODE: Updates language/adapter metadata WITHOUT resetting unsaved nodes/edges
  useEffect(() => {
    if (activeRunId) return;
    setNodes((prev) =>
      prev.map((n) => {
        const adp = adaptersById.get(n.data.adapter);
        return {
          ...n,
          data: {
            ...n.data,
            icon: adp?.icon || n.data.icon || "⚡",
            adapterName: adp?.name || n.data.adapter,
            adapterAvailable: adp ? Boolean(adp.available) : true,
            adapterDetail: adp?.detail || "",
            tReadOnly: t.readOnly,
            tWrite: t.write,
            tNotInstalled: t.notInstalled,
            lang,
          },
        };
      })
    );
  }, [activeRunId, adaptersById, lang, t, setNodes]);

  // 3) LIVE RUN MODE SYNC: Updates read-only run snapshot & live progress
  useEffect(() => {
    if (!activeRunId || !runFlowSnapshot) return;
    hydratedEditKeyRef.current = `run:${activeRunId}`;

    const rfNodes = (runFlowSnapshot.nodes || []).map((n) => {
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
          adapterName: adp?.name || n.adapter,
          adapterAvailable: adp ? Boolean(adp.available) : true,
          adapterDetail: adp?.detail || "",
          tReadOnly: t.readOnly,
          tWrite: t.write,
          tNotInstalled: t.notInstalled,
          lang,
          liveStatus: liveNode?.status || null,
          liveActivity: liveNode?.currentActivity || null,
          liveSessionId: liveNode?.sessionId || null,
          liveSessionSource: liveNode?.sessionSource || null,
          liveSessionCleaned: Boolean(liveNode?.sessionCleaned),
          effectiveModel: liveNode?.effectiveModel || null,
          liveSeconds,
        },
      };
    });
    const rfEdges = (runFlowSnapshot.edges || []).map((e) =>
      makeEdgeObj(e, activeRun?.nodes?.[e.source]?.status || null)
    );
    setNodes(rfNodes);
    setEdges(rfEdges);
  }, [activeRunId, runFlowSnapshot, activeRun, adaptersById, tickNow, lang, t, setNodes, setEdges]);

  // Auto fitView when right inspector panel opens/closes or activeRunId changes
  const hasInspector = Boolean(selectedNodeId);
  useEffect(() => {
    scheduleFitView();
  }, [hasInspector, activeRunId, scheduleFitView]);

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

  const onNodesChange = useCallback(
    (changes) => {
      if (activeRunId) return;
      onNodesChangeBase(changes);
      if (changes.some((c) => c.type === "position" || c.type === "remove")) {
        setIsDirty(true);
      }
    },
    [activeRunId, onNodesChangeBase]
  );

  const onEdgesChange = useCallback(
    (changes) => {
      if (activeRunId) return;
      onEdgesChangeBase(changes);
      if (changes.some((c) => c.type !== "select")) {
        setIsDirty(true);
      }
    },
    [activeRunId, onEdgesChangeBase]
  );

  const onConnect = useCallback(
    (params) => {
      if (activeRunId) return;
      setEdges((eds) => addEdge(makeEdgeObj(params, null), eds));
      setIsDirty(true);
    },
    [activeRunId, setEdges]
  );

  const addAdapterNode = useCallback(
    (adapter, pos = null) => {
      if (activeRunId) {
        setActiveRunId(null);
        history.replaceState(null, "", "/");
      }
      const prefix = adapter.id.replace(/[^a-z0-9]/gi, "_");
      let seq = nodes.length + 1;
      let id = `${prefix}_${seq}`;
      const existingIds = new Set(nodes.map((n) => n.id));
      while (existingIds.has(id)) {
        seq += 1;
        id = `${prefix}_${seq}`;
      }
      const isPreset = adapter.id === "preset-cmd";
      const newNode = {
        id,
        type: "agent",
        position: pos || { x: 100 + (nodes.length % 4) * 260, y: 130 + Math.floor(nodes.length / 4) * 140 },
        data: {
          id,
          adapter: adapter.id,
          adapterName: adapter.name,
          adapterAvailable: Boolean(adapter.available),
          adapterDetail: adapter.detail || "",
          label: adapter.name,
          role: isPreset ? "qa" : "build",
          access: isPreset ? "write" : "read-only",
          model: "",
          preset: isPreset ? "test" : undefined,
          promptTemplate: "{{input}}",
          icon: adapter.icon || "⚡",
          tReadOnly: t.readOnly,
          tWrite: t.write,
          tNotInstalled: t.notInstalled,
          lang,
        },
      };
      setNodes((nds) => [...nds, newNode]);
      setSelectedNodeId(id);
      setIsDirty(true);
    },
    [activeRunId, nodes, setNodes, t, lang]
  );

  const buildFlowPayloadFromCanvas = useCallback(() => {
    const base = currentFlow || {
      schemaVersion: 1,
      id: `flow_${Date.now().toString(36)}`,
      name: "Custom Flow",
      description: "",
      defaults: { timeoutSeconds: 0, globalPromptBudgetChars: 24000 },
    };
    const finalName = (draftFlowName || "").trim() || base.name || base.id;
    return {
      schemaVersion: 1,
      id: base.id,
      name: finalName,
      description: base.description || "",
      defaults: {
        ...(base.defaults || { timeoutSeconds: 0, globalPromptBudgetChars: 24000 }),
        cleanupSessions: draftCleanupPolicy || "on_success",
      },
      nodes: nodes.map((n) => ({
        id: n.id,
        adapter: n.data.adapter,
        label: n.data.label,
        role: n.data.role || "",
        access: n.data.access === "write" ? "write" : "read-only",
        model: n.data.model || "",
        sessionId: n.data.sessionId || undefined,
        reuseSessionFrom: n.data.reuseSessionFrom || undefined,
        preset: n.data.adapter === "preset-cmd" ? n.data.preset || "test" : undefined,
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
  }, [currentFlow, draftFlowName, draftCleanupPolicy, nodes, edges]);

  const handleSaveFlow = async () => {
    try {
      const payload = buildFlowPayloadFromCanvas();
      const res = await apiFetch("/api/flows", { method: "POST", body: JSON.stringify(payload) });
      hydratedEditKeyRef.current = `edit:${res.flow.id}`;
      await loadBootstrap();
      setSelectedFlowId(res.flow.id);
      setIsDirty(false);
      notify(t.savedToast);
    } catch (err) {
      notify(err.message);
    }
  };

  const handleNewFlow = () => {
    setActiveRunId(null);
    history.replaceState(null, "", "/");
    const id = `flow_${Date.now().toString(36).slice(-5)}`;
    const name = `Custom Flow (${id})`;
    const blank = {
      schemaVersion: 1,
      id,
      name,
      description: "",
      _scope: "draft",
      defaults: { timeoutSeconds: 0, globalPromptBudgetChars: 24000 },
      nodes: [],
      edges: [],
    };
    hydratedEditKeyRef.current = `edit:${id}`;
    setFlows((prev) => [blank, ...prev]);
    setSelectedFlowId(id);
    setDraftFlowName(name);
    setDraftCleanupPolicy("on_success");
    setNodes([]);
    setEdges([]);
    setSelectedNodeId(null);
    setIsDirty(true);
  };

  const handleDeleteFlow = async () => {
    if (!currentFlow || currentFlow._scope === "builtin") return;
    try {
      if (currentFlow._scope === "user") {
        await apiFetch(`/api/flows/${encodeURIComponent(currentFlow.id)}`, { method: "DELETE" });
      }
      hydratedEditKeyRef.current = "";
      const remaining = flows.filter((f) => f.id !== currentFlow.id);
      setFlows(remaining);
      setSelectedFlowId(remaining[0]?.id || "");
      setSelectedNodeId(null);
      await loadBootstrap();
      notify(t.deletedFlowToast);
    } catch (err) {
      notify(err.message);
    }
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
      hydratedEditKeyRef.current = "";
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

  const handleCleanRunChats = async () => {
    if (!activeRunId) return;
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(activeRunId)}/clean`, { method: "POST" });
      const refreshed = await apiFetch(`/api/runs/${encodeURIComponent(activeRunId)}`);
      setActiveRun(refreshed.run);
      notify(`${t.cleanedToast} (${res.cleanedCount || 0})`);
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
    setIsDirty(true);
    setNodes((nds) =>
      nds.map((n) => {
        if (n.id !== selectedNodeId) {
          // If switching adapter on selectedNodeId, clear downstream reuseSessionFrom pointing to it
          if (key === "adapter" && n.data.reuseSessionFrom === selectedNodeId) {
            return { ...n, data: { ...n.data, reuseSessionFrom: "" } };
          }
          return n;
        }
        if (key === "adapter") {
          const adp = adaptersById.get(value);
          const isPreset = value === "preset-cmd";
          return {
            ...n,
            data: {
              ...n.data,
              adapter: value,
              adapterName: adp?.name || value,
              adapterAvailable: adp ? Boolean(adp.available) : true,
              adapterDetail: adp?.detail || "",
              icon: adp?.icon || "⚡",
              preset: isPreset ? n.data.preset || "test" : undefined,
              access: isPreset ? "write" : n.data.access,
              reuseSessionFrom: "",
            },
          };
        }
        return { ...n, data: { ...n.data, [key]: value } };
      })
    );
  };

  const deleteSelectedNode = () => {
    if (!selectedNodeId || activeRunId) return;
    setIsDirty(true);
    setNodes((nds) =>
      nds
        .filter((n) => n.id !== selectedNodeId)
        .map((n) =>
          n.data.reuseSessionFrom === selectedNodeId
            ? { ...n, data: { ...n.data, reuseSessionFrom: "" } }
            : n
        )
    );
    setEdges((eds) => eds.filter((e) => e.source !== selectedNodeId && e.target !== selectedNodeId));
    setSelectedNodeId(null);
  };

  // Compute upstream ancestors for selected node so we can offer exact legal template variables!
  const selectedUpstreamVars = useMemo(() => {
    if (!selectedNode) return [];
    const directParents = edges.filter((e) => e.target === selectedNode.id).map((e) => e.source);
    const ancestors = [];
    const seen = new Set();
    const queue = [...directParents];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      ancestors.push(cur);
      for (const e of edges) {
        if (e.target === cur && !seen.has(e.source)) queue.push(e.source);
      }
    }
    const vars = ["{{input}}", "{{project_path}}"];
    if (directParents.length === 1) {
      vars.push("{{prev.output}}");
    }
    for (const anc of ancestors) {
      vars.push(`{{nodes.${anc}.output}}`);
    }
    if (ancestors.length > 0) {
      vars.push("{{git.diff_stat}}");
    }
    return vars;
  }, [selectedNode, edges]);

  // Detect any nodes in the current canvas using an unavailable CLI adapter
  const unavailableNodesInFlow = useMemo(() => {
    return nodes.filter((n) => {
      const adp = adaptersById.get(n.data.adapter);
      return adp && !adp.available;
    });
  }, [nodes, adaptersById]);

  const readyAdapterCount = useMemo(
    () => (health?.adapters || []).filter((a) => a.available).length,
    [health]
  );
  const totalAdapterCount = (health?.adapters || []).length;

  const liveNodeState = activeRun && selectedNodeId ? activeRun.nodes?.[selectedNodeId] : null;
  const canDeleteFlow = !activeRunId && currentFlow && currentFlow._scope !== "builtin";
  const hasUncleanedNewSessions = Boolean(
    activeRun &&
      !isRunActive &&
      Object.values(activeRun.nodes || {}).some(
        (ns) => ns.sessionSource === "new" && ns.sessionId && !ns.sessionCleaned
      )
  );

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <div className="brand-mark">⚡</div>
            <span>{t.brand}</span>
          </div>
          <select
            className="flow-select"
            value={selectedFlowId}
            onChange={(e) => {
              setActiveRunId(null);
              hydratedEditKeyRef.current = "";
              setSelectedFlowId(e.target.value);
              setSelectedNodeId(null);
              history.replaceState(null, "", "/");
            }}
          >
            {flows.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          {!activeRunId && (
            <>
              <input
                className="flow-name-input"
                placeholder={t.flowNamePlaceholder}
                value={draftFlowName}
                onChange={(e) => {
                  setDraftFlowName(e.target.value);
                  setIsDirty(true);
                }}
                title="Flow Name"
              />
              <select
                value={draftCleanupPolicy}
                onChange={(e) => {
                  setDraftCleanupPolicy(e.target.value);
                  setIsDirty(true);
                }}
                title="Auto-delete temporary one-shot CLI chats after run"
              >
                <option value="on_success">{t.cleanOnSuccess}</option>
                <option value="always">{t.cleanAlways}</option>
                <option value="keep">{t.cleanKeep}</option>
              </select>
            </>
          )}
          <button onClick={handleNewFlow}>+ {t.newFlow}</button>
          {!activeRunId && (
            <button onClick={handleSaveFlow}>
              {t.save}
              {isDirty ? " ●" : ""}
            </button>
          )}
          {canDeleteFlow && (
            <button className="danger" onClick={handleDeleteFlow} title={t.deleteFlow}>
              🗑 {t.deleteFlow}
            </button>
          )}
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
          {totalAdapterCount > 0 && (
            <span
              className="chip"
              onClick={() => setRailTab("palette")}
              style={{ cursor: "pointer" }}
              title={(health?.adapters || [])
                .map((a) => `${a.available ? "✓" : "✗"} ${a.name}: ${a.detail || ""}`)
                .join("\n")}
            >
              <span className={`dot ${readyAdapterCount > 0 ? "ok" : "warn"}`} />
              {readyAdapterCount}/{totalAdapterCount} {t.agentsReady}
            </span>
          )}
          <button onClick={() => setLang((l) => (l === "en" ? "vi" : "en"))}>
            {lang.toUpperCase()}
          </button>
          <button className="primary" onClick={() => setRunModalOpen(true)} disabled={nodes.length === 0}>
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
                    className={`palette-card ${adp.available ? "" : "is-unavailable"}`}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/laf-adapter", adp.id);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                  >
                    <div className="palette-row">
                      <div className="palette-left">
                        <span className={`dot ${adp.available ? "ok" : "warn"}`} />
                        <span>{adp.icon || "🔌"}</span>
                        <span className="palette-name">{adp.name}</span>
                      </div>
                      <button onClick={() => addAdapterNode(adp)} style={{ padding: "3px 8px" }}>
                        +
                      </button>
                    </div>
                    {!adp.available && adp.detail && (
                      <div className="palette-sub">⚠️ {adp.detail}</div>
                    )}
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
            const pos = rfInstanceRef.current
              ? rfInstanceRef.current.screenToFlowPosition({ x: e.clientX, y: e.clientY })
              : { x: 140, y: 140 };
            addAdapterNode(adp, pos);
          }}
        >
          {activeRun && (
            <div className="live-banner">
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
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
                {activeRun.cleanup?.state === "done" && (
                  <span className="tag tag-ro">
                    🧹 {activeRun.cleanup.cleanedCount || 0} {t.cleanedBadge}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {hasUncleanedNewSessions && (
                  <button onClick={handleCleanRunChats}>{t.cleanNowBtn}</button>
                )}
                {isRunActive && (
                  <button className="danger" onClick={handleStopRun}>
                    🛑 {t.stop}
                  </button>
                )}
                <button
                  onClick={() => {
                    hydratedEditKeyRef.current = "";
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
            onInit={(inst) => {
              rfInstanceRef.current = inst;
              scheduleFitView();
            }}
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
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {selectedNode.data.icon} {selectedNode.data.label}
              </span>
              <button onClick={() => setSelectedNodeId(null)} style={{ padding: "2px 7px" }}>
                ×
              </button>
            </h3>

            <div className="field">
              <label>{t.nodeId}</label>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  readOnly
                  value={`#${selectedNode.id}  →  {{nodes.${selectedNode.id}.output}}`}
                  style={{ fontFamily: "var(--mono)", fontSize: 11, flex: 1 }}
                />
                <button
                  onClick={() => {
                    navigator.clipboard?.writeText(`{{nodes.${selectedNode.id}.output}}`);
                    notify(t.copiedToast);
                  }}
                >
                  Copy
                </button>
              </div>
            </div>

            {!activeRunId ? (
              <>
                <div className="field">
                  <label>{t.adapter}</label>
                  <select
                    value={selectedNode.data.adapter || ""}
                    onChange={(e) => updateSelectedNodeField("adapter", e.target.value)}
                  >
                    {(health?.adapters || []).map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.available ? "✅" : "⚠️"} {a.name} ({a.id})
                      </option>
                    ))}
                  </select>
                </div>

                {selectedNode.data.adapterAvailable === false && (
                  <div className="warn-box">
                    ⚠️ {selectedNode.data.adapterDetail || t.notInstalled}
                  </div>
                )}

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
                              🔗 {other.data.label || other.id} (#{other.id})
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
                      <div className="var-pills" title={t.insertVars}>
                        {selectedUpstreamVars.map((v) => (
                          <span
                            key={v}
                            className="var-pill"
                            onClick={() =>
                              updateSelectedNodeField(
                                "promptTemplate",
                                `${selectedNode.data.promptTemplate || ""}${
                                  selectedNode.data.promptTemplate ? "\n" : ""
                                }${v}`
                              )
                            }
                          >
                            + {v}
                          </span>
                        ))}
                      </div>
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
                      {liveNodeState.sessionCleaned ? "🧹" : "🧵"} Conversation ID{" "}
                      {liveNodeState.sessionSource ? `(${liveNodeState.sessionSource})` : ""}
                      {liveNodeState.sessionCleaned ? ` · ${t.cleanedBadge}` : ""}
                    </label>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <input
                        readOnly
                        value={liveNodeState.sessionId}
                        style={{ fontFamily: "var(--mono)", fontSize: 11, flex: 1 }}
                      />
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
            {unavailableNodesInFlow.length > 0 && (
              <div className="warn-box">
                <strong>⚠️ {t.missingCliWarn}</strong>
                <div style={{ marginTop: 4 }}>
                  {unavailableNodesInFlow
                    .map((n) => `#${n.id} (${n.data.adapterName || n.data.adapter}: ${n.data.adapterDetail || t.notInstalled})`)
                    .join(" · ")}
                </div>
              </div>
            )}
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
              <button
                className="primary"
                onClick={handleStartRun}
                disabled={!projectPath.trim() || !taskInput.trim()}
              >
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

export default function App() {
  return (
    <ReactFlowProvider>
      <FlowStudioInner />
    </ReactFlowProvider>
  );
}
