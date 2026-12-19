import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateFlow } from "../core/dag.mjs";
import { assertContainedPath, assertSafeId } from "../core/paths.mjs";
import { deleteUserFlow, loadFlows, saveUserFlow } from "../core/registry.mjs";
import {
  listRuns,
  loadFlowSnapshot,
  loadRunState,
  readHeartbeat,
  readRunEvents,
} from "../core/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIST_DIR = path.resolve(__dirname, "..", "..", "ui", "dist");
const MAX_BODY_BYTES = 512 * 1024;
const MAX_SSE_CLIENTS = 16;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function parseCookies(cookieHeader) {
  const map = new Map();
  if (!cookieHeader) return map;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    map.set(part.slice(0, idx).trim(), decodeURIComponent(part.slice(idx + 1).trim()));
  }
  return map;
}

function timingSafeEqualStr(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Hardened loopback HTTP + SSE server for Visual Flow Studio:
 * - Binds strictly to 127.0.0.1.
 * - Validates exact Host header (blocks DNS rebinding).
 * - Requires SameSite=Strict session cookie AND X-Flow-Token header on mutations
 *   and authenticated token/cookie on all API reads & SSE streams.
 * - Enforces restrictive CSP and frame-ancestors 'none'.
 */
export function createDashboardServer({
  supervisor,
  adapters,
  userConfig = {},
  port = 4789,
  uiDistDir = UI_DIST_DIR,
}) {
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const csrfToken = crypto.randomBytes(24).toString("hex");
  let activePort = port;
  let sseClientCount = 0;

  function allowedHosts() {
    return new Set([`127.0.0.1:${activePort}`, `localhost:${activePort}`]);
  }

  function securityHeaders(extra = {}) {
    return {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Cache-Control": "no-store",
      ...extra,
    };
  }

  function sendJson(res, status, obj) {
    res.writeHead(status, securityHeaders({ "Content-Type": "application/json; charset=utf-8" }));
    res.end(JSON.stringify(obj));
  }

  function isHostAllowed(req) {
    const host = String(req.headers.host || "").toLowerCase();
    return allowedHosts().has(host);
  }

  function isOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // Non-browser local client with valid token
    try {
      const u = new URL(origin);
      return allowedHosts().has(u.host.toLowerCase()) && u.protocol === "http:";
    } catch {
      return false;
    }
  }

  function isAuthorized(req, requireCsrf = false) {
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get("laf_session");
    const headerToken = req.headers["x-flow-token"];

    const hasValidSession = timingSafeEqualStr(cookieToken, sessionToken);
    const hasValidCsrf = timingSafeEqualStr(headerToken, csrfToken);

    if (requireCsrf) {
      // Mutations require BOTH valid Origin AND valid CSRF token (or explicit bearer csrf+session)
      if (!isOriginAllowed(req)) return false;
      return hasValidCsrf && (hasValidSession || !req.headers.origin);
    }

    // API reads & SSE streams require valid session cookie OR valid X-Flow-Token header
    return hasValidSession || hasValidCsrf;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isHostAllowed(req)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }

      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${activePort}`);
      const pathname = urlObj.pathname;

      // Serve index.html with HttpOnly session cookie + CSRF meta tag
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const indexFile = path.join(uiDistDir, "index.html");
        if (!fs.existsSync(indexFile)) {
          res.writeHead(503, securityHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
          res.end("UI bundle not built yet. Run `npm run ui:build`.");
          return;
        }
        let html = fs.readFileSync(indexFile, "utf8");
        const metaTag = `<meta name="laf-csrf" content="${csrfToken}" />`;
        html = html.includes("</head>") ? html.replace("</head>", `${metaTag}</head>`) : `${metaTag}${html}`;
        res.writeHead(
          200,
          securityHeaders({
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": `laf_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          })
        );
        res.end(html);
        return;
      }

      // Static built assets from ui/dist/assets/
      if (req.method === "GET" && !pathname.startsWith("/api/")) {
        const relPath = pathname.replace(/^\/+/, "");
        let target;
        try {
          target = assertContainedPath(uiDistDir, path.join(uiDistDir, relPath));
        } catch {
          sendJson(res, 403, { error: "Forbidden path" });
          return;
        }
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          const ext = path.extname(target).toLowerCase();
          res.writeHead(
            200,
            securityHeaders({
              "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
              "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=300",
            })
          );
          fs.createReadStream(target).pipe(res);
          return;
        }
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      // All /api/* endpoints require authentication
      const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method || "");
      if (!isAuthorized(req, isMutation)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (req.method === "GET" && pathname === "/api/health") {
        const adapterList = [];
        for (const adp of adapters.values()) {
          const det = await adp.detect({ userConfig }).catch((e) => ({
            available: false,
            detail: e.message,
          }));
          adapterList.push({
            id: adp.id,
            name: adp.name,
            icon: adp.icon,
            builtin: Boolean(adp.builtin),
            capabilities: adp.capabilities,
            ...det,
          });
        }
        sendJson(res, 200, {
          ok: true,
          nodeVersion: process.version,
          platform: process.platform,
          adapters: adapterList,
          mcpHeartbeat: readHeartbeat("mcp-mcp"),
          presets: Object.keys(userConfig.presets || {}),
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/flows") {
        const projectPath = urlObj.searchParams.get("projectPath") || null;
        const flows = loadFlows({ projectPath }).map((f) => ({
          ...f,
          validation: validateFlow(f, adapters),
        }));
        sendJson(res, 200, { flows });
        return;
      }

      if (req.method === "POST" && pathname === "/api/flows") {
        const body = await readJsonBody(req);
        const val = validateFlow(body, adapters);
        if (!val.valid) {
          sendJson(res, 400, { error: val.errors.join("; "), errors: val.errors });
          return;
        }
        const saved = saveUserFlow(body);
        sendJson(res, 200, { ok: true, flow: saved.flow });
        return;
      }

      const delFlowMatch = pathname.match(/^\/api\/flows\/([A-Za-z0-9._-]+)$/);
      if (req.method === "DELETE" && delFlowMatch) {
        const flowId = assertSafeId(delFlowMatch[1], "flowId");
        const removed = deleteUserFlow(flowId);
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      if (req.method === "GET" && pathname === "/api/runs") {
        sendJson(res, 200, { runs: listRuns(30) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/runs") {
        const body = await readJsonBody(req);
        const projectPath = String(body.projectPath || "").trim();
        const input = String(body.input || "").trim();
        if (!projectPath || !input) {
          sendJson(res, 400, { error: "projectPath and input are required" });
          return;
        }
        let flow = body.flow || null;
        if (!flow && body.flowId) {
          const all = loadFlows({ projectPath });
          flow = all.find((f) => f.id === body.flowId);
        }
        if (!flow) {
          sendJson(res, 404, { error: `Flow not found: ${body.flowId || "(none)"}` });
          return;
        }
        const dispatched = supervisor.dispatchRun({
          flow,
          projectPath,
          input,
          origin: { host: "ui", threadId: null },
          nodeOverrides: body.nodeOverrides || {},
          wait: false,
        });
        sendJson(res, 200, {
          ok: true,
          runId: dispatched.runId,
          status: dispatched.status,
          flowId: dispatched.flowId,
        });
        return;
      }

      const runMatch = pathname.match(/^\/api\/runs\/([A-Za-z0-9._-]+)$/);
      if (req.method === "GET" && runMatch) {
        const runId = assertSafeId(runMatch[1], "runId");
        const state = loadRunState(runId);
        if (!state) {
          sendJson(res, 404, { error: "Run not found" });
          return;
        }
        sendJson(res, 200, {
          run: state,
          flow: loadFlowSnapshot(runId),
          events: readRunEvents(runId),
        });
        return;
      }

      const streamMatch = pathname.match(/^\/api\/runs\/([A-Za-z0-9._-]+)\/stream$/);
      if (req.method === "GET" && streamMatch) {
        if (sseClientCount >= MAX_SSE_CLIENTS) {
          sendJson(res, 429, { error: "Too many concurrent event streams" });
          return;
        }
        const runId = assertSafeId(streamMatch[1], "runId");
        const initialState = loadRunState(runId);
        if (!initialState) {
          sendJson(res, 404, { error: "Run not found" });
          return;
        }

        sseClientCount++;
        let sentEvents = Math.max(0, Number(urlObj.searchParams.get("offset")) || 0);
        let lastRevision = -1;

        res.writeHead(
          200,
          securityHeaders({
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          })
        );
        res.write(": connected\n\n");

        const tick = () => {
          try {
            const newEvts = readRunEvents(runId, sentEvents);
            for (const e of newEvts) {
              res.write(`event: evt\ndata: ${JSON.stringify(e)}\n\n`);
              sentEvents++;
            }
            const st = loadRunState(runId);
            if (st && st.revision !== lastRevision) {
              lastRevision = st.revision;
              res.write(`event: run\ndata: ${JSON.stringify(st)}\n\n`);
            }
          } catch {
            // ignore transient
          }
        };

        tick();
        const iv = setInterval(tick, 450);
        req.on("close", () => {
          clearInterval(iv);
          sseClientCount = Math.max(0, sseClientCount - 1);
        });
        return;
      }

      const stopMatch = pathname.match(/^\/api\/runs\/([A-Za-z0-9._-]+)\/stop$/);
      if (req.method === "POST" && stopMatch) {
        const runId = assertSafeId(stopMatch[1], "runId");
        const result = await supervisor.cancelRun(runId, "Stopped from Flow Studio UI");
        sendJson(res, 200, result);
        return;
      }

      const cleanMatch = pathname.match(/^\/api\/runs\/([A-Za-z0-9._-]+)\/clean$/);
      if (req.method === "POST" && cleanMatch) {
        const runId = assertSafeId(cleanMatch[1], "runId");
        const result = await supervisor.cleanupRunSessions(runId);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = err.statusCode || (err.code === "INVALID_FLOW" ? 400 : 500);
      sendJson(res, status, { error: err.message || String(err) });
    }
  });

  return {
    server,
    get tokens() {
      return { sessionToken, csrfToken };
    },
    listen(listenPort = port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, "127.0.0.1", () => {
          activePort = server.address().port;
          resolve({ host: "127.0.0.1", port: activePort, url: `http://127.0.0.1:${activePort}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
