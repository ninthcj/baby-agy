import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SYNTAX_TIMEOUT_MS = 1500;
const JSONC_BASENAMES = new Set([
  "tsconfig.json",
  "jsconfig.json",
  "settings.json",
  "launch.json",
  "tasks.json",
  "extensions.json",
  "keybindings.json"
]);

let cachedPythonCmd = undefined;
let cachedRuffCmd = undefined;

// Ruff codes that represent definite runtime/syntax bugs with zero mid-edit unused-import noise:
// E9 (syntax/IO), F821 (undefined name), F822 (undefined __all__), F823 (unbound local), F811 (redefined unused)
const RUFF_FAST_SELECT = "E9,F821,F822,F823,F811";

function resolveRuffCommand() {
  if (cachedRuffCmd !== undefined) return cachedRuffCmd;
  const probe = spawnSync("ruff", ["--version"], {
    encoding: "utf8",
    timeout: SYNTAX_TIMEOUT_MS,
    maxBuffer: 4096
  });
  if (!probe.error && probe.status === 0) {
    cachedRuffCmd = "ruff";
    return cachedRuffCmd;
  }
  cachedRuffCmd = null;
  return null;
}

function resolvePythonCommand() {
  if (cachedPythonCmd !== undefined) return cachedPythonCmd;
  const candidates =
    process.platform === "win32"
      ? [
          { bin: "py", prefix: ["-3"] },
          { bin: "python", prefix: [] },
          { bin: "python3", prefix: [] }
        ]
      : [{ bin: "python3", prefix: [] }];

  for (const cand of candidates) {
    const probe = spawnSync(cand.bin, [...cand.prefix, "--version"], {
      encoding: "utf8",
      timeout: SYNTAX_TIMEOUT_MS,
      maxBuffer: 4096
    });
    if (!probe.error && probe.status === 0) {
      cachedPythonCmd = cand;
      return cachedPythonCmd;
    }
  }
  cachedPythonCmd = null;
  return null;
}

function isLikelyJsxSyntaxError(stderr, absPath) {
  const errText = String(stderr || "");
  if (!/Unexpected token ['"]<['"]/.test(errText)) return false;
  if (/<\/?[A-Za-z][A-Za-z0-9._-]*[\s/>]/.test(errText)) return true;
  const lineMatch = /:(\d+)\b/.exec(errText);
  if (lineMatch) {
    try {
      const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
      const srcLine = lines[Number.parseInt(lineMatch[1], 10) - 1] || "";
      if (/<\/?[A-Za-z][A-Za-z0-9._-]*[\s/>]|<>|<\/>/.test(srcLine)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function firstMeaningfulLine(stderr, fallback = "Syntax error") {
  const lines = String(stderr || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Prefer the actual SyntaxError / line indicator
  const hit =
    lines.find((l) => /SyntaxError|Unexpected|invalid syntax/i.test(l)) ||
    lines[0] ||
    fallback;
  return hit.slice(0, 180);
}

/**
 * Zero-dependency millisecond local syntax probe run right after code edits.
 * - .json (strict JSON only, skips JSONC configs): JSON.parse (< 1ms)
 * - .js / .mjs / .cjs: `node --check` (~15ms)
 * - .py: `python3 -B -c "import ast..."` (zero __pycache__ pollution, silently skipped if python3 absent)
 * Returns `{ file, error }` on syntax error, or `null` if valid/unsupported.
 */
export function checkFileSyntaxFast(absPath, relPath) {
  if (!absPath || !relPath) return null;
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
  } catch {
    return null;
  }

  const lower = relPath.toLowerCase();
  const base = path.basename(lower);
  const ext = path.extname(lower);

  if (ext === ".json") {
    if (JSONC_BASENAMES.has(base) || lower.includes("/.vscode/") || lower.startsWith(".vscode/")) {
      return null;
    }
    try {
      JSON.parse(fs.readFileSync(absPath, "utf8"));
      return null;
    } catch (err) {
      return { file: relPath, error: firstMeaningfulLine(err?.message, "Invalid JSON") };
    }
  }

  if (ext === ".mjs" || ext === ".cjs" || ext === ".js") {
    const res = spawnSync(process.execPath, ["--check", absPath], {
      encoding: "utf8",
      timeout: SYNTAX_TIMEOUT_MS,
      maxBuffer: 64 * 1024
    });
    if (res.error || res.status === 0) return null;
    const errOut = res.stderr || res.stdout || "";
    if (ext === ".js" && isLikelyJsxSyntaxError(errOut, absPath)) return null;
    return { file: relPath, error: firstMeaningfulLine(errOut, "JS syntax error") };
  }

  if (ext === ".py") {
    const ruff = resolveRuffCommand();
    if (ruff) {
      const ruffRes = spawnSync(
        ruff,
        ["check", "--no-fix", "--no-cache", "--select", RUFF_FAST_SELECT, "--output-format", "concise", absPath],
        {
          encoding: "utf8",
          timeout: SYNTAX_TIMEOUT_MS,
          maxBuffer: 64 * 1024
        }
      );
      if (!ruffRes.error) {
        if (ruffRes.status === 0) return null;
        const out = (ruffRes.stdout || ruffRes.stderr || "").trim();
        if (out) {
          return { file: relPath, error: firstMeaningfulLine(out, "Python lint/syntax error") };
        }
      }
    }
    const py = resolvePythonCommand();
    if (!py) return null;
    const res = spawnSync(
      py.bin,
      [...py.prefix, "-B", "-c", "import ast,sys; ast.parse(open(sys.argv[1],'rb').read(), sys.argv[1])", absPath],
      {
        encoding: "utf8",
        timeout: SYNTAX_TIMEOUT_MS,
        maxBuffer: 64 * 1024
      }
    );
    if (res.error || res.status === 0) return null;
    return { file: relPath, error: firstMeaningfulLine(res.stderr || res.stdout, "Python syntax error") };
  }

  return null;
}
