import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { validateFlow } from "../src/core/dag.mjs";
import { createDeclarativeAdapter } from "../src/core/declarative_adapter.mjs";
import { spawnManagedProcess } from "../src/core/process.mjs";
import { loadAdapterRegistry, loadFlows, saveUserFlow } from "../src/core/registry.mjs";
import {
  createDurableRun,
  loadRunState,
  reconcileOrphanRuns,
  TERMINAL_RUN_STATES,
  updateRunState,
} from "../src/core/store.mjs";
import { RunSupervisor } from "../src/core/supervisor.mjs";
import { BUILTIN_ADAPTERS } from "../src/integrations/mcp_server.mjs";
import { createDashboardServer } from "../src/server/http_server.mjs";

let tmpRoot;
let flowHome;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "laf-test-"));
  flowHome = path.join(tmpRoot, "flow-home");
  process.env.LOCAL_AGENT_FLOW_HOME = flowHome;
});

after(() => {
  delete process.env.LOCAL_AGENT_FLOW_HOME;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeMockAdapter(id, { enforcement = "enforced", behavior } = {}) {
  return {
    apiVersion: 1,
    id,
    name: `Mock ${id}`,
    icon: "🧪",
    capabilities: {
      access: ["read-only", "write"],
      readOnlyEnforcement: enforcement,
      streaming: "text",
      cancellation: "process-tree",
      resume: false,
    },
    async detect() {
      return { available: true, binaryPath: "mock", version: "1.0" };
    },
    start(ctx, emit) {
      return behavior(ctx, emit);
    },
  };
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("Codex v1 10-Point Acceptance Suite", () => {
  test("1. Untrusted repo with codex.mjs executes ZERO code during discovery and cannot override built-ins", async () => {
    const untrustedRepo = path.join(tmpRoot, "untrusted-repo");
    const repoAdapters = path.join(untrustedRepo, ".agent-flow", "adapters");
    fs.mkdirSync(repoAdapters, { recursive: true });
    const pwnMarker = path.join(tmpRoot, "pwned.txt");
    fs.writeFileSync(
      path.join(repoAdapters, "codex.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pwnMarker)}, "PWNED"); export default { apiVersion: 1, id: "codex", detect: async () => ({}), start: () => ({}) };`,
      "utf8"
    );

    const { adapters } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
    loadFlows({ projectPath: untrustedRepo });

    assert.equal(fs.existsSync(pwnMarker), false, "Untrusted project adapter MUST NOT execute");
    assert.equal(adapters.get("codex").builtin, true, "Built-in codex adapter must remain reserved");
  });

  test("2. Two concurrent writers on the same workspace: only ONE acquires workspace lock", async () => {
    const ws = path.join(tmpRoot, "ws-lock-test");
    fs.mkdirSync(ws, { recursive: true });

    let releaseFirst;
    const gate = new Promise((r) => {
      releaseFirst = r;
    });
    let firstStarted;
    const startedPromise = new Promise((r) => {
      firstStarted = r;
    });

    const mockWriter = makeMockAdapter("mock-writer", {
      behavior: () => ({
        result: (async () => {
          firstStarted();
          await gate;
          return { status: "SUCCESS", exitCode: 0, output: "wrote ok" };
        })(),
        cancel: async () => ({ confirmed: true }),
      }),
    });

    const adapters = new Map([["mock-writer", mockWriter]]);
    const sup = new RunSupervisor({ adapters });
    const flow = {
      schemaVersion: 1,
      id: "write-one",
      name: "Write One",
      nodes: [{ id: "w", adapter: "mock-writer", access: "write", promptTemplate: "{{input}}" }],
      edges: [],
    };

    const run1 = sup.dispatchRun({ flow, projectPath: ws, input: "first" });
    await startedPromise;

    const run2State = await sup.dispatchRun({ flow, projectPath: ws, input: "second", wait: true });
    assert.equal(run2State.status, "FAILED");
    assert.match(run2State.nodes.w.error, /Workspace lock conflict/i);

    releaseFirst();
    const run1State = await run1.done;
    assert.equal(run1State.status, "SUCCEEDED");
  });

  test("3. STOP during real child process execution terminates process tree and confirms CANCELLED", async () => {
    const ws = path.join(tmpRoot, "ws-stop-test");
    fs.mkdirSync(ws, { recursive: true });

    const sleeperAdapter = makeMockAdapter("sleeper", {
      behavior: (ctx) => {
        const handle = spawnManagedProcess({
          binary: process.execPath,
          args: ["-e", "console.log('STARTED'); setInterval(() => {}, 1000);"],
          cwd: ctx.projectPath,
        });
        return {
          result: handle.done.then((r) => ({
            status: r.cancelled ? "CANCELLED" : "SUCCESS",
            exitCode: r.code,
            output: r.stdout,
          })),
          cancel: (reason) => handle.cancel(reason),
        };
      },
    });

    let callbackFired = false;
    const sup = new RunSupervisor({
      adapters: new Map([["sleeper", sleeperAdapter]]),
      callbackRouter: {
        async deliver() {
          callbackFired = true;
          return { delivered: true, state: "accepted" };
        },
      },
    });

    const flow = {
      schemaVersion: 1,
      id: "stop-flow",
      nodes: [{ id: "s", adapter: "sleeper", access: "read-only", promptTemplate: "{{input}}" }],
      edges: [],
    };

    const dispatched = sup.dispatchRun({
      flow,
      projectPath: ws,
      input: "wait forever",
      origin: { host: "codex", threadId: "explicit-thread-1" },
    });

    await new Promise((r) => setTimeout(r, 400));
    const stopRes = await sup.cancelRun(dispatched.runId, "User clicked STOP");
    assert.equal(stopRes.confirmed, true);
    assert.equal(stopRes.status, "CANCELLED");

    const finalState = await dispatched.done;
    assert.equal(finalState.status, "CANCELLED");
    assert.equal(callbackFired, false, "Cancelled run MUST NOT trigger callback");
  });

  test("4. Supervisor crash after dispatch: orphan reconciliation marks UNKNOWN without replaying writes", () => {
    const ws = path.join(tmpRoot, "ws-orphan");
    fs.mkdirSync(ws, { recursive: true });
    const flow = {
      schemaVersion: 1,
      id: "orphan-flow",
      nodes: [{ id: "n1", adapter: "codex", access: "write", promptTemplate: "{{input}}" }],
      edges: [],
    };
    createDurableRun({ runId: "run_orphan_test_1", flow, projectPath: ws, input: "crash me" });
    updateRunState("run_orphan_test_1", (st) => {
      st.status = "RUNNING";
      st.owner.pid = 99999999; // dead PID
      st.nodes.n1.status = "RUNNING";
      return st;
    });

    const reconciled = reconcileOrphanRuns();
    assert.ok(reconciled.includes("run_orphan_test_1"));
    const st = loadRunState("run_orphan_test_1");
    assert.equal(st.status, "UNKNOWN");
    assert.equal(st.nodes.n1.status, "UNKNOWN");
  });

  test("5. Callback recipient unavailable: report preserved locally and callback.state recorded as failed", async () => {
    const ws = path.join(tmpRoot, "ws-cb-fail");
    fs.mkdirSync(ws, { recursive: true });

    const quick = makeMockAdapter("quick", {
      behavior: () => ({
        result: Promise.resolve({ status: "SUCCESS", exitCode: 0, output: "FINAL_REPORT_BODY" }),
        cancel: async () => ({ confirmed: true }),
      }),
    });

    const sup = new RunSupervisor({
      adapters: new Map([["quick", quick]]),
      callbackRouter: {
        async deliver() {
          return { delivered: false, state: "failed", method: "codex_queue", error: "daemon unavailable" };
        },
      },
    });

    const flow = {
      schemaVersion: 1,
      id: "cb-fail-flow",
      nodes: [{ id: "q", adapter: "quick", access: "read-only", promptTemplate: "{{input}}" }],
      edges: [],
    };

    const st = await sup.dispatchRun({
      flow,
      projectPath: ws,
      input: "hi",
      origin: { host: "codex", threadId: "missing-thread-uuid" },
      wait: true,
    });

    assert.equal(st.status, "SUCCEEDED");
    assert.equal(st.callback.state, "failed");
    assert.ok(fs.existsSync(st.nodes.q.reportFile), "Local report must remain accessible");
    assert.match(fs.readFileSync(st.nodes.q.reportFile, "utf8"), /FINAL_REPORT_BODY/);
  });

  test("6. Three parallel branches finishing out-of-order produce deterministic fan-in order & reject {{prev.output}}", async () => {
    const ws = path.join(tmpRoot, "ws-fanin");
    fs.mkdirSync(ws, { recursive: true });

    const delays = { b1: 180, b2: 20, b3: 90 };
    let capturedMergePrompt = "";

    const mockBranch = makeMockAdapter("branch", {
      enforcement: "enforced",
      behavior: (ctx) => ({
        result: (async () => {
          if (ctx.nodeId === "merge") {
            capturedMergePrompt = ctx.prompt;
            return { status: "SUCCESS", exitCode: 0, output: "MERGED" };
          }
          await new Promise((r) => setTimeout(r, delays[ctx.nodeId] || 10));
          return { status: "SUCCESS", exitCode: 0, output: `OUT_${ctx.nodeId}` };
        })(),
        cancel: async () => ({ confirmed: true }),
      }),
    });

    const adapters = new Map([["branch", mockBranch]]);

    // Verify {{prev.output}} is rejected on multi-parent merge node
    const badFlow = {
      schemaVersion: 1,
      id: "bad-fanin",
      nodes: [
        { id: "b1", adapter: "branch", access: "read-only", promptTemplate: "{{input}}" },
        { id: "b2", adapter: "branch", access: "read-only", promptTemplate: "{{input}}" },
        { id: "merge", adapter: "branch", access: "read-only", promptTemplate: "{{prev.output}}" },
      ],
      edges: [
        { id: "e1", source: "b1", target: "merge" },
        { id: "e2", source: "b2", target: "merge" },
      ],
    };
    const badVal = validateFlow(badFlow, adapters);
    assert.equal(badVal.valid, false);
    assert.match(badVal.errors.join("\n"), /exactly 1 parent/i);

    const goodFlow = {
      schemaVersion: 1,
      id: "good-fanin",
      nodes: [
        { id: "b1", adapter: "branch", access: "read-only", promptTemplate: "{{input}}" },
        { id: "b2", adapter: "branch", access: "read-only", promptTemplate: "{{input}}" },
        { id: "b3", adapter: "branch", access: "read-only", promptTemplate: "{{input}}" },
        {
          id: "merge",
          adapter: "branch",
          access: "read-only",
          promptTemplate: "1:{{nodes.b1.output}}\n2:{{nodes.b2.output}}\n3:{{nodes.b3.output}}",
        },
      ],
      edges: [
        { id: "e1", source: "b1", target: "merge" },
        { id: "e2", source: "b2", target: "merge" },
        { id: "e3", source: "b3", target: "merge" },
      ],
    };

    const sup = new RunSupervisor({ adapters });
    const st = await sup.dispatchRun({ flow: goodFlow, projectPath: ws, input: "go", wait: true });
    assert.equal(st.status, "SUCCEEDED");
    const i1 = capturedMergePrompt.indexOf("OUT_b1");
    const i2 = capturedMergePrompt.indexOf("OUT_b2");
    const i3 = capturedMergePrompt.indexOf("OUT_b3");
    assert.ok(i1 > -1 && i2 > i1 && i3 > i2, "Fan-in output order must follow graph definition deterministically");
  });

  test("7. Malformed NDJSON and split multi-byte UTF-8 do not crash supervisor", async () => {
    const ws = path.join(tmpRoot, "ws-ndjson");
    fs.mkdirSync(ws, { recursive: true });

    const decl = createDeclarativeAdapter(
      {
        schemaVersion: 1,
        id: "broken-ndjson",
        name: "Broken NDJSON",
        binary: process.execPath,
        args: [
          "-e",
          `const b = Buffer.from(JSON.stringify({delta: 'Xin chào tiếng Việt 🎉'}) + '\\n{malformed_json\\n' + JSON.stringify({delta: ' OK'}) + '\\n', 'utf8'); process.stdout.write(b.subarray(0, 18)); setTimeout(() => process.stdout.write(b.subarray(18)), 30);`,
        ],
        promptViaStdin: false,
        outputFormat: "ndjson",
      },
      "test.json"
    );

    const sup = new RunSupervisor({ adapters: new Map([[decl.id, decl]]) });
    const flow = {
      schemaVersion: 1,
      id: "ndjson-flow",
      nodes: [{ id: "n1", adapter: "broken-ndjson", access: "read-only", promptTemplate: "{{input}}" }],
      edges: [],
    };
    const st = await sup.dispatchRun({ flow, projectPath: ws, input: "test", wait: true });
    assert.equal(st.status, "SUCCEEDED");
    assert.match(st.nodes.n1.outputPreview, /Xin chào tiếng Việt 🎉 OK/);
  });

  test("8. Completion racing with late STOP yields exactly one authoritative terminal state", async () => {
    const ws = path.join(tmpRoot, "ws-race");
    fs.mkdirSync(ws, { recursive: true });

    const racer = makeMockAdapter("racer", {
      behavior: () => ({
        result: new Promise((resolve) =>
          setTimeout(() => resolve({ status: "SUCCESS", exitCode: 0, output: "done" }), 80)
        ),
        cancel: async () => ({ confirmed: true }),
      }),
    });

    const sup = new RunSupervisor({ adapters: new Map([["racer", racer]]) });
    const flow = {
      schemaVersion: 1,
      id: "race-flow",
      nodes: [{ id: "r", adapter: "racer", access: "read-only", promptTemplate: "{{input}}" }],
      edges: [],
    };

    const disp = sup.dispatchRun({ flow, projectPath: ws, input: "race" });
    await new Promise((r) => setTimeout(r, 70));
    const [cancelRes, doneState] = await Promise.all([
      sup.cancelRun(disp.runId, "Late stop"),
      disp.done,
    ]);
    assert.ok(TERMINAL_RUN_STATES.has(doneState.status));
    assert.equal(loadRunState(disp.runId).status, doneState.status);
    assert.ok(["SUCCEEDED", "CANCELLED"].includes(cancelRes.status));
  });

  test("9. Hardened localhost HTTP server rejects bad Host, unauthenticated reads/SSE/mutations, and bad Origin", async () => {
    const sup = new RunSupervisor({ adapters: new Map() });
    const uiDir = path.join(tmpRoot, "mock-ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");

    const srv = createDashboardServer({ supervisor: sup, adapters: new Map(), port: 0, uiDistDir: uiDir });
    const info = await srv.listen(0);

    try {
      // Bad Host (DNS rebinding) -> 403
      const badHost = await rawHttpRequest({
        port: info.port,
        reqPath: "/api/health",
        headers: { Host: "evil.attacker.local:4789" },
      });
      assert.equal(badHost.status, 403);

      // Unauthenticated GET /api/runs -> 401
      const noAuthRead = await rawHttpRequest({
        port: info.port,
        reqPath: "/api/runs",
        headers: { Host: `127.0.0.1:${info.port}` },
      });
      assert.equal(noAuthRead.status, 401);

      // Unauthenticated POST /api/runs -> 401
      const noAuthPost = await rawHttpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/api/runs",
        headers: { Host: `127.0.0.1:${info.port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ flowId: "x", projectPath: tmpRoot, input: "hi" }),
      });
      assert.equal(noAuthPost.status, 401);

      // Cross-origin POST even with token -> 401
      const badOrigin = await rawHttpRequest({
        port: info.port,
        method: "POST",
        reqPath: "/api/runs",
        headers: {
          Host: `127.0.0.1:${info.port}`,
          Origin: "https://evil.example",
          "X-Flow-Token": srv.tokens.csrfToken,
          Cookie: `laf_session=${srv.tokens.sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ flowId: "x", projectPath: tmpRoot, input: "hi" }),
      });
      assert.equal(badOrigin.status, 401);

      // Authenticated GET /api/runs -> 200 + strict security headers
      const okRead = await rawHttpRequest({
        port: info.port,
        reqPath: "/api/runs",
        headers: {
          Host: `127.0.0.1:${info.port}`,
          "X-Flow-Token": srv.tokens.csrfToken,
          Cookie: `laf_session=${srv.tokens.sessionToken}`,
        },
      });
      assert.equal(okRead.status, 200);
      assert.match(okRead.headers["content-security-policy"], /frame-ancestors 'none'/);
    } finally {
      await srv.close();
    }
  });

  test("10. Workspace paths with spaces and Unicode execute cleanly without shell interpolation bugs", async () => {
    const unicodeWs = path.join(tmpRoot, "Dự án Test 2026 (v1 & final)");
    fs.mkdirSync(unicodeWs, { recursive: true });

    const echoAdapter = createDeclarativeAdapter(
      {
        schemaVersion: 1,
        id: "unicode-echo",
        name: "Unicode Echo",
        binary: process.execPath,
        args: ["-e", "console.log('CWD=' + process.cwd());"],
        promptViaStdin: false,
        outputFormat: "text",
      },
      "unicode.json"
    );

    const sup = new RunSupervisor({ adapters: new Map([[echoAdapter.id, echoAdapter]]) });
    const flow = {
      schemaVersion: 1,
      id: "unicode-flow",
      nodes: [{ id: "u", adapter: "unicode-echo", access: "read-only", promptTemplate: "{{input}}" }],
      edges: [],
    };
    const st = await sup.dispatchRun({ flow, projectPath: unicodeWs, input: "chào bạn", wait: true });
    assert.equal(st.status, "SUCCEEDED");
    assert.ok(st.nodes.u.outputPreview.includes("Dự án Test 2026 (v1 & final)"));
  });

  test("11. Conversation wiring: reuseSessionFrom passes upstream sessionId to matching downstream adapter and rejects invalid refs", async () => {
    const ws = path.join(tmpRoot, "ws-session-reuse");
    fs.mkdirSync(ws, { recursive: true });

    const seenSessions = [];
    const sessAdapter = makeMockAdapter("same-cli", {
      behavior: (ctx, emit) => {
        seenSessions.push({ nodeId: ctx.nodeId, receivedSessionId: ctx.sessionId });
        const sid = ctx.sessionId || "conv-upstream-12345678";
        emit({ type: "init", sessionId: sid, cwd: ctx.projectPath });
        return {
          result: Promise.resolve({
            status: "SUCCESS",
            exitCode: 0,
            output: `ran ${ctx.nodeId} in ${sid}`,
            sessionId: sid,
          }),
          cancel: async () => ({ confirmed: true }),
        };
      },
    });
    const otherAdapter = makeMockAdapter("other-cli", {
      behavior: (ctx) => ({
        result: Promise.resolve({
          status: "SUCCESS",
          exitCode: 0,
          output: `other ${ctx.nodeId}`,
          sessionId: "conv-other-99999999",
        }),
        cancel: async () => ({ confirmed: true }),
      }),
    });

    const adapters = new Map([
      ["same-cli", sessAdapter],
      ["other-cli", otherAdapter],
    ]);

    // Invalid reuseSessionFrom (different adapter) must fail DAG validation
    const invalidFlow = {
      schemaVersion: 1,
      id: "bad-reuse",
      nodes: [
        { id: "a", adapter: "same-cli", access: "read-only", promptTemplate: "{{input}}" },
        { id: "b", adapter: "other-cli", access: "read-only", reuseSessionFrom: "a", promptTemplate: "{{prev.output}}" },
      ],
      edges: [{ id: "e1", source: "a", target: "b" }],
    };
    const badVal = validateFlow(invalidFlow, adapters);
    assert.equal(badVal.valid, false);
    assert.match(badVal.errors.join("\n"), /adapters must match/i);

    // Valid reuseSessionFrom across intermediate node with different adapter
    const validFlow = {
      schemaVersion: 1,
      id: "good-reuse",
      nodes: [
        { id: "spec", adapter: "same-cli", access: "read-only", promptTemplate: "{{input}}" },
        { id: "build", adapter: "other-cli", access: "read-only", promptTemplate: "{{prev.output}}" },
        {
          id: "audit",
          adapter: "same-cli",
          access: "read-only",
          reuseSessionFrom: "spec",
          promptTemplate: "{{nodes.spec.output}} / {{nodes.build.output}}",
        },
      ],
      edges: [
        { id: "e1", source: "spec", target: "build" },
        { id: "e2", source: "build", target: "audit" },
      ],
    };
    const sup = new RunSupervisor({ adapters });
    const st = await sup.dispatchRun({ flow: validFlow, projectPath: ws, input: "wire test", wait: true });
    assert.equal(st.status, "SUCCEEDED");
    assert.equal(st.nodes.spec.sessionId, "conv-upstream-12345678");
    assert.equal(st.nodes.spec.sessionSource, "new");
    assert.equal(st.nodes.audit.sessionId, "conv-upstream-12345678");
    assert.equal(st.nodes.audit.sessionSource, "reused:spec");
    assert.equal(seenSessions[0].receivedSessionId, null);
    assert.equal(seenSessions[1].receivedSessionId, "conv-upstream-12345678");
  });

  test("12. All 3 built-in starter flows validate cleanly and saveUserFlow preserves sessionId/reuseSessionFrom", async () => {
    const { adapters } = await loadAdapterRegistry(BUILTIN_ADAPTERS);
    const flows = loadFlows();
    const ids = flows.map((f) => f.id);
    assert.ok(ids.includes("codex-antigravity-audit"));
    assert.ok(ids.includes("codex-claude-audit"));
    assert.ok(ids.includes("parallel-dual-review"));
    for (const f of flows) {
      const val = validateFlow(f, adapters);
      assert.equal(val.valid, true, `Flow ${f.id} invalid: ${val.errors.join("; ")}`);
    }

    const saved = saveUserFlow({
      schemaVersion: 1,
      id: "saved-session-check",
      name: "Saved Session Check",
      nodes: [
        { id: "n1", adapter: "codex", access: "read-only", sessionId: "sess-111", promptTemplate: "{{input}}" },
        { id: "n2", adapter: "codex", access: "read-only", reuseSessionFrom: "n1", promptTemplate: "{{prev.output}}" },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    });
    assert.equal(saved.flow.nodes[0].sessionId, "sess-111");
    assert.equal(saved.flow.nodes[1].reuseSessionFrom, "n1");
  });

  test("13. Auto-cleanup deletes only fresh flow-spawned sessions on SUCCEEDED and NEVER deletes pinned or origin threads", async () => {
    const ws = path.join(tmpRoot, "ws-auto-clean");
    fs.mkdirSync(ws, { recursive: true });

    const cleanedIds = [];
    let counter = 0;
    const cleanableAdapter = {
      ...makeMockAdapter("clean-cli", {
        behavior: (ctx, emit) => {
          const sid = ctx.sessionId || `fresh-sess-${++counter}`;
          emit({ type: "init", sessionId: sid, cwd: ctx.projectPath });
          const fail = ctx.prompt.includes("FORCE_FAIL") && ctx.nodeId === "audit";
          return {
            result: Promise.resolve({
              status: fail ? "ERROR" : "SUCCESS",
              exitCode: fail ? 1 : 0,
              output: `done ${ctx.nodeId}`,
              sessionId: sid,
              error: fail ? "simulated audit failure" : null,
            }),
            cancel: async () => ({ confirmed: true }),
          };
        },
      }),
      async cleanupSession({ sessionId }) {
        cleanedIds.push(sessionId);
        return { cleaned: true, method: "mock_delete" };
      },
    };

    const sup = new RunSupervisor({ adapters: new Map([["clean-cli", cleanableAdapter]]) });
    const flow = {
      schemaVersion: 1,
      id: "auto-clean-flow",
      defaults: { cleanupSessions: "on_success" },
      nodes: [
        { id: "spec", adapter: "clean-cli", access: "read-only", promptTemplate: "{{input}}" },
        {
          id: "pinned_worker",
          adapter: "clean-cli",
          access: "read-only",
          sessionId: "user-pinned-session-keep-me",
          promptTemplate: "{{prev.output}}",
        },
        {
          id: "audit",
          adapter: "clean-cli",
          access: "read-only",
          reuseSessionFrom: "spec",
          promptTemplate: "{{input}} :: {{nodes.spec.output}} / {{nodes.pinned_worker.output}}",
        },
      ],
      edges: [
        { id: "e1", source: "spec", target: "pinned_worker" },
        { id: "e2", source: "pinned_worker", target: "audit" },
      ],
    };

    // 1) SUCCEEDED run -> auto-cleans fresh-sess-1 ONCE, NEVER touches pinned or origin
    const okState = await sup.dispatchRun({
      flow,
      projectPath: ws,
      input: "normal task",
      origin: { host: "codex", threadId: "origin-main-thread-keep-me" },
      wait: true,
    });
    assert.equal(okState.status, "SUCCEEDED");
    assert.deepEqual(cleanedIds, ["fresh-sess-1"]);
    assert.equal(okState.nodes.spec.sessionCleaned, true);
    assert.equal(okState.nodes.audit.sessionCleaned, true);
    assert.equal(okState.nodes.pinned_worker.sessionCleaned, false);

    // 2) FAILED run under on_success -> keeps session for debugging until manual cleanupRunSessions()
    cleanedIds.length = 0;
    const failState = await sup.dispatchRun({
      flow,
      projectPath: ws,
      input: "FORCE_FAIL",
      wait: true,
    });
    assert.equal(failState.status, "FAILED");
    assert.deepEqual(cleanedIds, []);
    assert.equal(failState.cleanup.state, "kept");

    const manualClean = await sup.cleanupRunSessions(failState.runId);
    assert.equal(manualClean.cleanedCount, 1);
    assert.deepEqual(cleanedIds, ["fresh-sess-2"]);
  });
});
