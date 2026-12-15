#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApiHandlers } from "../../lib/api-handlers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");
const BIND_HOST = "127.0.0.1";

function readIndexHtml() {
  return fs.readFileSync(HTML_PATH, "utf8");
}

function isExecutedAsMain(metaUrl, argv1 = process.argv[1]) {
  if (!metaUrl || !argv1) return false;
  const resolveReal = (p) => {
    const abs = path.resolve(p);
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  };
  return resolveReal(fileURLToPath(metaUrl)) === resolveReal(argv1);
}

/**
 * Dynamically load Antigravity's built-in sidecar_sdk with zero npm dependencies.
 */
export async function loadSidecarSdk(env = process.env) {
  const candidates = [{ type: "bare", specifier: "sidecar_sdk" }];
  const seen = new Set();

  const addFile = (p) => {
    if (!p || typeof p !== "string") return;
    const resolved = path.resolve(p);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ type: "file", filePath: resolved, specifier: pathToFileURL(resolved).href });
  };

  if (env.ANTIGRAVITY_SIDECAR_SDK_PATH) {
    const custom = env.ANTIGRAVITY_SIDECAR_SDK_PATH.trim();
    addFile(/\.(mjs|js)$/i.test(custom) ? custom : path.join(custom, "index.mjs"));
  }

  // Relative to ~/.gemini/config/plugins/baby-agy/sidecars/agy
  addFile(path.resolve(__dirname, "../../../../node_modules/sidecar_sdk/index.mjs"));
  addFile(path.join(os.homedir(), ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs"));

  for (const c of candidates) {
    if (c.type === "file" && !fs.existsSync(c.filePath)) continue;
    try {
      const mod = await import(c.specifier);
      if (mod?.SidecarApp) {
        return { SidecarApp: mod.SidecarApp, ResponseClass: mod.Response || null };
      }
    } catch {
      // Try next candidate
    }
  }
  return { SidecarApp: null, ResponseClass: null };
}

/**
 * Create a standalone loopback-only HTTP server (used outside AGY Sidecar env & in tests).
 */
export function createStandaloneServer({ env = process.env } = {}) {
  const handlers = createApiHandlers(env, null);

  return http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${BIND_HOST}`);
    const sendJson = (obj, fallbackStatus = 200) => {
      const status = obj && typeof obj.status === "number" ? obj.status : fallbackStatus;
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(readIndexHtml());
      return;
    }

    if (req.method === "GET" && url.pathname === "/preload.js") {
      // No-op stub in standalone mode so index.html loads cleanly without 404
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("/* standalone mode */\n");
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(handlers.health());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.state(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/doc") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.doc(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/handoff") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.handoff(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/relay/preflight") {
      const data = Object.fromEntries(url.searchParams.entries());
      Promise.resolve(handlers.relayPreflight(data))
        .then((out) => sendJson(out))
        .catch((err) => sendJson({ ok: false, status: 500, error: err.message }, 500));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/checkpoints") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.checkpoints(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/ledger") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.ledger(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/history") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.history(data));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/history/detail") {
      const data = Object.fromEntries(url.searchParams.entries());
      sendJson(handlers.historyDetail(data));
      return;
    }

    const postMap = {
      "/api/toggle": handlers.toggle,
      "/api/relay/execute": handlers.relayExecute,
      "/api/checkpoint": handlers.checkpointCreate,
      "/api/rewind": handlers.checkpointRewind,
      "/api/ignore": handlers.ignore,
      "/api/ledger/note": handlers.ledgerNote,
      "/api/prefs": handlers.prefs,
      "/api/private-note": handlers.privateNote
    };
    if (req.method === "POST" && postMap[url.pathname]) {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 128 * 1024) {
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          const data = body.trim() ? JSON.parse(body) : {};
          Promise.resolve(postMap[url.pathname](data))
            .then((out) => sendJson(out))
            .catch((err) => sendJson({ ok: false, status: 500, error: err.message }, 500));
        } catch (err) {
          sendJson({ ok: false, status: 400, error: `Invalid JSON: ${err.message}` }, 400);
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });
}

async function start() {
  const { SidecarApp, ResponseClass } = await loadSidecarSdk(process.env);

  const isSidecarEnv = Boolean(
    process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN &&
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
      SidecarApp
  );

  if (isSidecarEnv) {
    const app = new SidecarApp();
    const handlers = createApiHandlers(process.env, ResponseClass);

    app.page("/", () => readIndexHtml());
    app.api("/api/health", handlers.health, "GET");
    app.api("/api/state", handlers.state, "GET");
    app.api("/api/doc", handlers.doc, "GET");
    app.api("/api/handoff", handlers.handoff, "GET");
    app.api("/api/relay/preflight", handlers.relayPreflight, "GET");
    app.api("/api/relay/execute", handlers.relayExecute, "POST");
    app.api("/api/checkpoints", handlers.checkpoints, "GET");
    app.api("/api/toggle", handlers.toggle, "POST");
    app.api("/api/checkpoint", handlers.checkpointCreate, "POST");
    app.api("/api/rewind", handlers.checkpointRewind, "POST");
    app.api("/api/ignore", handlers.ignore, "POST");
    app.api("/api/ledger", handlers.ledger, "GET");
    app.api("/api/ledger/note", handlers.ledgerNote, "POST");
    app.api("/api/prefs", handlers.prefs, "POST");
    app.api("/api/private-note", handlers.privateNote, "POST");
    app.api("/api/history", handlers.history, "GET");
    app.api("/api/history/detail", handlers.historyDetail, "GET");

    await app.run();
    console.log("[baby-agy sidecar] registered and running");
    return;
  }

  const port = Number.parseInt(process.env.PORT || "18765", 10);
  const server = createStandaloneServer({ env: process.env });
  server.listen(port, BIND_HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[baby-agy sidecar] standalone listening on http://${BIND_HOST}:${actualPort}`);
  });
}

if (isExecutedAsMain(import.meta.url, process.argv[1])) {
  start().catch((err) => {
    console.error("[baby-agy sidecar] fatal:", err);
    process.exit(1);
  });
}
