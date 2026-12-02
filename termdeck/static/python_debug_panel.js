class PythonDebugPanel {
  constructor(app, onShowVariables, openDetails) {
    this.panel = app.$("python-debug-panel");
    this.editorArea = app.$("editor-area");
    this.sidebar = app.$("sidebar");
    this.details = app.$("python-debug-details");
    this.dockButton = app.$("python-debug-dock");
    this.onShowVariables = onShowVariables;
    this.tabs = [...this.details.querySelectorAll('[role="tab"]')];
    this.contents = this.tabs.map(tab => app.$(tab.getAttribute("aria-controls")));
    this.panel.addEventListener("keydown", event => {
      if (!event.metaKey && !event.ctrlKey && !event.altKey &&
          ["Enter", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
        event.stopPropagation();
      }
    });
    this.dockButton.onclick = () => {
      const dock = !this.docked;
      this.setDocked(dock);
      if (dock) openDetails();
    };
    this.tabs.forEach((tab, index) => {
      tab.onclick = () => this.selectTab(index);
      tab.onkeydown = event => {
        const last = this.tabs.length - 1;
        const selected = {ArrowLeft:(index + last) % this.tabs.length, ArrowRight:(index + 1) % this.tabs.length, Home:0, End:last}[event.key];
        if (selected === undefined) return;
        event.preventDefault();
        this.selectTab(selected);
        this.tabs[selected].focus();
      };
    });
    this.details.querySelectorAll("[data-edge]").forEach(handle => {
      handle.onpointerdown = event => this.startResize(event);
      handle.onpointermove = event => this.resize(event);
      handle.onlostpointercapture = () => { this.drag = null; };
    });
    this.sizeObserver = new ResizeObserver(() => this.updateBounds());
    this.sizeObserver.observe(this.editorArea);
    this.sizeObserver.observe(this.sidebar);
  }

  selectTab(index) {
    this.tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      this.contents[i].hidden = i !== index;
    });
    if (index === 0) this.onShowVariables();
  }

  setDocked(docked) {
    this.docked = docked;
    this.panel.classList.toggle("docked", docked);
    (docked ? document.body : this.editorArea).append(this.panel);
    const label = docked ? "Float debugger over the editor" : "Dock debugger over the sidebar";
    this.dockButton.title = label;
    this.dockButton.setAttribute("aria-label", label);
    this.dockButton.setAttribute("aria-pressed", String(docked));
    this.dockButton.firstElementChild.className = "codicon codicon-" + (docked ? "layout-sidebar-left-off" : "layout-sidebar-left");
    this.updateBounds();
    this.dockButton.focus();
  }

  updateBounds() {
    const editor = this.editorArea.getBoundingClientRect();
    this.panel.style.setProperty("--debug-space-height", editor.height + "px");
    if (!this.docked) return;
    const sidebar = this.sidebar.getBoundingClientRect();
    const visible = sidebar.width > 0 && sidebar.right > 0;
    const top = visible ? Math.max(0, sidebar.top) : Math.max(0, editor.top);
    const left = visible ? Math.max(0, sidebar.left) : 0;
    const width = visible ? sidebar.right - left : Math.min(innerWidth, 360);
    const height = visible ? Math.min(sidebar.bottom, innerHeight) - top : innerHeight - top;
    this.panel.style.setProperty("--debug-dock-left", left + "px");
    this.panel.style.setProperty("--debug-dock-top", top + "px");
    this.panel.style.setProperty("--debug-dock-width", Math.min(width, innerWidth - left) + "px");
    this.panel.style.setProperty("--debug-dock-height", Math.max(0, height) + "px");
  }

  startResize(event) {
    if (this.docked || event.button !== 0 || this.drag) return;
    const handle = event.currentTarget;
    const {left, top, right, bottom} = this.details.getBoundingClientRect();
    const workspace = this.editorArea.getBoundingClientRect();
    this.drag = {id:event.pointerId, edge:handle.dataset.edge, x:event.clientX, y:event.clientY,
      left, top, right, bottom, workspace, barHeight:top - this.panel.getBoundingClientRect().top};
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  resize(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const {edge, workspace, barHeight} = drag;
    let {left, top, right, bottom} = drag;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    const minWidth = Math.min(270, right - left);
    const minHeight = Math.min(160, bottom - top);
    if (edge.includes("w")) left = Math.max(workspace.left + 6, Math.min(right - minWidth, left + dx));
    if (edge.includes("e")) right = Math.min(workspace.right - 6, Math.max(left + minWidth, right + dx));
    if (edge.includes("n")) top = Math.max(workspace.top + barHeight + 6, Math.min(bottom - minHeight, top + dy));
    if (edge.includes("s")) bottom = Math.min(workspace.bottom - 6, Math.max(top + minHeight, bottom + dy));
    this.panel.style.setProperty("--debug-float-left", left - workspace.left + "px");
    this.panel.style.setProperty("--debug-float-top", top - workspace.top - barHeight + "px");
    this.panel.style.setProperty("--debug-width", right - left + "px");
    this.panel.style.setProperty("--debug-height", bottom - top + "px");
    this.panel.classList.add("resized");
  }
}
