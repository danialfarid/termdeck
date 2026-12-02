class PythonDebugUI {
  static BREAKPOINT_STORAGE_KEY = "termdeck.python-debug-breakpoints";
  static ACTIVE_RUN_KEY = "termdeck.python-debug-active-run";
  static OPEN_RUNS_KEY = "termdeck.python-debug-open-runs";
  static RECENT_RUNS_KEY = "termdeck.python-debug-recent-runs";
  static RECENT_RUN_LIMIT = 12;

  constructor(app) {
    this.app = app;
    this.editor = app.editor;
    this.points = this.loadBreakpoints();
    this.pending = new Map();
    this.sequence = 0;
    this.panel = app.$("python-debug-panel");
    this.button = app.$("python-debug-start");
    this.location = app.$("python-debug-location");
    this.location.onclick = () => this.revealFrame(this.frame).catch(error => this.showWarning(error.message));
    this.output = app.$("python-debug-console").querySelector("pre");
    const hover = monaco.languages.registerHoverProvider("python", {
      provideHover: (model, position, token) => this.provideVariableHover(model, position, token)
    });
    this.editor.onDidDispose(() => hover.dispose());
    this.decorations = this.editor.createDecorationsCollection();
    this.editor.onDidChangeModel(() => {
      this.paint();
      if (!this.editor.getModel() || this.triedRestore || app.readOnlyMode) return;
      this.triedRestore = true;
      const active = this.readStorage(sessionStorage, PythonDebugUI.ACTIVE_RUN_KEY, null);
      if (active && !this.socket) this.connect(active, true);
    });
    this.editor.onMouseDown(e => {
      if (app.readOnlyMode || !this.pythonPath() || e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS) return;
      if (e.event.leftButton && !e.event.ctrlKey && !e.event.metaKey && !e.event.altKey &&
          !e.event.shiftKey && e.target.position) void this.breakpoint(e.target.position.lineNumber, false);
    });
    window.addEventListener("contextmenu", e => {
      if (app.readOnlyMode || !this.pythonPath() || !this.editor.getDomNode().contains(e.target)) return;
      const target = this.editor.getTargetAtClientPoint(e.clientX, e.clientY);
      const {GUTTER_GLYPH_MARGIN, GUTTER_LINE_NUMBERS, GUTTER_LINE_DECORATIONS} = monaco.editor.MouseTargetType;
      if (![GUTTER_GLYPH_MARGIN, GUTTER_LINE_NUMBERS, GUTTER_LINE_DECORATIONS].includes(target?.type) || !target.position) return;
      app.openFileEditorContextMenu(e, target.position);
    }, true);
    this.button.onclick = () => void this.start();
    this.panel.querySelectorAll("[data-action]").forEach(b => b.onclick = () => this.action(b.dataset.action));
    const details = app.$("python-debug-toggle-details");
    const warning = app.$("python-debug-warning");
    details.onclick = () => this.togglePopover(details);
    warning.onclick = () => this.togglePopover(warning);
    this.detailsLayout = new PythonDebugPanel(app, () => this.inspector?.expandLocalsIfVisible(),
      () => { this.setPopoverOpen(warning, false); this.setPopoverOpen(details, true); });
    window.addEventListener("keydown", e => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing || app.readOnlyMode ||
          document.querySelector("dialog[open],.td-modal-backdrop")) return;
      const fileViewFocused = this.editor.hasTextFocus() ||
        (e.target === document.body && app.activeFileKey != null && this.editor.getDomNode().offsetHeight > 0);
      if (!fileViewFocused && e.target !== this.button && !this.panel.contains(e.target)) return;
      const action = {Digit1:"continue", Digit2:"breakpoint", Digit3:"next", Digit4:"stepIn",
        Digit5:"stepOut", Digit6:"pause", Digit7:"stop"}[e.code];
      if (!action || (!this.socket && (!["continue","breakpoint"].includes(action) || !this.pythonPath() || app.activeFileKey == null))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (action === "breakpoint" && this.pythonPath()) void this.breakpoint(this.editor.getPosition().lineNumber, false);
      else if (action === "continue" && (!this.socket || this.finished)) void this.start();
      else this.action(action);
    }, true);
    this.paint();
  }

  pythonPath() {
    const path = this.editor.getModel()?.uri.fsPath;
    return path?.endsWith(".py") ? path : null;
  }

  async provideVariableHover(model, position, token) {
    const frame = this.frame;
    if (!this.thread || !frame || this.editor.getModel() !== model || frame.source?.path !== model.uri.fsPath) return null;
    const word = model.getWordAtPosition(position);
    if (!word || model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1).trimEnd().endsWith(".")) return null;
    try {
      const variable = await this.inspector.findFrameVariable(word.word, token);
      if (!variable || this.frame !== frame || token.isCancellationRequested || this.editor.getModel() !== model) return null;
      const value = String(variable.value);
      const preview = value.length > 320 ? value.slice(0, 320) + "…" : value;
      const code = (word.word + " = " + preview).split(/\r?\n/).map(line => "    " + line).join("\n");
      return {range:new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
        contents:[{value:"Debug value\n\n" + code}]};
    } catch {
      return null;
    }
  }

  setPopoverOpen(button, open) {
    this.app.$(button.getAttribute("aria-controls")).hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open && button.id === "python-debug-toggle-details") this.inspector?.expandLocalsIfVisible();
  }

  togglePopover(button) {
    const open = button.getAttribute("aria-expanded") !== "true";
    const other = this.app.$(button.id === "python-debug-warning" ? "python-debug-toggle-details" : "python-debug-warning");
    this.setPopoverOpen(other, false);
    this.setPopoverOpen(button, open);
  }

  readStorage(storage, key, fallback) {
    try {
      return JSON.parse(storage.getItem(key)) ?? fallback;
    } catch (error) {
      console.warn("Could not read debugger storage", error);
      return fallback;
    }
  }

  writeStorage(storage, key, value) {
    try {
      if (value == null) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(value));
    } catch (error) {
      this.showWarning("Browser storage unavailable; changes may not survive refresh.");
      console.warn("Could not write debugger storage", error);
    }
  }

  recentRuns() {
    const runs = this.readStorage(localStorage, PythonDebugUI.RECENT_RUNS_KEY, []);
    return Array.isArray(runs) ? runs : [];
  }

  openRuns() {
    const runs = this.readStorage(localStorage, PythonDebugUI.OPEN_RUNS_KEY, []);
    return Array.isArray(runs) ? runs : [];
  }

  rememberOpenRun(active, remove = false) {
    const runs = this.openRuns().filter(run => run.id !== active.id);
    this.writeStorage(localStorage, PythonDebugUI.OPEN_RUNS_KEY,
      remove ? runs : [active, ...runs].slice(0, PythonDebugUI.RECENT_RUN_LIMIT));
  }

  rememberRun(config) {
    const key = JSON.stringify(config);
    const recent = this.recentRuns().filter(entry => JSON.stringify(entry) !== key);
    this.writeStorage(localStorage, PythonDebugUI.RECENT_RUNS_KEY, [config, ...recent].slice(0, PythonDebugUI.RECENT_RUN_LIMIT));
  }

  runLabel(config) {
    const target = config.host || "Local";
    return target + " · " + (config.command || "Attach on port " + config.port);
  }

  loadBreakpoints() {
    const points = new Map();
    try {
      const saved = JSON.parse(localStorage.getItem(PythonDebugUI.BREAKPOINT_STORAGE_KEY) || "[]");
      if (!Array.isArray(saved)) return points;
      for (const record of saved) {
        if (!Array.isArray(record)) continue;
        const [path, line, condition] = record;
        if (typeof path !== "string" || !Number.isSafeInteger(line) || line < 1 || typeof condition !== "string") continue;
        if (!points.has(path)) points.set(path, new Map());
        points.get(path).set(line, condition);
      }
    } catch (error) {
      console.warn("Could not load Python breakpoints", error);
    }
    return points;
  }

  saveBreakpoint(path, line, condition) {
    const points = this.loadBreakpoints();
    const lines = points.get(path) || new Map();
    if (condition === undefined) lines.delete(line);
    else lines.set(line, condition);
    points.set(path, lines);
    const records = [...points].flatMap(([file, entries]) => [...entries].map(([number, expr]) => [file, number, expr]));
    try {
      localStorage.setItem(PythonDebugUI.BREAKPOINT_STORAGE_KEY, JSON.stringify(records));
    } catch (error) {
      this.app.$("stat-text").textContent = "Breakpoint set for this tab only: browser storage unavailable.";
      console.warn("Could not save Python breakpoints", error);
    }
  }

  paint() {
    const path = this.pythonPath();
    this.button.hidden = !path || this.app.readOnlyMode;
    const lines = this.points.get(path) || new Map();
    const decorations = [...lines.keys()].filter(line => line <= this.editor.getModel().getLineCount()).map(line => ({range:new monaco.Range(line,1,line,1),
      options:{lineNumberClassName:"td-debug-breakpoint-number"}}));
    if (path && this.frame?.source?.path === path && this.frame.line <= this.editor.getModel().getLineCount()) {
      decorations.push({range:new monaco.Range(this.frame.line,1,this.frame.line,1),
        options:{isWholeLine:true,className:"td-debug-execution",lineNumberClassName:"td-debug-execution-number"}});
    }
    this.decorations.set(decorations);
  }

  addBreakpointMenuItems(menu, line) {
    const path = this.pythonPath();
    if (!path || !line || this.app.readOnlyMode) return;
    const hasBreakpoint = this.points.get(path)?.has(line);
    this.app.addContextItem(menu, hasBreakpoint ? "Remove breakpoint" : "Add breakpoint",
      () => void this.breakpoint(line, false), "debug-breakpoint");
    this.app.addContextItem(menu, hasBreakpoint ? "Edit breakpoint condition…" : "Add conditional breakpoint…",
      () => void this.breakpoint(line, true), "debug-breakpoint-conditional");
  }

  async breakpoint(line, conditional) {
    const path = this.pythonPath();
    if (!path) return;
    const lines = this.points.get(path) || new Map();
    if (conditional) {
      const expr = await uiPrompt("Break on line " + line + " when this Python expression is true (empty = always)", lines.get(line) || "");
      if (expr == null) return;
      lines.set(line, expr.trim());
    } else if (lines.has(line)) lines.delete(line);
    else lines.set(line, "");
    if (lines.size) this.points.set(path, lines);
    else this.points.delete(path);
    this.saveBreakpoint(path, line, lines.get(line));
    this.paint();
    if (this.configured) this.syncBreakpoints(path).catch(error => this.showWarning(error.message));
  }

  breakpointArguments(path) {
    const breakpoints = Array.from(this.points.get(path) || [], ([line,condition]) => condition ? {line,condition} : {line});
    const source = this.remote ? this.remote.remoteRoot + path.slice(this.root.length) : path;
    return {source:{path:source},breakpoints};
  }

  async syncBreakpoints(path) {
    if (this.remote && !path.startsWith(this.root + "/")) return;
    const result = await this.request("setBreakpoints", this.breakpointArguments(path));
    const refused = result.breakpoints?.find(b => !b.verified && b.message);
    if (refused) this.showWarning(refused.message);
  }

  async start() {
    if (this.starting || this.closing || this.app.readOnlyMode || (this.socket && !this.finished)) return;
    const entry = this.app.openFiles.get(this.app.activeFileKey);
    const path = this.pythonPath();
    if (!path || !entry) return;
    if (this.finished) this.dismissRun();
    else if (this.activeRun) { this.connect(this.activeRun, true); return; }
    this.starting = true;
    try {
      const recent = this.recentRuns().filter(config => config.root === entry.root);
      const open = this.openRuns().filter(run => run.config.root === entry.root);
      const mode = await uiSelect("Start a new run or relaunch a recent one for this workspace.", [
        {value:"local",label:"Launch locally"},
        {value:"ssh-launch",label:"Launch on SSH host"},
        {value:"ssh-attach",label:"Attach to debugpy on SSH host"},
        ...open.map((run, index) => ({value:"open:" + index,label:"Reconnect · " + this.runLabel(run.config)})),
        ...recent.map((config, index) => ({value:"recent:" + index,label:"Recent · " + this.runLabel(config),
          description:config.remoteRoot || config.root}))
      ], {title:"Python debugger"});
      if (!mode) return;
      if (mode.startsWith("open:")) {
        this.connect(open[Number(mode.slice(5))], true);
        return;
      }
      if (mode.startsWith("recent:")) {
        const config = recent[Number(mode.slice(7))];
        if (config && await uiConfirm(this.runLabel(config), {title:"Relaunch Python debug run?",confirmLabel:"Relaunch"})) {
          await this.launch(config);
        }
        return;
      }
      let remote = null;
      let command;
      let target = path;
      let interpreter = "python";
      if (mode !== "local") {
        const host = (await uiPrompt("SSH host (verified key and noninteractive login required)", this.lastRemote?.host || ""))?.trim();
        if (!host) return;
        const remoteRoot = (await uiPrompt("Absolute path of the matching checkout on " + host + " (files are not synced)",
          this.lastRemote?.host === host && this.root === entry.root ? this.lastRemote.remoteRoot : entry.root))?.trim().replace(/\/+$/, "");
        if (!remoteRoot) return;
        if (!remoteRoot.startsWith("/") || !path.startsWith(entry.root + "/")) throw new Error("Select a Python file inside the local workspace and enter an absolute remote checkout path.");
        remote = {mode,host,remoteRoot};
        target = remoteRoot + path.slice(entry.root.length);
        interpreter = ".venv/bin/python";
      }
      if (mode === "ssh-attach") {
        const port = await uiPrompt("Remote loopback port. First run on " + remote.host + ":\n" +
          ".venv/bin/python -m debugpy --listen 127.0.0.1:5678 --wait-for-client your_script.py [args]", "5678");
        if (!port?.trim()) return;
        remote.port = port.trim();
      } else {
        command = await uiPrompt("Debug command on " + (remote?.host || "this machine") + " in " + (remote?.remoteRoot || entry.root),
          interpreter + " '" + target.replaceAll("'", "'\\''") + "'");
        if (!command?.trim()) return;
      }
      await this.launch({root:entry.root, ...(command ? {command} : {}), ...remote});
    } catch (error) { await uiAlert(error.message); }
    finally { this.starting = false; }
  }

  async launch(config) {
    if (!config.host && !await this.app.saveOpenFilesForLsp(config.root)) throw new Error("Could not save workspace edits; debug run not started.");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    this.connect({id,config}, false);
  }

  async restart() {
    const config = this.lastRunConfig;
    if (!config || !this.finished || this.starting || this.closing || this.app.readOnlyMode) return;
    this.starting = true;
    this.updateButtons();
    try {
      if (config.mode === "ssh-attach" && !await uiConfirm(
        "Start debugpy on " + config.host + " first. TermDeck will reconnect to port " + config.port + ".",
        {title:"Retry remote attach?",confirmLabel:"Retry attach"})) return;
      this.dismissRun();
      await this.launch(config);
    } catch (error) {
      this.panel.hidden = false;
      this.showWarning(error.message);
    } finally {
      this.starting = false;
      this.updateButtons();
    }
  }

  connect(active, resume) {
    const {id, config} = active;
    if (!id || !config?.root) return;
    this.inspector ??= new PythonDebugInspector(this.app.$("python-debug-inspector"), this.app.$("python-debug-stack"),
      (name,args) => this.request(name,args), frame => this.showFrame(frame), message => this.showWarning(message),
      frame => this.workspaceFramePath(frame) !== null);
    const remote = config.host ? config : null;
    if (this.root !== config.root || this.remote?.host !== remote?.host || this.remote?.remoteRoot !== remote?.remoteRoot) {
        this.inspector.watches = [];
        this.inspector.running();
    }
    this.activeRun = active;
    this.lastRunConfig = config;
    this.root = config.root;
    this.remote = remote;
    this.finished = false;
    this.exitCode = null;
    this.closing = false;
    if (remote) this.lastRemote = remote;
    this.panel.hidden = false;
    this.output.textContent = "";
    const warning = this.app.$("python-debug-warning");
    warning.hidden = true;
    this.setPopoverOpen(warning, false);
    this.setPopoverOpen(this.app.$("python-debug-toggle-details"), false);
    this.writeStorage(sessionStorage, PythonDebugUI.ACTIVE_RUN_KEY, active);
    this.status(resume ? "Reconnecting…" : "Starting…");
    const socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws/python-debug" + (remote ? "/ssh/session" : ""));
    this.socket = socket;
    this.updateButtons();
    socket.onopen = () => {
      const breakpoints = [...this.points.keys()].filter(path => path.startsWith(this.root + "/")).map(path => this.breakpointArguments(path));
      socket.send(JSON.stringify(resume ? {runId:id,resume:true} : {...config,runId:id,breakpoints}));
    };
    socket.onmessage = e => {
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
      this.packet(JSON.parse(e.data)).catch(error => {
        if (socket === this.socket && socket.readyState === WebSocket.OPEN) this.showWarning(error.message);
      });
    };
    socket.onclose = () => {
      if (socket !== this.socket) return;
      for (const pending of this.pending.values()) pending.reject(new Error("Debugger disconnected"));
      this.pending.clear();
      this.socket = null;
      this.configured = false;
      this.closing = false;
      this.clearStop();
      if (this.activeRun && !this.finished && this.app.$("python-debug-warning").hidden) {
        this.showWarning("Viewer disconnected. Click the bug icon to reconnect; the run was not stopped.");
      }
      this.updateButtons();
    };
  }

  request(command, args = {}) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Debugger is not connected"));
    const seq = ++this.sequence;
    this.socket.send(JSON.stringify({seq, type:"request", command, arguments:args}));
    return new Promise((resolve,reject) => this.pending.set(seq,{resolve,reject}));
  }

  async packet(p) {
    if (p.connectionWarning) {
      this.showWarning(p.connectionWarning);
      this.socket?.close();
      return;
    }
    if (p.error) {
      this.status("Debugger error");
      this.showWarning(p.error);
      if (p.unavailable) {
        this.rememberOpenRun(this.activeRun, true);
        this.activeRun = null;
        this.writeStorage(sessionStorage, PythonDebugUI.ACTIVE_RUN_KEY, null);
      }
      if (p.failed || p.unavailable) this.finishRun("Debugger error");
      return;
    }
    if (p.snapshot) {
      if (!p.finished) this.rememberOpenRun(this.activeRun);
      if (p.ready) this.rememberRun(this.activeRun.config);
      this.output.textContent = p.output;
      this.configured = p.ready && !p.finished;
      this.finished = p.finished;
      this.exitCode = p.exitCode;
      if (p.warning) this.showWarning(p.warning);
      if (p.finished) this.finishRun(p.warning ? "Debugger disconnected" : undefined);
      else if (p.stopped) await this.showStopped(p.stopped);
      else this.status(p.ready ? "Running" : "Starting…");
      this.updateButtons();
      return;
    }
    if (p.type === "response") {
      const pending = this.pending.get(p.request_seq);
      this.pending.delete(p.request_seq);
      if (p.success) pending?.resolve(p.body || {});
      else pending?.reject(new Error(p.message || "Debugger request failed"));
      return;
    }
    const b = p.body || {};
    if (p.event === "ready") {
      this.configured = true;
      this.rememberRun(this.activeRun.config);
      this.status("Running");
      this.updateButtons();
    } else if (p.event === "stopped") {
      await this.showStopped(b);
    } else if (p.event === "continued") {
      this.clearStop();
      this.status("Running");
    } else if (p.event === "output" && ["stdout","stderr","console"].includes(b.category)) {
      this.output.textContent = (this.output.textContent + b.output).slice(-32768);
      this.output.scrollTop = this.output.scrollHeight;
    } else if (p.event === "exited") this.exitCode = b.exitCode;
    else if (p.event === "terminated") this.finishRun();
    else if (p.event === "runClosed") this.dismissRun();
  }

  async showStopped(stop) {
    this.clearStop();
    this.thread = stop.threadId;
    this.status("Paused · " + stop.reason);
    this.updateButtons();
    await this.inspector.stopped(stop.threadId);
  }

  finishRun(status) {
    this.finished = true;
    this.configured = false;
    if (this.activeRun) this.rememberOpenRun(this.activeRun, true);
    this.clearStop();
    this.status(status ?? ("Finished" + (this.exitCode == null ? "" : " · exit " + this.exitCode)));
    this.updateButtons();
  }

  dismissRun() {
    if (this.activeRun) this.rememberOpenRun(this.activeRun, true);
    this.activeRun = null;
    this.writeStorage(sessionStorage, PythonDebugUI.ACTIVE_RUN_KEY, null);
    this.panel.hidden = true;
    this.socket?.close();
  }

  clearStop() {
    if (this.frame) this.hideVariableHover();
    this.thread = null;
    this.frame = null;
    this.location.hidden = true;
    this.inspector.running();
    this.paint();
    this.updateButtons();
  }

  workspaceFramePath(frame) {
    const root = this.root.replace(/\/+$/, "");
    const sourceRoot = this.remote ? this.remote.remoteRoot : root;
    const path = frame?.source?.path;
    if (!path?.startsWith(sourceRoot + "/") || !Number.isInteger(frame.line) || frame.line < 1) return null;
    const suffix = path.slice(sourceRoot.length);
    return suffix.split("/").includes("..") ? null : root + suffix;
  }

  async showFrame(frame) {
    if (this.inspector.frame !== frame) return;
    if (this.frame) this.hideVariableHover();
    const path = this.workspaceFramePath(frame);
    this.frame = path ? {...frame, source:{...frame.source, path}} : null;
    this.thread = this.inspector.threadId ?? this.thread;
    const name = (path || frame.source?.path || frame.source?.name || frame.name || "Paused").split("/").pop();
    const label = frame.line > 0 ? name + ":" + frame.line : name;
    this.location.lastElementChild.textContent = label;
    this.location.title = path ? path + ":" + frame.line + " · Jump to frame" : "Frame has no source in this workspace";
    this.location.disabled = !path;
    this.location.hidden = false;
    this.updateButtons();
    this.paint();
    if (this.frame) await this.revealFrame(this.frame);
  }

  async revealFrame(frame) {
    if (!frame) return;
    const path = frame.source.path;
    const isShowingFile = () => this.app.activeFileKey != null &&
      this.app.openFiles.get(this.app.activeFileKey)?.model === this.editor.getModel() &&
      this.editor.getModel()?.uri.fsPath === path && !this.app.$("editor-area").classList.contains("hidden");
    if (!isShowingFile()) {
      const relativePath = path.slice(this.root.replace(/\/+$/, "").length + 1);
      await this.app.openFile(this.root, relativePath, frame.line, null, {preview:true, revealInTree:false});
    }
    if (this.frame !== frame) return;
    if (!isShowingFile() || frame.line > this.editor.getModel().getLineCount()) {
      this.showWarning("Could not show " + path + ":" + frame.line + " in this checkout. Check that the source matches the debug target.");
      return;
    }
    const column = Math.max(1, this.editor.getModel().getLineFirstNonWhitespaceColumn(frame.line));
    this.editor.setPosition({lineNumber:frame.line, column});
    this.editor.revealLineInCenter(frame.line, monaco.editor.ScrollType.Immediate);
    this.paint();
  }

  hideVariableHover() {
    this.editor.getContribution("editor.contrib.contentHover")?._hideWidgets?.();
  }

  updateButtons() {
    for (const button of this.panel.querySelectorAll("[data-action]")) {
      const action = button.dataset.action;
      if (action === "restart") {
        const label = this.lastRunConfig?.mode === "ssh-attach" ? "Retry attach" : "Restart debug run";
        button.hidden = !this.finished || !this.lastRunConfig;
        button.disabled = this.starting || this.closing;
        button.title = label;
        button.setAttribute("aria-label", label);
        continue;
      }
      button.disabled = action === "stop" ? this.closing : !this.configured || (action === "pause" ? !!this.thread : !this.thread);
      if (action === "stop") {
        const label = !this.socket || this.finished ? "Close" : this.remote?.mode === "ssh-attach" ? "Detach" : "Stop";
        button.title = this.socket ? label + " · Alt+7" : label;
        button.setAttribute("aria-label", label);
        button.firstElementChild.className = "codicon codicon-" + {Close:"close", Detach:"debug-disconnect", Stop:"debug-stop"}[label];
      }
    }
  }

  async action(action) {
    if (action === "restart") { await this.restart(); return; }
    if (action === "stop") {
      if (this.finished) { this.dismissRun(); return; }
      if (this.socket?.readyState === WebSocket.OPEN && !this.closing) {
        this.closing = true;
        this.updateButtons();
        this.socket.send(JSON.stringify({closeRun:true}));
      } else if (!this.socket) this.showWarning("Reconnect from the bug icon before closing this run.");
      return;
    }
    if (!this.configured) return;
    try {
      let threadId = this.thread && (this.inspector.threadId || this.thread);
      if (action === "pause" && !threadId) threadId = (await this.request("threads")).threads[0]?.id;
      if (threadId) await this.request(action, {threadId});
    } catch (error) { this.showWarning(error.message); }
  }

  status(text) { this.app.$("python-debug-status").textContent = (this.remote ? this.remote.host + " · " : "") + text; }

  showWarning(message) {
    this.app.$("python-debug-error").textContent = (this.remote ? this.remote.host + " · " : "") + message;
    this.app.$("python-debug-warning").hidden = false;
  }
}
