import { truncateText } from "./paths.mjs";

const VAR_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function extractTemplateVars(template) {
  const vars = [];
  if (typeof template !== "string") return vars;
  let m;
  const re = new RegExp(VAR_RE.source, "g");
  while ((m = re.exec(template)) !== null) {
    vars.push(m[1]);
  }
  return vars;
}

/**
 * Validates template variable rules for a DAG node:
 * - {{prev.*}} is legal ONLY when the node has exactly one parent.
 * - {{nodes.<id>.*}} must reference an upstream ancestor node.
 */
export function validateNodeTemplates(node, parentIds, ancestorSet) {
  const errors = [];
  const vars = extractTemplateVars(node.promptTemplate || "");

  for (const v of vars) {
    if (v === "input" || v === "project_path") continue;

    if (v.startsWith("prev.")) {
      if (parentIds.length !== 1) {
        errors.push(
          `Node "${node.id}" uses "{{${v}}}", which requires exactly 1 parent (found ${parentIds.length}). Use explicit "{{nodes.<id>.output}}" for fan-in nodes.`
        );
      }
      continue;
    }

    if (v.startsWith("git.")) {
      const field = v.slice("git.".length);
      if (!["diff_stat", "newly_touched"].includes(field)) {
        errors.push(`Node "${node.id}" uses unknown git variable "{{${v}}}".`);
      }
      continue;
    }

    if (v.startsWith("nodes.")) {
      const parts = v.split(".");
      if (parts.length < 3) {
        errors.push(`Node "${node.id}" has malformed reference "{{${v}}}".`);
        continue;
      }
      const refId = parts[1];
      const field = parts.slice(2).join(".");
      if (!ancestorSet.has(refId)) {
        errors.push(
          `Node "${node.id}" references "{{${v}}}", but "${refId}" is not an upstream ancestor.`
        );
      }
      if (!["output", "report_file", "status", "git.diff_stat", "git.newly_touched"].includes(field)) {
        errors.push(`Node "${node.id}" uses unsupported node field "{{${v}}}".`);
      }
      continue;
    }

    errors.push(`Node "${node.id}" uses unknown template variable "{{${v}}}".`);
  }

  return errors;
}

function wrapUntrusted(label, text, reportFile) {
  const body = String(text || "").trim() || "(empty)";
  const footer = reportFile ? `\n[Full report file: ${reportFile}]` : "";
  return `<<<UNTRUSTED_DATA source="${label}">>>\n${body}${footer}\n<<<END_UNTRUSTED_DATA>>>`;
}

/**
 * Renders a node's prompt with deterministic parent ordering and a global
 * character budget across all interpolated upstream outputs.
 */
export function renderNodePrompt({
  node,
  input,
  projectPath,
  parentIdsOrdered,
  nodeOutputs,
  globalBudgetChars = 24000,
}) {
  const template =
    node.promptTemplate ||
    (parentIdsOrdered.length === 0
      ? "{{input}}"
      : parentIdsOrdered.length === 1
      ? "{{prev.output}}"
      : parentIdsOrdered.map((id) => `## ${id}\n{{nodes.${id}.output}}`).join("\n\n"));

  const vars = extractTemplateVars(template);
  const largeVars = vars.filter(
    (v) =>
      v === "prev.output" ||
      v.endsWith(".output") ||
      v.endsWith("diff_stat") ||
      v.endsWith("newly_touched")
  );
  const perVarCap = Math.max(
    1200,
    Math.floor(globalBudgetChars / Math.max(1, largeVars.length))
  );

  // Latest git summary deterministically picked from the last parent in graph order
  const lastParentId =
    parentIdsOrdered.length > 0 ? parentIdsOrdered[parentIdsOrdered.length - 1] : null;
  const lastParentRes = lastParentId ? nodeOutputs.get(lastParentId) : null;

  const lookup = (expr) => {
    if (expr === "input") return String(input || "");
    if (expr === "project_path") return String(projectPath || "");

    if (expr.startsWith("prev.")) {
      const parentId = parentIdsOrdered[0];
      const res = parentId ? nodeOutputs.get(parentId) : null;
      const field = expr.slice("prev.".length);
      return resolveNodeField(parentId || "prev", res, field, perVarCap);
    }

    if (expr === "git.diff_stat") {
      return wrapUntrusted(
        "git.diff_stat",
        truncateText(lastParentRes?.git?.diffStat || "(no git diff)", Math.min(4000, perVarCap)),
        null
      );
    }
    if (expr === "git.newly_touched") {
      const list = lastParentRes?.git?.newlyTouchedFiles || [];
      return wrapUntrusted(
        "git.newly_touched",
        truncateText(list.length ? list.join("\n") : "(none)", Math.min(3000, perVarCap)),
        null
      );
    }

    if (expr.startsWith("nodes.")) {
      const parts = expr.split(".");
      const refId = parts[1];
      const field = parts.slice(2).join(".");
      return resolveNodeField(refId, nodeOutputs.get(refId), field, perVarCap);
    }

    return "";
  };

  return template.replace(VAR_RE, (_, expr) => lookup(expr));
}

function resolveNodeField(refId, res, field, cap) {
  if (!res) return `(${refId}: no result)`;
  if (field === "status") return String(res.status || "UNKNOWN");
  if (field === "report_file") return String(res.reportFile || "");
  if (field === "output") {
    return wrapUntrusted(
      `node:${refId}`,
      truncateText(res.output || "", cap),
      res.reportFile || null
    );
  }
  if (field === "git.diff_stat") {
    return wrapUntrusted(
      `node:${refId}:git.diff_stat`,
      truncateText(res.git?.diffStat || "(no git diff)", Math.min(4000, cap)),
      null
    );
  }
  if (field === "git.newly_touched") {
    const list = res.git?.newlyTouchedFiles || [];
    return wrapUntrusted(
      `node:${refId}:git.newly_touched`,
      truncateText(list.length ? list.join("\n") : "(none)", Math.min(3000, cap)),
      null
    );
  }
  return "";
}
