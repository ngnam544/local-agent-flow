import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureFlowDirs, workspaceKey } from "./paths.mjs";
import { isPidAlive } from "./process.mjs";

const LOCK_LEASE_MS = 30 * 60 * 1000;

function readLockJson(lockFile) {
  try {
    return JSON.parse(fs.readFileSync(lockFile, "utf8"));
  } catch {
    return null;
  }
}

function writeLockAtomic(lockFile, data) {
  const tmp = `${lockFile}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, lockFile);
}

function pruneStaleHolders(lockData) {
  const now = Date.now();
  const clean = {
    writer: null,
    readers: [],
  };

  if (lockData?.writer) {
    const w = lockData.writer;
    const expired = w.expiresAt && Date.parse(w.expiresAt) < now;
    if (!expired && isPidAlive(w.pid)) {
      clean.writer = w;
    }
  }

  if (Array.isArray(lockData?.readers)) {
    for (const r of lockData.readers) {
      const expired = r.expiresAt && Date.parse(r.expiresAt) < now;
      if (!expired && isPidAlive(r.pid)) {
        clean.readers.push(r);
      }
    }
  }

  return clean;
}

/**
 * Acquires a brief file-creation mutex to prevent race conditions when two
 * concurrent processes inspect and update the same workspace lock JSON.
 */
async function withMetaMutex(mutexFile, fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(mutexFile, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      try {
        return await fn();
      } finally {
        try {
          fs.unlinkSync(mutexFile);
        } catch {
          // ignore
        }
      }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // Clear stale mutex older than 10s or held by dead PID
      try {
        const meta = readLockJson(mutexFile);
        const st = fs.statSync(mutexFile);
        const stale = Date.now() - st.mtimeMs > 10000 || (meta?.pid && !isPidAlive(meta.pid));
        if (stale) {
          fs.unlinkSync(mutexFile);
          continue;
        }
      } catch {
        // disappeared, retry
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock mutex: ${path.basename(mutexFile)}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

/**
 * Cross-run runtime workspace & session lock manager.
 * - mode: 'read' (shared, allowed concurrently with other readers only)
 *       | 'write' (exclusive across all readers and writers)
 */
export async function acquireResourceLock({
  resourceKey,
  label,
  mode = "write",
  runId,
  nodeId,
  waitTimeoutMs = 0,
}) {
  const { locks } = ensureFlowDirs();
  const safeKey = crypto.createHash("sha256").update(String(resourceKey)).digest("hex").slice(0, 24);
  const lockFile = path.join(locks, `${safeKey}.lock.json`);
  const mutexFile = path.join(locks, `${safeKey}.mutex`);
  const holderId = `${runId}:${nodeId}:${process.pid}:${crypto.randomBytes(3).toString("hex")}`;
  const deadline = Date.now() + Math.max(0, waitTimeoutMs);

  while (true) {
    let acquired = false;
    let conflict = null;

    await withMetaMutex(mutexFile, () => {
      const current = pruneStaleHolders(readLockJson(lockFile));
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + LOCK_LEASE_MS).toISOString();
      const holder = {
        holderId,
        runId,
        nodeId,
        pid: process.pid,
        label: label || resourceKey,
        acquiredAt: nowIso,
        expiresAt,
      };

      if (mode === "read") {
        if (!current.writer) {
          current.readers.push(holder);
          writeLockAtomic(lockFile, current);
          acquired = true;
        } else {
          conflict = current.writer;
        }
      } else {
        if (!current.writer && current.readers.length === 0) {
          current.writer = holder;
          writeLockAtomic(lockFile, current);
          acquired = true;
        } else {
          conflict = current.writer || current.readers[0];
        }
      }
    });

    if (acquired) {
      let released = false;
      const heartbeatTimer = setInterval(() => {
        if (released) return;
        withMetaMutex(mutexFile, () => {
          const current = pruneStaleHolders(readLockJson(lockFile));
          const nextExp = new Date(Date.now() + LOCK_LEASE_MS).toISOString();
          if (current.writer?.holderId === holderId) {
            current.writer.expiresAt = nextExp;
            writeLockAtomic(lockFile, current);
          } else {
            const idx = current.readers.findIndex((r) => r.holderId === holderId);
            if (idx >= 0) {
              current.readers[idx].expiresAt = nextExp;
              writeLockAtomic(lockFile, current);
            }
          }
        }).catch(() => {});
      }, 60000);
      heartbeatTimer.unref?.();

      return {
        holderId,
        resourceKey,
        mode,
        async release() {
          if (released) return;
          released = true;
          clearInterval(heartbeatTimer);
          await withMetaMutex(mutexFile, () => {
            const current = pruneStaleHolders(readLockJson(lockFile));
            if (current.writer?.holderId === holderId) {
              current.writer = null;
            }
            current.readers = current.readers.filter((r) => r.holderId !== holderId);
            if (!current.writer && current.readers.length === 0) {
              try {
                fs.unlinkSync(lockFile);
              } catch {
                // ignore
              }
            } else {
              writeLockAtomic(lockFile, current);
            }
          }).catch(() => {});
        },
      };
    }

    if (Date.now() >= deadline) {
      const who = conflict ? `${conflict.runId}/${conflict.nodeId} (pid ${conflict.pid})` : "another run";
      const err = new Error(
        `Workspace lock conflict on "${label || resourceKey}" (requested=${mode}, held by ${who})`
      );
      err.code = "WORKSPACE_LOCK_CONFLICT";
      err.conflict = conflict;
      throw err;
    }

    await new Promise((r) => setTimeout(r, 150));
  }
}

export function acquireWorkspaceLock({ canonicalWorkspace, mode, runId, nodeId, waitTimeoutMs = 0 }) {
  return acquireResourceLock({
    resourceKey: `workspace:${workspaceKey(canonicalWorkspace)}`,
    label: canonicalWorkspace,
    mode,
    runId,
    nodeId,
    waitTimeoutMs,
  });
}

export function acquireSessionLock({ adapterId, sessionId, runId, nodeId, waitTimeoutMs = 5000 }) {
  return acquireResourceLock({
    resourceKey: `session:${adapterId}:${sessionId}`,
    label: `${adapterId}:${sessionId}`,
    mode: "write",
    runId,
    nodeId,
    waitTimeoutMs,
  });
}
