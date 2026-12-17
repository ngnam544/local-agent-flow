import { assertSafeId } from "./paths.mjs";
import { validateNodeTemplates } from "./templates.mjs";

const ALLOWED_ACCESS = new Set(["read-only", "write"]);
const ALLOWED_JOIN = new Set(["all_success", "all_settled"]);

/**
 * Validates a Flow Schema v1 definition strictly as an acyclic DAG,
 * computes topological waves, ancestor maps, and verifies parallel write safety.
 */
export function validateFlow(flow, adaptersById = null) {
  const errors = [];
  if (!flow || typeof flow !== "object") {
    return { valid: false, errors: ["Flow must be a JSON object"] };
  }
  if (flow.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion: ${flow.schemaVersion} (expected 1)`);
  }
  try {
    assertSafeId(flow.id, "flow.id");
  } catch (err) {
    errors.push(err.message);
  }

  if (!Array.isArray(flow.nodes) || flow.nodes.length === 0) {
    errors.push("Flow must contain at least one node");
    return { valid: false, errors };
  }
  if (!Array.isArray(flow.edges)) {
    errors.push("Flow edges must be an array");
    return { valid: false, errors };
  }

  const nodeMap = new Map();
  const nodeOrder = new Map();

  flow.nodes.forEach((n, idx) => {
    if (!n || typeof n !== "object") {
      errors.push(`Node at index ${idx} is not an object`);
      return;
    }
    try {
      assertSafeId(n.id, `nodes[${idx}].id`);
    } catch (err) {
      errors.push(err.message);
      return;
    }
    if (nodeMap.has(n.id)) {
      errors.push(`Duplicate node id: "${n.id}"`);
      return;
    }
    if (!n.adapter || typeof n.adapter !== "string") {
      errors.push(`Node "${n.id}" must declare an adapter`);
    }
    const access = n.access || "read-only";
    if (!ALLOWED_ACCESS.has(access)) {
      errors.push(`Node "${n.id}" has invalid access "${access}" (use "read-only" or "write")`);
    }
    if (n.joinPolicy && !ALLOWED_JOIN.has(n.joinPolicy)) {
      errors.push(`Node "${n.id}" has invalid joinPolicy "${n.joinPolicy}"`);
    }
    if (adaptersById && n.adapter) {
      const adapter = adaptersById.get(n.adapter);
      if (!adapter) {
        errors.push(`Node "${n.id}" references unknown adapter "${n.adapter}"`);
      } else if (
        Array.isArray(adapter.capabilities?.access) &&
        !adapter.capabilities.access.includes(access)
      ) {
        errors.push(
          `Adapter "${n.adapter}" does not support access "${access}" on node "${n.id}"`
        );
      }
    }
    nodeMap.set(n.id, { ...n, access });
    nodeOrder.set(n.id, idx);
  });

  const parents = new Map();
  const children = new Map();
  const inDegree = new Map();
  for (const id of nodeMap.keys()) {
    parents.set(id, []);
    children.set(id, []);
    inDegree.set(id, 0);
  }

  const seenEdges = new Set();
  for (const e of flow.edges) {
    if (!e || !e.source || !e.target) {
      errors.push("Every edge must specify source and target");
      continue;
    }
    if (!nodeMap.has(e.source)) {
      errors.push(`Edge references unknown source node "${e.source}"`);
      continue;
    }
    if (!nodeMap.has(e.target)) {
      errors.push(`Edge references unknown target node "${e.target}"`);
      continue;
    }
    if (e.source === e.target) {
      errors.push(`Self-loop is not allowed on node "${e.source}" in strict DAG v1`);
      continue;
    }
    const key = `${e.source}->${e.target}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    parents.get(e.target).push(e.source);
    children.get(e.source).push(e.target);
    inDegree.set(e.target, inDegree.get(e.target) + 1);
  }

  // Sort parent lists deterministically by node definition order in flow.nodes
  for (const [id, pList] of parents.entries()) {
    pList.sort((a, b) => (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0));
    parents.set(id, pList);
  }

  // Topological sort into deterministic parallel waves (Kahn's algorithm)
  const remainingIn = new Map(inDegree);
  const waves = [];
  let visited = 0;

  let frontier = [...nodeMap.keys()]
    .filter((id) => remainingIn.get(id) === 0)
    .sort((a, b) => nodeOrder.get(a) - nodeOrder.get(b));

  while (frontier.length > 0) {
    waves.push(frontier);
    visited += frontier.length;
    const next = [];
    for (const id of frontier) {
      for (const ch of children.get(id)) {
        const d = remainingIn.get(ch) - 1;
        remainingIn.set(ch, d);
        if (d === 0) next.push(ch);
      }
    }
    next.sort((a, b) => nodeOrder.get(a) - nodeOrder.get(b));
    frontier = next;
  }

  if (visited !== nodeMap.size) {
    errors.push(
      "Flow contains a cycle. Strict DAG v1 does not allow cyclic back-edges; serialize steps instead."
    );
  }

  // Compute ancestor sets & validate node templates
  const ancestors = new Map();
  for (const wave of waves) {
    for (const id of wave) {
      const anc = new Set();
      for (const p of parents.get(id)) {
        anc.add(p);
        for (const grand of ancestors.get(p) || []) anc.add(grand);
      }
      ancestors.set(id, anc);
      const nodeDef = nodeMap.get(id);
      const tmplErrors = validateNodeTemplates(nodeDef, parents.get(id), anc);
      errors.push(...tmplErrors);

      if (nodeDef.reuseSessionFrom) {
        const refId = String(nodeDef.reuseSessionFrom).trim();
        if (!anc.has(refId)) {
          errors.push(
            `Node "${id}" reuseSessionFrom "${refId}" must reference an upstream ancestor node.`
          );
        } else {
          const refNode = nodeMap.get(refId);
          if (refNode && refNode.adapter !== nodeDef.adapter) {
            errors.push(
              `Node "${id}" (${nodeDef.adapter}) cannot reuseSessionFrom "${refId}" (${refNode.adapter}): adapters must match.`
            );
          }
        }
      }
    }

    // Pre-flight parallel write-conflict guard inside same wave
    if (wave.length > 1) {
      const writersInWave = wave.filter((id) => {
        const n = nodeMap.get(id);
        if (n.access === "write") return true;
        if (adaptersById) {
          const adp = adaptersById.get(n.adapter);
          // Advisory / un-enforced read-only adapters cannot safely run concurrently with writers
          if (adp && adp.capabilities?.readOnlyEnforcement !== "enforced") {
            return true;
          }
        }
        return false;
      });
      if (writersInWave.length > 1) {
        errors.push(
          `Parallel write-safety conflict in wave [${wave.join(", ")}]: nodes [${writersInWave.join(", ")}] either require write access or use adapters without enforced read-only mode. Serialize them with an edge.`
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    waves,
    parents,
    children,
    ancestors,
    nodeMap,
  };
}
