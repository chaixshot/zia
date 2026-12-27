/* Process-global Antigravity ACP (agy acp --sandbox) client for Zia Chat.
 *
 * Enforces three independent layers of sandboxing:
 *   1. Spawns `agy acp --sandbox` (OS-level terminal sandbox).
 *   2. Pins both process `workdir` and ACP `session/new` `cwd` strictly to the
 *      user-chosen sandbox folder (defaulting to `<profile>/zia-chat-sandbox`),
 *      with zero MCP servers (`mcpServers: []`).
 *   3. Fail-closed `session/request_permission` gate: auto-denies all shell /
 *      execute tools and any file write/edit/delete/move/read outside the
 *      chosen sandbox folder (including symlink/junction escape checks).
 */

import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";

const PREF_SANDBOX_DIR = "zia.chat.sandbox-dir";
const PREF_AGY_PATH = "zia.chat.agy-path";

const IS_WIN = Services.appinfo.OS === "WINNT";
const PATH_SEP = IS_WIN ? "\\" : "/";

const WRITE_KINDS = new Set(["edit", "delete", "move"]);
const READ_KINDS = new Set(["read", "search"]);
const PASSIVE_KINDS = new Set(["think", "fetch"]);
const PATH_KEYS = [
  "path",
  "filePath",
  "filepath",
  "file_path",
  "targetFile",
  "TargetFile",
  "Path",
  "AbsolutePath",
  "absolutePath",
  "DirectoryPath",
  "directoryPath",
  "SearchPath",
  "searchPath",
  "destination",
  "dest",
  "source",
  "src",
  "cwd",
  "Cwd",
  "dir",
  "directory",
  "uri",
];

function trimTrailingSeps(p) {
  let out = p;
  while (out.length > 1 && (out.endsWith("\\") || out.endsWith("/"))) {
    // Keep Windows drive root like C:\
    if (IS_WIN && /^[A-Za-z]:\\$/.test(out)) {
      break;
    }
    out = out.slice(0, -1);
  }
  return out;
}

function normalizeLexicalPath(rawPath, baseDir) {
  if (typeof rawPath !== "string") {
    return null;
  }
  let p = rawPath.trim();
  if (!p) {
    return null;
  }
  if (p.startsWith("file://")) {
    try {
      const uri = Services.io.newURI(p);
      if (uri instanceof Ci.nsIFileURL) {
        p = uri.file.path;
      }
    } catch {
      return null;
    }
  }

  if (IS_WIN) {
    p = p.replace(/\//g, "\\");
    // Reject UNC network paths or Windows device paths
    if (p.startsWith("\\\\")) {
      return null;
    }
    const isAbs = /^[A-Za-z]:\\/.test(p);
    if (!isAbs) {
      if (/^[A-Za-z]:/.test(p)) {
        // Drive-relative path like C:foo -> reject
        return null;
      }
      if (!baseDir) {
        return null;
      }
      p = `${trimTrailingSeps(baseDir.replace(/\//g, "\\"))}\\${p.replace(/^\\+/, "")}`;
    }
    const drive = p.slice(0, 2).toLowerCase();
    const rest = p.slice(2).split("\\");
    const stack = [];
    for (const seg of rest) {
      if (!seg || seg === ".") {
        continue;
      }
      if (seg === "..") {
        if (!stack.length) {
          return null;
        }
        stack.pop();
      } else {
        stack.push(seg);
      }
    }
    return `${drive}\\${stack.join("\\")}`;
  }

  if (!p.startsWith("/")) {
    if (!baseDir) {
      return null;
    }
    p = `${trimTrailingSeps(baseDir)}/${p}`;
  }
  const stack = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (!stack.length) {
        return null;
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return `/${stack.join("/")}`;
}

function resolveRealAncestor(pathStr) {
  // Walk up to the deepest existing ancestor and resolve symlinks/junctions via nsIFile.
  let current = pathStr;
  const tail = [];
  for (let depth = 0; depth < 64; depth++) {
    try {
      const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      f.initWithPath(current);
      if (f.exists()) {
        let resolved = f.path;
        try {
          if (f.isSymlink()) {
            resolved = f.target;
          }
        } catch {}
        const joined = tail.length ? `${trimTrailingSeps(resolved)}${PATH_SEP}${tail.reverse().join(PATH_SEP)}` : resolved;
        return normalizeLexicalPath(joined, null);
      }
    } catch {
      return null;
    }
    const idx = current.lastIndexOf(PATH_SEP);
    if (idx <= (IS_WIN ? 2 : 0)) {
      break;
    }
    tail.push(current.slice(idx + 1));
    current = current.slice(0, idx);
  }
  return normalizeLexicalPath(pathStr, null);
}

export function isPathInsideSandbox(rawPath, sandboxDir) {
  const normRoot = normalizeLexicalPath(sandboxDir, null);
  const normTarget = normalizeLexicalPath(rawPath, sandboxDir);
  if (!normRoot || !normTarget) {
    return false;
  }
  const realRoot = resolveRealAncestor(sandboxDir) || normRoot;
  const realTarget = resolveRealAncestor(normTarget) || normTarget;

  const cmp = (a, b) => {
    const la = IS_WIN ? a.toLowerCase() : a;
    const lb = IS_WIN ? b.toLowerCase() : b;
    const r = trimTrailingSeps(lb);
    const t = trimTrailingSeps(la);
    return t === r || t.startsWith(r + (r.endsWith(PATH_SEP) ? "" : PATH_SEP));
  };

  return cmp(normTarget, normRoot) && cmp(realTarget, realRoot);
}

function extractPathsFromToolCall(toolCall) {
  const paths = [];
  const add = (val) => {
    if (typeof val === "string" && val.trim()) {
      paths.push(val.trim());
    }
  };
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      add(loc?.path);
      add(loc?.uri);
    }
  }
  const visit = (obj, depth = 0) => {
    if (!obj || typeof obj !== "object" || depth > 4) {
      return;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) {
        visit(item, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (PATH_KEYS.includes(k) && typeof v === "string") {
        add(v);
      } else if (v && typeof v === "object") {
        visit(v, depth + 1);
      }
    }
  };
  visit(toolCall?.rawInput);
  return [...new Set(paths)];
}

function pickPermissionOption(options, preferredKinds) {
  if (!Array.isArray(options) || !options.length) {
    return null;
  }
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt?.kind === kind && opt?.optionId);
    if (match) {
      return match.optionId;
    }
  }
  return null;
}

export function evaluateSandboxPermission(toolCall, sandboxDir) {
  const kind = String(toolCall?.kind || "").toLowerCase();
  const title = String(toolCall?.title || "");

  // Always block shell / command execution so nothing can escape the sandbox folder.
  if (kind === "execute" || /\b(run_command|shell|bash|powershell|terminal|exec)\b/i.test(title)) {
    return { allowed: false, reason: "Terminal execution is disabled in sandboxed Zia Chat." };
  }

  if (PASSIVE_KINDS.has(kind)) {
    return { allowed: true, reason: "read-only" };
  }

  const paths = extractPathsFromToolCall(toolCall);
  const looksLikeWrite =
    WRITE_KINDS.has(kind) ||
    /\b(write|edit|delete|remove|mkdir|move|rename|create|replace|patch|save)\b/i.test(title);

  if (looksLikeWrite) {
    if (!paths.length) {
      return { allowed: false, reason: "Blocked write with unverified target path." };
    }
    for (const p of paths) {
      if (!isPathInsideSandbox(p, sandboxDir)) {
        return { allowed: false, reason: `Blocked write outside sandbox folder (${p}).` };
      }
    }
    return { allowed: true, reason: "inside-sandbox" };
  }

  if (READ_KINDS.has(kind)) {
    if (!paths.length) {
      return { allowed: true, reason: "read-no-path" };
    }
    for (const p of paths) {
      if (!isPathInsideSandbox(p, sandboxDir)) {
        return { allowed: false, reason: `Blocked read outside sandbox folder (${p}).` };
      }
    }
    return { allowed: true, reason: "read-inside-sandbox" };
  }

  // Fail closed for any unknown/other tool kind.
  return { allowed: false, reason: `Blocked unverified tool action (${kind || title || "unknown"}).` };
}

class ZiaAgyClientImpl {
  constructor() {
    this._proc = null;
    this._procSandboxDir = "";
    this._startPromise = null;
    this._initialized = false;
    this._initResult = null;
    this._nextId = 1;
    this._pending = new Map(); // id -> { resolve, reject, method }
    this._sessionListeners = new Map(); // sessionId -> Set<fn>
    this._stderrLines = [];
    this._quitObserver = null;
    this._registerQuitObserver();
  }

  _registerQuitObserver() {
    if (this._quitObserver) {
      return;
    }
    this._quitObserver = {
      observe: () => {
        this.shutdown();
      },
    };
    try {
      Services.obs.addObserver(this._quitObserver, "quit-application");
    } catch {}
  }

  getDefaultSandboxDir() {
    const profD = Services.dirsvc.get("ProfD", Ci.nsIFile);
    profD.append("zia-chat-sandbox");
    return profD.path;
  }

  getSandboxDir() {
    const configured = Services.prefs.getStringPref(PREF_SANDBOX_DIR, "").trim();
    return configured || this.getDefaultSandboxDir();
  }

  async ensureSandboxDir() {
    const dir = this.getSandboxDir();
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    return dir;
  }

  async setSandboxDir(dirPath) {
    const clean = typeof dirPath === "string" ? trimTrailingSeps(dirPath.trim()) : "";
    if (!clean) {
      Services.prefs.clearUserPref(PREF_SANDBOX_DIR);
    } else {
      await IOUtils.makeDirectory(clean, { ignoreExisting: true });
      Services.prefs.setStringPref(PREF_SANDBOX_DIR, clean);
    }
    const nextDir = this.getSandboxDir();
    if (this._proc && this._procSandboxDir !== nextDir) {
      await this.shutdown();
    }
    return nextDir;
  }

  async findAgyBinary() {
    const custom = Services.prefs.getStringPref(PREF_AGY_PATH, "").trim();
    if (custom && (await IOUtils.exists(custom))) {
      return custom;
    }

    const candidates = [];
    if (IS_WIN) {
      const localAppData = Services.env.get("LOCALAPPDATA") || "";
      const userProfile = Services.env.get("USERPROFILE") || "";
      if (localAppData) {
        candidates.push(`${localAppData}\\agy\\bin\\agy.exe`);
        candidates.push(`${localAppData}\\Programs\\agy\\agy.exe`);
      }
      if (userProfile) {
        candidates.push(`${userProfile}\\.agy\\bin\\agy.exe`);
        candidates.push(`${userProfile}\\.local\\bin\\agy.exe`);
      }
    } else {
      const home = Services.env.get("HOME") || "";
      if (home) {
        candidates.push(`${home}/.local/bin/agy`);
        candidates.push(`${home}/.agy/bin/agy`);
      }
      candidates.push("/usr/local/bin/agy", "/opt/homebrew/bin/agy");
    }

    for (const path of candidates) {
      try {
        if (await IOUtils.exists(path)) {
          return path;
        }
      } catch {}
    }

    try {
      const found = await Subprocess.pathSearch("agy");
      if (found) {
        return found;
      }
    } catch {}

    return null;
  }

  async getStatus() {
    const sandboxDir = this.getSandboxDir();
    const binary = await this.findAgyBinary();
    const parts = sandboxDir.split(/[\\/]/).filter(Boolean);
    return {
      sandboxDir,
      sandboxName: parts[parts.length - 1] || sandboxDir,
      agyFound: !!binary,
      agyPath: binary || "",
      connected: !!this._proc && this._initialized,
    };
  }

  async ensureStarted() {
    const sandboxDir = await this.ensureSandboxDir();
    if (this._proc && this._initialized && this._procSandboxDir === sandboxDir) {
      return this._initResult;
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    this._startPromise = this._startInternal(sandboxDir).finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _startInternal(sandboxDir) {
    if (this._proc) {
      await this.shutdown();
    }
    const binary = await this.findAgyBinary();
    if (!binary) {
      const err = new Error(
        "Antigravity CLI (agy) was not found. Install it with: irm https://antigravity.google/cli/install.ps1 | iex"
      );
      err.code = "AGY_NOT_FOUND";
      throw err;
    }

    this._stderrLines = [];
    const proc = await Subprocess.call({
      command: binary,
      arguments: ["acp", "--sandbox"],
      workdir: sandboxDir,
      stderr: "pipe",
    });

    this._proc = proc;
    this._procSandboxDir = sandboxDir;
    this._initialized = false;

    this._pumpStdout(proc);
    this._pumpStderr(proc);
    proc.wait().then(
      (res) => this._onProcExit(proc, res),
      () => this._onProcExit(proc, { exitCode: -1 })
    );

    const initResult = await this._sendRequest("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "Zia", version: "1.0.0" },
      clientCapabilities: {},
    });
    this._initialized = true;
    this._initResult = initResult;
    return initResult;
  }

  async _pumpStdout(proc) {
    let buffer = "";
    try {
      while (this._proc === proc) {
        const chunk = await proc.stdout.readString();
        if (!chunk) {
          break;
        }
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
          buffer = buffer.slice(nl + 1);
          if (line) {
            this._handleLine(line);
          }
          nl = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) {
        this._handleLine(buffer.trim());
      }
    } catch {}
  }

  async _pumpStderr(proc) {
    let buffer = "";
    try {
      while (this._proc === proc) {
        const chunk = await proc.stderr.readString();
        if (!chunk) {
          break;
        }
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
          buffer = buffer.slice(nl + 1);
          if (line) {
            this._stderrLines.push(line);
            if (this._stderrLines.length > 30) {
              this._stderrLines.shift();
            }
          }
          nl = buffer.indexOf("\n");
        }
      }
    } catch {}
  }

  _onProcExit(proc, res) {
    if (this._proc !== proc) {
      return;
    }
    this._proc = null;
    this._initialized = false;
    this._initResult = null;
    const tail = this._stderrLines.slice(-3).join(" | ");
    const err = new Error(
      `Antigravity process exited (code ${res?.exitCode ?? "?"})${tail ? `: ${tail}` : ""}`
    );
    err.code = "AGY_EXITED";
    for (const [, pending] of this._pending) {
      pending.reject(err);
    }
    this._pending.clear();
  }

  _writeJson(obj) {
    if (!this._proc) {
      throw new Error("Antigravity process is not running.");
    }
    return this._proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _sendRequest(method, params) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject, method });
      try {
        Promise.resolve(this._writeJson({ jsonrpc: "2.0", id, method, params })).catch((err) => {
          if (this._pending.delete(id)) {
            reject(err);
          }
        });
      } catch (err) {
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _sendNotification(method, params) {
    if (!this._proc) {
      return;
    }
    try {
      this._writeJson({ jsonrpc: "2.0", method, params });
    } catch {}
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    // Response to an outbound request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this._pending.get(msg.id);
      if (!pending) {
        return;
      }
      this._pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Inbound server request (e.g., session/request_permission)
    if (msg.id !== undefined && typeof msg.method === "string") {
      this._handleServerRequest(msg);
      return;
    }

    // Inbound notification (e.g., session/update)
    if (msg.method === "session/update" && msg.params) {
      const sid = msg.params.sessionId || msg.params.session_id;
      const update = msg.params.update || msg.params;
      if (sid) {
        this._emitSessionEvent(sid, { type: "update", update });
      }
    }
  }

  _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const params = msg.params || {};
      const sid = params.sessionId || params.session_id;
      const toolCall = params.toolCall || params.tool_call || {};
      const options = params.options || [];
      const verdict = evaluateSandboxPermission(toolCall, this._procSandboxDir || this.getSandboxDir());

      let result;
      if (verdict.allowed) {
        const optionId = pickPermissionOption(options, ["allow_once", "allow_always"]);
        result = optionId
          ? { outcome: { outcome: "selected", optionId } }
          : { outcome: { outcome: "cancelled" } };
      } else {
        const optionId = pickPermissionOption(options, ["reject_once", "reject_always"]);
        result = optionId
          ? { outcome: { outcome: "selected", optionId } }
          : { outcome: { outcome: "cancelled" } };
        if (sid) {
          this._emitSessionEvent(sid, { type: "sandbox_blocked", reason: verdict.reason });
        }
      }
      try {
        this._writeJson({ jsonrpc: "2.0", id: msg.id, result });
      } catch {}
      return;
    }

    // Reject any unsupported client-side tool requests (e.g. fs/write_text_file, terminal/create)
    try {
      this._writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not supported in sandboxed Zia Chat: ${msg.method}` },
      });
    } catch {}
  }

  _emitSessionEvent(sessionId, payload) {
    const listeners = this._sessionListeners.get(sessionId);
    if (!listeners) {
      return;
    }
    for (const fn of [...listeners]) {
      try {
        fn(payload);
      } catch {}
    }
  }

  subscribeSession(sessionId, listener) {
    if (!sessionId || typeof listener !== "function") {
      return () => {};
    }
    let set = this._sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this._sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) {
        this._sessionListeners.delete(sessionId);
      }
    };
  }

  async authenticate(methodId = "oauth-personal") {
    await this.ensureStarted();
    return this._sendRequest("authenticate", { methodId });
  }

  async createSession() {
    await this.ensureStarted();
    const sandboxDir = await this.ensureSandboxDir();
    const res = await this._sendRequest("session/new", {
      cwd: sandboxDir,
      mcpServers: [],
    });
    const sessionId = res?.sessionId || res?.session_id;
    if (!sessionId) {
      throw new Error("Antigravity did not return a sessionId.");
    }
    return { sessionId, raw: res };
  }

  async sendPrompt(sessionId, promptOrBlocks) {
    await this.ensureStarted();
    const prompt = Array.isArray(promptOrBlocks)
      ? promptOrBlocks
      : [{ type: "text", text: String(promptOrBlocks || "") }];
    return this._sendRequest("session/prompt", {
      sessionId,
      prompt,
    });
  }

  cancelSession(sessionId) {
    if (!sessionId || !this._proc) {
      return;
    }
    this._sendNotification("session/cancel", { sessionId });
  }

  async shutdown() {
    const proc = this._proc;
    this._proc = null;
    this._initialized = false;
    this._initResult = null;
    for (const [, pending] of this._pending) {
      pending.reject(new Error("Antigravity client shut down."));
    }
    this._pending.clear();
    if (proc) {
      try {
        await proc.stdin.close();
      } catch {}
      try {
        await proc.kill(1000);
      } catch {}
    }
  }
}

export const ZiaAgyClient = new ZiaAgyClientImpl();
