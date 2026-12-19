import React from "react";
import { Handle, Position } from "@xyflow/react";
import { fmtTime } from "./i18n.js";

export default function AgentNode({ data, selected }) {
  const st = data.liveStatus || "IDLE";
  const isRun = st === "RUNNING";
  const isOk = st === "SUCCEEDED";
  const isErr = st === "FAILED" || st === "UNKNOWN";
  const isSkip = st === "SKIPPED" || st === "CANCELLED";
  const isMissingCli = data.adapterAvailable === false;

  const cls = [
    "agent-node",
    selected ? "selected" : "",
    isRun ? "is-running" : "",
    isOk ? "is-done" : "",
    isErr ? "is-error" : "",
    !isRun && !isOk && !isErr && isMissingCli ? "is-warn" : "",
    isSkip ? "is-muted" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const dotCls = isRun ? "run" : isOk ? "ok" : isErr ? "err" : isMissingCli ? "warn" : "idle";

  return (
    <div className={cls}>
      <Handle type="target" position={Position.Left} className="flow-handle" />
      <div className="node-top">
        <span className="node-icon">{data.icon || "⚡"}</span>
        <span className="node-title">{data.label || data.id}</span>
        <span className={`dot ${dotCls}`} />
      </div>
      <div className="node-id-sub">
        #{data.id} · {data.adapterName || data.adapter}
      </div>
      <div className="node-tags">
        <span className={`tag ${data.access === "write" ? "tag-write" : "tag-ro"}`}>
          {data.access === "write" ? data.tWrite : data.tReadOnly}
        </span>
        {isMissingCli && (
          <span className="tag tag-warn" title={data.adapterDetail || ""}>
            ⚠️ {data.tNotInstalled}
          </span>
        )}
        {(data.effectiveModel || data.model || data.preset) && (
          <span className="tag tag-model">
            {data.effectiveModel || data.model || data.preset}
          </span>
        )}
        {data.liveSessionId ? (
          <span
            className="tag tag-model"
            title={`Conversation: ${data.liveSessionId}${data.liveSessionCleaned ? " (auto-cleaned)" : ""}`}
          >
            {data.liveSessionCleaned ? "🧹" : "🧵"} {String(data.liveSessionId).slice(0, 8)}
          </span>
        ) : data.sessionId ? (
          <span className="tag tag-model" title={`Pinned conversation: ${data.sessionId}`}>
            📌 {String(data.sessionId).slice(0, 8)}
          </span>
        ) : data.reuseSessionFrom ? (
          <span className="tag tag-model" title={`Reuses conversation from node: ${data.reuseSessionFrom}`}>
            🔗 {data.reuseSessionFrom}
          </span>
        ) : null}
      </div>
      {data.liveActivity && (
        <div className="node-live">
          <span className="node-live-text">{data.liveActivity}</span>
          {data.liveSeconds != null && (
            <span className="node-live-time">{fmtTime(data.liveSeconds, data.lang)}</span>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="flow-handle" />
    </div>
  );
}
