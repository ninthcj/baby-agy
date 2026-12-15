import {
  buildHandoffPrompt,
  getSidecarState,
  readDomainDocPreview,
  setSidecarRepoIgnored,
  toggleTodoChecklistItem
} from "./sidecar-service.mjs";
import {
  createCheckpoint,
  listCheckpoints,
  rewindCheckpoint
} from "./checkpoint.mjs";
import { executeRelay, preflightRelay } from "./relay.mjs";
import {
  appendLedgerEntry,
  buildWeeklyExport,
  deleteLedgerEntry,
  getIsoWeekKey,
  listLedgerWeeks,
  listTranscriptSessions,
  readLedgerEntries,
  readPrivateNote,
  readPreferences,
  readTranscriptDigest,
  updatePreferences,
  writePrivateNote
} from "./ledger.mjs";

export function parseHostUris(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

/**
 * Shared API handler map used by both Sidecar HTTP server and MCP App stdio server.
 */
export function createApiHandlers(env = process.env, ResponseClass = null) {
  const wrapJson = (result) => {
    const status = result && typeof result.status === "number" ? result.status : 200;
    if (status !== 200 && ResponseClass) {
      return new ResponseClass(JSON.stringify(result), {
        contentType: "application/json; charset=utf-8",
        status
      });
    }
    return result;
  };

  return {
    health: () => ({ ok: true, service: "baby-agy-sidecar", pid: process.pid }),
    state: (data = {}) => {
      const res = getSidecarState(
        {
          repo: data.repo || null,
          hostUris: parseHostUris(data.hostUris),
          strictWindow: data.strictWindow === "1" || data.strictWindow === true,
          sinceSig: data.since || null
        },
        env
      );
      return wrapJson(res);
    },
    toggle: (data = {}) => {
      const res = toggleTodoChecklistItem(
        {
          repoRoot: data.repoRoot || data.repo,
          lineIndex: data.lineIndex,
          checked: data.checked,
          status: data.status,
          expectedText: data.expectedText
        },
        env
      );
      return wrapJson(res);
    },
    handoff: (data = {}) => {
      const res = buildHandoffPrompt(
        {
          repoRoot: data.repo || data.repoRoot
        },
        env
      );
      return wrapJson(res);
    },
    relayPreflight: async (data = {}) => {
      const res = await preflightRelay(
        {
          repoRoot: data.repo || data.repoRoot,
          conversationId: data.conversationId || null
        },
        env
      );
      return wrapJson(res);
    },
    relayExecute: async (data = {}) => {
      const res = await executeRelay(
        {
          repoRoot: data.repoRoot || data.repo,
          sourceConversationId: data.sourceConversationId || data.conversationId || null,
          model: data.model || null,
          mode: data.mode || "draft",
          archiveOld: Boolean(data.archiveOld),
          force: Boolean(data.force)
        },
        env
      );
      return wrapJson(res);
    },
    checkpoints: (data = {}) => {
      const res = listCheckpoints({ repoRoot: data.repo || data.repoRoot }, env);
      return wrapJson(res);
    },
    checkpointCreate: (data = {}) => {
      const res = createCheckpoint(
        {
          repoRoot: data.repoRoot || data.repo,
          label: data.label || ""
        },
        env
      );
      return wrapJson(res);
    },
    checkpointRewind: (data = {}) => {
      const res = rewindCheckpoint(
        {
          repoRoot: data.repoRoot || data.repo,
          id: data.id
        },
        env
      );
      return wrapJson(res);
    },
    doc: (data = {}) => {
      const res = readDomainDocPreview({
        repoRoot: data.repo || data.repoRoot,
        docPath: data.path || data.docPath
      });
      return wrapJson(res);
    },
    ignore: (data = {}) => {
      const res = setSidecarRepoIgnored(
        {
          repoRoot: data.repoRoot || data.repo,
          ignored: data.ignored !== undefined ? Boolean(data.ignored) : true,
          hostUris: parseHostUris(data.hostUris)
        },
        env
      );
      return wrapJson(res);
    },
    ledger: (data = {}) => {
      const week = data.week || getIsoWeekKey();
      const repoRoot = data.scope === "all" ? null : (data.repo || data.repoRoot || null);
      const includeSessions = data.includeSessions !== "0" && data.includeSessions !== false;
      const weeks = listLedgerWeeks(env);
      const entries = readLedgerEntries({ week, repoRoot, limit: 200 }, env);
      const prefs = readPreferences(env);
      const privateNote = readPrivateNote(data.repo || data.repoRoot || null, env);
      const weeklyExport = buildWeeklyExport({ week, repoRoot, includeSessions }, env);
      return wrapJson({
        ok: true,
        week,
        currentWeek: getIsoWeekKey(),
        weeks,
        entries,
        prefs,
        privateNote,
        weeklyExport
      });
    },
    ledgerNote: (data = {}) => {
      if (data.action === "delete") {
        const deleted = deleteLedgerEntry({ week: data.week, id: data.id }, env);
        return wrapJson({ ok: deleted, deleted });
      }
      const text = String(data.text || "").trim();
      if (!text) {
        return wrapJson({ ok: false, status: 400, error: "Note text cannot be empty" });
      }
      const entry = appendLedgerEntry(
        {
          repoRoot: data.repoRoot || data.repo || "",
          kind: data.kind || "note",
          text,
          files: Array.isArray(data.files) ? data.files : []
        },
        env
      );
      return wrapJson({ ok: Boolean(entry), entry });
    },
    prefs: (data = {}) => {
      const prefs = updatePreferences(data || {}, env);
      return wrapJson({ ok: true, prefs });
    },
    privateNote: (data = {}) => {
      const targetRepo = data.repoRoot || data.repo || null;
      let content = String(data.content || "");
      if (data.append) {
        const existing = readPrivateNote(targetRepo, env).content.trim();
        const extra = content.trim();
        content = existing ? `${existing}\n- ${extra}` : `- ${extra}`;
      }
      const note = writePrivateNote(targetRepo, content, env);
      return wrapJson({ ok: true, privateNote: note });
    },
    history: (data = {}) => {
      const q = String(data.q || "").trim();
      const repoRoot = data.scope === "repo" ? (data.repo || data.repoRoot || null) : null;
      const sessions = listTranscriptSessions({ limit: 60, q, repoRoot }, env);
      return wrapJson({ ok: true, sessions });
    },
    historyDetail: (data = {}) => {
      const res = readTranscriptDigest(data.id || data.conversationId, env);
      return wrapJson(res);
    }
  };
}

const ROUTE_TO_HANDLER = {
  "/api/health": "health",
  "/api/state": "state",
  "/api/doc": "doc",
  "/api/toggle": "toggle",
  "/api/handoff": "handoff",
  "/api/relay/preflight": "relayPreflight",
  "/api/relay/execute": "relayExecute",
  "/api/checkpoints": "checkpoints",
  "/api/checkpoint": "checkpointCreate",
  "/api/rewind": "checkpointRewind",
  "/api/ignore": "ignore",
  "/api/ledger": "ledger",
  "/api/ledger/note": "ledgerNote",
  "/api/prefs": "prefs",
  "/api/private-note": "privateNote",
  "/api/history": "history",
  "/api/history/detail": "historyDetail"
};

export function dispatchApiRoute(handlers, route, params = {}) {
  const key = ROUTE_TO_HANDLER[String(route || "").trim()];
  if (!key || typeof handlers[key] !== "function") {
    return { ok: false, status: 404, error: `Unknown API route: ${route}` };
  }
  const result = handlers[key](params || {});
  if (result && typeof result === "object") {
    return result;
  }
  return { ok: true, data: result };
}
