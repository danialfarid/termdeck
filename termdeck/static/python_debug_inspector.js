class PythonDebugInspector {
  static VALUE_PREVIEW_LENGTH = 88;

  constructor(host, stack, request, showFrame, status, isWorkspaceFrame) {
    this.host = host;
    this.request = request;
    this.showFrame = showFrame;
    this.status = status;
    this.isWorkspaceFrame = isWorkspaceFrame;
    this.watches = [];
    this.version = 0;
    this.frameVersion = 0;
    this.watchVersion = 0;
    this.threadId = null;
    this.frame = null;

    const make = (tag, text) => {
      const el = document.createElement(tag);
      if (text != null) el.textContent = text;
      return el;
    };
    this.make = make;
    this.threads = make("select");
    this.threads.setAttribute("aria-label", "Thread");
    this.frames = make("select");
    this.frames.setAttribute("aria-label", "Stack frame");
    this.scopes = make("div");
    this.watchList = make("div");
    this.expression = make("input");
    this.expression.placeholder = "Python expression";
    this.expression.setAttribute("aria-label", "Python expression");
    this.evaluateButton = make("button", "Evaluate");
    this.watchButton = make("button", "Add watch");
    this.result = make("div");
    const row = make("div");
    row.className = "td-debug-evaluation";
    row.append(this.expression, this.evaluateButton, this.watchButton);
    const section = (label, open, ...children) => {
      const details = make("details");
      details.className = "td-debug-section";
      details.open = open;
      details.append(this.disclosureSummary(label), ...children);
      return details;
    };
    stack.replaceChildren(section("Threads", true, this.threads), section("Stack frames", true, this.frames));
    host.replaceChildren(section("Variables", true, this.scopes),
      section("Watches and evaluation", true, row, this.watchList, this.result));
    this.threads.onchange = () => void this.selectThread(Number(this.threads.value));
    this.frames.onchange = () => void this.selectFrame(this.stack.find(f => String(f.id) === this.frames.value));
    this.evaluateButton.onclick = () => void this.evaluate();
    this.expression.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); void this.evaluate(); } };
    this.watchButton.onclick = () => {
      const expression = this.expression.value.trim();
      if (!expression || !this.frame) return;
      this.watches.push({expression});
      this.expression.value = "";
      void this.refreshWatches(this.frameVersion);
    };
    this.running();
  }

  error(error) { this.status(error?.message || String(error)); }

  icon(name) {
    const icon = this.make("span");
    icon.className = "codicon codicon-" + name;
    icon.setAttribute("aria-hidden", "true");
    return icon;
  }

  disclosureSummary(label) {
    const summary = this.make("summary");
    summary.className = "td-debug-disclosure";
    summary.append(this.icon("chevron-right"), this.make("span", label));
    return summary;
  }

  clearFrame() {
    this.frame = null;
    this.frameScopes = null;
    this.frameVariables = null;
  }

  running() {
    ++this.version;
    ++this.frameVersion;
    this.threadId = null;
    this.clearFrame();
    this.stack = [];
    this.threads.replaceChildren();
    this.frames.replaceChildren();
    this.scopes.replaceChildren();
    this.result.textContent = "";
    this.threads.disabled = this.frames.disabled = true;
    this.expression.disabled = this.evaluateButton.disabled = this.watchButton.disabled = true;
    this.renderWatches();
  }

  async stopped(threadId) {
    this.running();
    const version = this.version;
    try {
      const body = await this.request("threads", {});
      if (version !== this.version) return;
      const threads = body.threads || [];
      for (const thread of threads) {
        const option = this.make("option", thread.name || `Thread ${thread.id}`);
        option.value = thread.id;
        this.threads.append(option);
      }
      const selected = threads.find(t => t.id === threadId) || threads[0];
      if (!selected) return;
      this.threads.disabled = false;
      this.threads.value = String(selected.id);
      await this.selectThread(selected.id);
    } catch (error) { if (version === this.version) this.error(error); }
  }

  async selectThread(threadId) {
    const version = ++this.version;
    ++this.frameVersion;
    this.threadId = threadId;
    this.clearFrame();
    this.stack = [];
    this.frames.replaceChildren();
    this.scopes.replaceChildren();
    this.result.textContent = "";
    this.frames.disabled = this.expression.disabled = this.evaluateButton.disabled = this.watchButton.disabled = true;
    this.renderWatches();
    try {
      const body = await this.request("stackTrace", {threadId});
      if (version !== this.version) return;
      this.stack = body.stackFrames || [];
      for (const frame of this.stack) {
        const location = frame.source?.name || frame.source?.path || "";
        const option = this.make("option", `${frame.name}${location ? ` — ${location}:${frame.line}` : ""}`);
        option.value = frame.id;
        this.frames.append(option);
      }
      if (!this.stack.length) return;
      this.frames.disabled = false;
      await this.selectFrame(this.stack.find(this.isWorkspaceFrame) || this.stack[0]);
    } catch (error) { if (version === this.version) this.error(error); }
  }

  async selectFrame(frame) {
    if (!frame) return;
    const version = ++this.frameVersion;
    this.frame = frame;
    this.frameVariables = new Map();
    this.frameScopes = this.request("scopes", {frameId: frame.id}).then(body => body.scopes || []);
    this.frames.value = String(frame.id);
    this.scopes.replaceChildren();
    this.result.textContent = "";
    this.expression.disabled = this.evaluateButton.disabled = this.watchButton.disabled = false;
    this.renderWatches();
    Promise.resolve().then(() => this.showFrame(frame)).catch(error => {
      if (version === this.frameVersion) this.error(error);
    });
    void this.refreshWatches(version);
    try {
      const scopes = await this.frameScopes;
      if (version !== this.frameVersion) return;
      for (const scope of scopes) {
        const tree = this.tree(scope.name, scope.variablesReference, version);
        if (scope.presentationHint === "locals" || scope.name === "Locals") tree.classList.add("td-debug-locals");
        this.scopes.append(tree);
      }
      this.expandLocalsIfVisible();
    } catch (error) { if (version === this.frameVersion) this.error(error); }
  }

  expandLocalsIfVisible() {
    if (this.host.closest("[hidden]")) return;
    const locals = this.scopes.querySelector("details.td-debug-locals");
    if (!locals || locals.dataset.openedByDefault) return;
    locals.dataset.openedByDefault = "true";
    locals.open = true;
  }

  async findFrameVariable(name, token) {
    if (!this.frame) return null;
    const version = this.frameVersion;
    const cache = this.frameVariables;
    const scopes = await this.frameScopes;
    for (const {variablesReference, expensive} of scopes) {
      if (version !== this.frameVersion || token.isCancellationRequested) return null;
      if (!variablesReference || expensive) continue;
      if (!cache.has(variablesReference)) {
        const variables = this.request("variables", {variablesReference}).then(body => body.variables || []);
        cache.set(variablesReference, variables);
        variables.catch(() => cache.delete(variablesReference));
      }
      const variables = await cache.get(variablesReference);
      if (version !== this.frameVersion || token.isCancellationRequested) return null;
      const variable = variables.find(item => item.name === name);
      if (variable) return variable;
    }
    return null;
  }

  tree(label, reference, version) {
    if (!reference) return this.make("div", label);
    const details = this.make("details");
    const children = this.make("div");
    children.className = "td-debug-children";
    details.append(this.disclosureSummary(label), children);
    details.ontoggle = () => { if (details.open) void this.loadChildren(children, reference, version); };
    return details;
  }

  async loadChildren(container, reference, version) {
    if (container.dataset.loaded || version !== this.frameVersion) return;
    container.dataset.loaded = "loading";
    try {
      const body = await this.request("variables", {variablesReference: reference});
      if (version !== this.frameVersion) return;
      for (const {name, value, type, variablesReference} of body.variables || []) {
        container.append(this.valueEntry(name, value, type, variablesReference, version));
      }
      container.dataset.loaded = "yes";
    } catch (error) {
      delete container.dataset.loaded;
      if (version === this.frameVersion) this.error(error);
    }
  }

  valueEntry(name, value, type, reference, version) {
    const entry = this.make("div");
    entry.className = "td-debug-entry";
    const row = this.make("div");
    row.className = "td-debug-value-row";
    entry.append(row);
    const firstCell = this.make(reference ? "button" : "span");
    firstCell.className = "td-debug-expand-value";
    row.append(firstCell);
    const label = this.make("code", name);
    label.className = "td-debug-var-name";
    const text = String(value ?? "");
    const firstLine = text.split(/\r\n?|\n/, 1)[0];
    const limit = PythonDebugInspector.VALUE_PREVIEW_LENGTH;
    const truncated = firstLine.length < text.length || firstLine.length > limit;
    const preview = this.make("code", truncated ? firstLine.slice(0, limit) + "…" : text);
    preview.className = "td-debug-var-value";
    preview.classList.toggle("truncated", truncated);
    if (type) preview.title = type;
    row.append(label, preview);
    if (truncated) {
      const full = this.make("pre");
      full.className = "td-debug-full-value";
      full.hidden = true;
      entry.append(full);
      const toggle = this.make("button", "More");
      toggle.className = "td-debug-more-value";
      toggle.setAttribute("aria-label", "Show full value for " + name);
      toggle.setAttribute("aria-expanded", "false");
      toggle.onclick = () => {
        full.hidden = !full.hidden;
        if (!full.hidden && !full.textContent) full.textContent = text;
        toggle.textContent = full.hidden ? "More" : "Less";
        toggle.setAttribute("aria-label", (full.hidden ? "Show" : "Hide") + " full value for " + name);
        toggle.setAttribute("aria-expanded", String(!full.hidden));
      };
      row.append(toggle);
    }
    if (reference) {
      const children = this.make("div");
      children.className = "td-debug-children";
      children.hidden = true;
      entry.append(children);
      firstCell.append(this.icon("chevron-right"));
      firstCell.setAttribute("aria-label", "Expand " + name);
      firstCell.setAttribute("aria-expanded", "false");
      firstCell.onclick = () => {
        children.hidden = !children.hidden;
        firstCell.setAttribute("aria-label", (children.hidden ? "Expand " : "Collapse ") + name);
        firstCell.setAttribute("aria-expanded", String(!children.hidden));
        if (!children.hidden) void this.loadChildren(children, reference, version);
      };
    }
    return entry;
  }

  async evaluate() {
    const expression = this.expression.value.trim();
    if (!expression || !this.frame) return;
    const version = this.frameVersion;
    try {
      const body = await this.request("evaluate", {expression, frameId: this.frame.id, context: "repl"});
      if (version !== this.frameVersion) return;
      this.frameVariables.clear();
      this.result.replaceChildren(this.valueEntry("Result", body.result, body.type, body.variablesReference, version));
    } catch (error) { if (version === this.frameVersion) this.error(error); }
  }

  renderWatches() {
    this.watchList.replaceChildren();
    for (const watch of this.watches) {
      const row = this.make("div");
      row.className = "td-debug-watch-row";
      const remove = this.make("button");
      remove.append(this.icon("close"));
      remove.setAttribute("aria-label", `Remove watch ${watch.expression}`);
      remove.onclick = () => {
        this.watches = this.watches.filter(item => item !== watch);
        this.renderWatches();
      };
      row.append(this.valueEntry(watch.expression, this.frame ? (watch.value ?? "…") : "—",
        this.frame ? watch.type : null, this.frame ? watch.reference : 0, this.frameVersion), remove);
      this.watchList.append(row);
    }
  }

  async refreshWatches(version) {
    const frameId = this.frame?.id;
    if (frameId == null) return;
    const watchVersion = ++this.watchVersion;
    for (const watch of this.watches) { watch.value = undefined; watch.reference = 0; watch.type = null; }
    this.renderWatches();
    await Promise.all(this.watches.map(async watch => {
      try {
        const body = await this.request("evaluate", {expression: watch.expression, frameId, context: "watch"});
        if (version !== this.frameVersion || watchVersion !== this.watchVersion || !this.watches.includes(watch)) return;
        watch.value = body.result;
        watch.reference = body.variablesReference;
        watch.type = body.type;
      } catch (error) {
        if (version !== this.frameVersion || watchVersion !== this.watchVersion || !this.watches.includes(watch)) return;
        watch.value = error?.message || String(error);
      }
      this.renderWatches();
    }));
  }
}
