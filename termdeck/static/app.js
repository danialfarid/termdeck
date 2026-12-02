// Status/title/processing changes arrive through /ws/status. This slower
// fallback only reconciles session-list metadata such as created/closed tabs.
// In-app dialogs (dialogs.js) stand in for window.confirm / alert / prompt: the native ones block the
// event loop, cannot be styled or positioned, and can be permanently suppressed by the browser's
// "prevent this page from creating more dialogs" checkbox. confirm/prompt must be awaited; alert may be
// dropped where the caller does not depend on dismissal.
const uiConfirm = (...args) => window.TermdeckDialogs.confirm(...args);
const uiAlert = (...args) => window.TermdeckDialogs.alert(...args);
const uiPrompt = (...args) => window.TermdeckDialogs.prompt(...args);
const uiSelect = (...args) => window.TermdeckDialogs.select(...args);
const SESSION_LIST_REFRESH_MS = 30000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const REMOTE_SIGNIN_CHECK_INTERVAL_MS = 60 * 1000;
const TITLE_STATUS_RE = /^[\u2800-\u28ff○-◗⏳⚡✳](\s+)/;
// Same status glyphs as TITLE_STATUS_RE, plus the leading ellipsis codex shows while working. Used only
// when GENERATING a new fork's name, never for display: a fork is seeded from the parent's live title,
// so one surviving glyph per generation compounds into names like "✳ ✳ ◐ ✳ ✳ name fork 1 1 1". Display
// keeps using TITLE_STATUS_RE so a rendered name still matches the title the session is stored under.
const TITLE_STATUS_PREFIX_RE = /^(?:[⠀-⣿○-◗⏳⚡✳]|\.\.\.|…)\s*/;
const RECONNECT_MS = 1500;
// A restarted server answers the moment its port opens, and a page reloaded into that instant can come
// back without its terminals. Let the new instance settle before reloading onto it.
const TERMINAL_ATTACH_ACTIVITY_SUPPRESSION_MS = 1800;
// How far from the top the view must travel before the "More history in Markdown" button hides again.
// Well clear of one row: the button is re-evaluated on every write, and a row-sized nudge from the
// parked-reader anchor must never be able to toggle it.
const TERMINAL_HISTORY_MORE_HIDE_PX = 140;
// Screens of scrollback a terminal must hold before it offers the Markdown transcript. A fresh session
// has none of this; a session worth reading elsewhere has plenty.
const TERMINAL_HISTORY_MORE_MIN_PAGES = 5;
// How far back "recently used" reaches for the sidebar's active-terminals filter, when the user has not
// chosen otherwise. A day covers "what I was working on", including yesterday evening.
const RECENT_TERMINAL_HOURS_DEFAULT = 24;
const RECENT_TERMINAL_HOUR_CHOICES = [2, 6, 12, 24, 48, 168];
// Long enough not to fire on an ordinary click, short enough to feel deliberate rather than stuck.
const RECENT_TERMINAL_LONG_PRESS_MS = 450;
const INACTIVE_TERMINAL_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const INACTIVE_TERMINAL_OUTPUT_BATCH_BYTES = 256 * 1024;
const DEFAULT_COMMAND = "codex";
const DEFAULT_CWD = "~";
const SETTINGS_DEFAULTS = { sidebar_width: 250, files_panel_width: 0, sidebar_font_size: 18, project_font_size: 18, terminal_font_size: 18,
  ui_font_size: 11, system_font_size: 13, code_font_size: 12, diff_font_size: 13, tree_font_size: 12, bottom_font_size: 14, files_tab_font_size: 11, active_session_id: "", open_files: [], project_state: {}, theme: "dark",
  ignored_dirs: [], hide_excluded: true, hide_dot_folders: true, file_tree_sort: "name", side_split: 0.55, side_full: false, side_split_user_set: false, show_stats: true,
  show_mtime: true, show_git_status: true, word_wrap: false, search_glob: "!*.json, !*.csv, !*.log", tree_file_glob: "", search_file_glob: "", excluded_file_glob: "!.*, !*.json, !*.csv, !*.log", keybindings: {},
  last_command: "codex", last_model: "codex", last_model_names: {}, last_permissions: { codex: "default", claude: "default", agy: "default", none: "default" },
  recent_terminal_hours: 24, disable_agent_effects: false,
  show_terminal_icons: false, terminal_icon_agents: {}, terminal_icon_size: 12, history_mode: false, transcript_first_surface: "terminal", tall_webgl: true, notebook_open: false, notebook_left: -1, notebook_text: "", prompt_history: {}, md_prompt_queues: {}, selection_copy_history: [],
  notebook_notes: [], notebook_active_note_id: "", notebook_notes_initialized: false, md_prompt_drafts: {},
  show_terminal_age: true, sidebar_text_color: "#d5dbe5", vscode_keybindings: {},
  notify_attention: true, notify_agent_idle: true,
  agent_api_instructions_enabled: true,
  search_scope: "project", recent_closed_files: [], worktree_ui_state: {}, selected_worktrees: {}, worktree_roots: {},
  files_side_panel_last_tab: "project", file_search_history: [],
  file_tab_max_visible: 20, file_tab_order: "opened", lsp_enabled: true, lsp_command_overrides: {},
  lan_access_enabled: false };
// Per-agent knobs that only exist client-side (scroll/repaint quirks and the like). Everything
// data-shaped about an agent (labels, permissions, markers, capability flags) comes from
// /api/agents — one AgentCli class per agent on the server. See docs/agent-cli-api.md.
const AGENT_CLIENT_BEHAVIORS = {
  codex: {
    skipAttachScreenRepaint: true,      // repaint after attach double-paints codex's own redraw
    deferReflowAfterPrompt: true,       // hold reflow while codex redraws around a submitted prompt
    viewportAnchor: true,               // marker-anchored scroll hold across "Ran N" command folds
    focusTailRefresh: true,             // repaint the tail after focus; codex skips it while unfocused
    tailRepair: true,                   // detect+repair a mis-rendered tail after collapse writes
    repaintRestoreScroll: true,         // restore scroll target itself after a full repaint
    commandCollapse: true,              // watch for command-fold byte sequences and re-anchor
    blankRepaintDespiteScrollback: true, // codex can present a blank screen even with scrollback
    blankScreenMarkers: /OpenAI Codex|Ask Codex|Context \d+% used|view transcript|q to quit|Press enter to continue/i,
    commandTranscriptShortcut: true,    // ctrl+t opens codex's own transcript overlay
    rebuildOnBlankHole: true,           // pages of blank between history and the live tail: rebuild from the recording
  },
  claude: {
    attentionScreenDetection: true,     // scan the visible screen for permission-prompt markers
    statusRowRefresh: true,             // periodic bottom status-row repaint while following
    // A restart rebuilds the pane from claude's recording, and the recording can stop short of the
    // live screen -- the server's last unflushed bytes go with it -- leaving old conversation with no
    // composer or footer under it. That is not blank, so without these nothing asked claude to redraw
    // until it next resized. The hint line under the composer is on every healthy screen: one of
    // these was on five of six live ones, and the sixth replayed to nothing at all.
    blankRepaintDespiteScrollback: true,
    blankRepaintRequiresScrollback: true, // a fresh session with no history yet is just starting
    blankScreenMarkers: /shift\+tab to cycle|\? for shortcuts|esc to interrupt/i,
  },
  muse: {
    blankRepaintDespiteScrollback: true, // muse can sit idle with a cleared screen over old scrollback
    blankRepaintRequiresScrollback: true, // ...but a fresh session with no history yet is just starting
    // Chrome that is always on a healthy muse screen: the status bar (model, cwd, approval mode),
    // the composer (voice hint, prompt marker), and turn summaries. Read off four live sessions.
    blankScreenMarkers: /muse-spark|muse code|voice input|worked for|recap|◆|❯|ctrl\+o|YOLO|~\/|esc to|approv|interrup/i,
    rebuildOnBlankHole: true,           // pages of blank between history and the live tail: rebuild from the recording
  },
};
// Fallback snapshot of /api/agents, used only when the boot-time fetch fails (transient hiccup on a
// page that otherwise loaded): without it every capability check degrades to "shell terminal" for the
// whole browser session. The server response is authoritative and replaces this wholesale.
// Icon SVGs mirror AgentCli.icon_svg on the server so sidebar icons survive that fallback too.
const FALLBACK_ICON_SVGS = {
  claude: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.25c.42 0 .76.34.76.76v4.08l3.53-2.04a.76.76 0 1 1 .76 1.31L9.52 7.4l3.53 2.04a.76.76 0 1 1-.76 1.31L8.76 8.72v4.08a.76.76 0 0 1-1.52 0V8.72l-3.53 2.04a.76.76 0 1 1-.76-1.31L6.48 7.4 2.95 5.36a.76.76 0 1 1 .76-1.31l3.53 2.04V2.01c0-.42.34-.76.76-.76Z"/></svg>',
  codex: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zM3.5988 18.304a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1412-1.6462zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5968 3.8558L13.1038 8.364 15.1192 7.2a.0757.075 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zm-12.6413 4.1347-2.0201-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805-4.783 2.7582a.7948.7948 0 0 0-.3927.6813zM9.4041 10.4976l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997z"/></svg>',
  agy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.8 14.45 9.55 22.2 12l-7.75 2.45L12 22.2l-2.45-7.75L1.8 12l7.75-2.45L12 1.8Z"/><path fill="currentColor" d="m18.55 2.15.8 2.5 2.5.8-2.5.8-.8 2.5-.8-2.5-2.5-.8 2.5-.8.8-2.5Z" opacity=".7"/></svg>',
  aider: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8.8" cy="12" r="6.4" fill="currentColor"/><circle cx="15.2" cy="12" r="6.4" fill="currentColor" opacity=".45"/></svg>',
  opencode: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="6.5" y="8.5" width="5" height="7" fill="currentColor"/><path d="M14 15.5h3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  muse: '<svg viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M10.5119 6.03125C10.5023 6.03125 10.4927 6.03128 10.4831 6.03133L10.4436 9.28995C10.4526 9.28986 10.4616 9.28978 10.4707 9.28978H10.4707C12.6156 9.28978 14.2792 10.9809 17.8952 17.0717L18.1157 17.4425L18.1301 17.4668L20.1543 14.4297L20.1403 14.4062C19.6639 13.6315 19.2062 12.9186 18.7673 12.2677C18.2583 11.5135 17.7715 10.8397 17.2991 10.2382C14.907 7.19246 12.906 6.03125 10.5119 6.03125Z"/><path fill="currentColor" d="M10.4832 6.03133C8.07758 6.04371 5.95081 7.5993 4.4151 9.97968C4.4106 9.98665 4.40611 9.99363 4.40161 10.0006L7.22059 11.5349C7.22516 11.528 7.22976 11.5211 7.23436 11.5142C8.13112 10.164 9.24711 9.30277 10.4438 9.28995C10.4528 9.28986 10.4618 9.28978 10.4709 9.28978L10.5121 6.03125C10.5025 6.03125 10.4929 6.03128 10.4832 6.03133Z"/><path fill="currentColor" d="M4.41535 9.98047C4.41086 9.98744 4.40636 9.99442 4.40187 10.0014C3.39273 11.5723 2.64046 13.5 2.2339 15.5796C2.23214 15.5886 2.23039 15.5976 2.22864 15.6066L5.39564 16.3538C5.3973 16.3448 5.39896 16.3358 5.40063 16.3267C5.73914 14.4991 6.38363 12.8041 7.22083 11.5357C7.2254 11.5288 7.23 11.5219 7.2346 11.515L4.41535 9.98047Z"/><path fill="currentColor" d="M5.40046 16.3253L2.23373 15.5781C2.23197 15.5871 2.23021 15.5961 2.22846 15.6052C2.00677 16.7488 1.89399 17.911 1.89162 19.0759C1.89161 19.0853 1.8916 19.0948 1.8916 19.1042L5.13949 19.3947C5.13923 19.3853 5.13896 19.376 5.13874 19.3665C5.13715 19.2989 5.13634 19.2304 5.13631 19.161C5.13793 18.2189 5.22467 17.2789 5.39547 16.3524C5.39712 16.3434 5.39879 16.3343 5.40046 16.3253Z"/><path fill="currentColor" d="M5.23828 20.4083C5.18002 20.0735 5.147 19.7348 5.13949 19.395C5.13923 19.3855 5.13896 19.3762 5.13874 19.3667L1.89162 19.0762C1.89161 19.0856 1.8916 19.095 1.8916 19.1044V19.1063C1.8916 19.8313 1.95207 20.5101 2.06958 21.1373C2.07127 21.1463 2.07294 21.1552 2.07467 21.1643L5.24319 20.4354C5.24152 20.4264 5.2399 20.4174 5.23828 20.4083Z"/><path fill="currentColor" d="M5.97788 22.0873C5.62446 21.7015 5.37433 21.145 5.24283 20.4334C5.24117 20.4244 5.23955 20.4153 5.23793 20.4062L2.06921 21.1352C2.07091 21.1443 2.07258 21.1532 2.07431 21.1622C2.31381 22.4197 2.78352 23.4677 3.45618 24.2605C3.46216 24.2676 3.46816 24.2746 3.47418 24.2816L5.99676 22.1076C5.99045 22.1009 5.98413 22.0941 5.97788 22.0873Z"/><path fill="currentColor" d="M15.3659 13.0742C13.4565 16.003 12.2997 17.84 12.2997 17.84C9.75613 21.8273 8.87619 22.7209 7.46004 22.7209C6.86912 22.7209 6.37545 22.5105 5.99724 22.1083C5.99094 22.1016 5.98462 22.0948 5.97837 22.088L3.45667 24.2613C3.46265 24.2683 3.46865 24.2754 3.47467 24.2824C4.40346 25.365 5.71446 25.9657 7.3363 25.9657C9.79005 25.9657 11.5548 24.8089 14.6921 19.3249C14.6921 19.3249 15.9999 17.0155 16.8995 15.4246C16.3422 14.5248 15.8351 13.7459 15.3659 13.0742Z"/><path fill="currentColor" d="M18.7696 8.45312C18.7631 8.45996 18.7566 8.46694 18.7501 8.47379C18.2487 9.00804 17.7675 9.60466 17.2993 10.2377C17.7717 10.8392 18.2594 11.5143 18.7685 12.2684C19.3684 11.3425 19.9284 10.5925 20.4773 10.0177C20.4838 10.0109 20.4902 10.0043 20.4967 9.99749L18.7696 8.45312Z"/><path fill="currentColor" d="M28.0392 8.16596C26.7076 6.82063 25.1197 6.03125 23.4223 6.03125C21.6324 6.03125 20.1269 7.01209 18.7689 8.45306C18.7625 8.45989 18.7559 8.46688 18.7495 8.47373L20.4767 10.0176C20.4832 10.0108 20.4896 10.0042 20.4961 9.99742C21.3906 9.06692 22.2564 8.60233 23.2161 8.60233H23.2161C24.249 8.60233 25.2161 9.08859 26.0536 9.94106C26.0601 9.94774 26.0666 9.95436 26.0732 9.96109L28.059 8.18599C28.0524 8.17928 28.0458 8.17264 28.0392 8.16596Z"/><path fill="currentColor" d="M31.8895 18.6478C31.8149 14.3282 30.3034 10.4665 28.0597 8.18604C28.053 8.17933 28.0464 8.1727 28.0398 8.16602L26.0542 9.94111C26.0608 9.94779 26.0673 9.95441 26.0738 9.96114C27.7617 11.695 28.9195 14.9199 29.0248 18.6468C29.025 18.6562 29.0253 18.6656 29.0256 18.675L31.89 18.6759C31.8898 18.6665 31.8897 18.6572 31.8895 18.6478Z"/><path fill="currentColor" d="M31.8892 18.6756C31.8891 18.6662 31.8889 18.6568 31.8888 18.6474L29.024 18.6465C29.0243 18.6559 29.0246 18.6652 29.0248 18.6746C29.0295 18.8496 29.0318 19.0255 29.0318 19.2026C29.0318 20.2187 28.8801 21.0401 28.5714 21.6331C28.5668 21.6419 28.5621 21.6508 28.5575 21.6595L30.6934 23.8808C30.6987 23.8728 30.7039 23.8647 30.7091 23.8566C31.4845 22.6602 31.8916 20.9981 31.8916 18.9826C31.8916 18.88 31.8908 18.7776 31.8892 18.6756Z"/><path fill="currentColor" d="M28.5715 21.6328C28.5669 21.6416 28.5622 21.6504 28.5576 21.6591C28.2904 22.159 27.9092 22.4924 27.4108 22.6382L28.3845 25.7068C28.5134 25.663 28.6389 25.6139 28.7611 25.5593C28.7975 25.5431 28.8337 25.5264 28.8696 25.5092C28.8903 25.4993 28.9109 25.4892 28.9314 25.479C29.5752 25.1581 30.1193 24.6849 30.5593 24.0751C30.5862 24.0378 30.6128 24.0003 30.6389 23.9621C30.6573 23.9351 30.6755 23.9079 30.6934 23.8805C30.6987 23.8725 30.7039 23.8644 30.7092 23.8563L28.5715 21.6328Z"/><path fill="currentColor" d="M26.7913 22.7234C26.4648 22.7234 26.1767 22.6748 25.8948 22.5488L24.8978 25.6905C25.4582 25.8819 26.0559 25.9682 26.7225 25.9682C27.3367 25.9682 27.9005 25.8762 28.4116 25.6991L27.4381 22.6315C27.2283 22.6944 27.0103 22.7254 26.7913 22.7234V22.7234Z"/><path fill="currentColor" d="M24.7959 21.6464C24.7897 21.6393 24.7836 21.6322 24.7774 21.625L22.4834 24.0108C22.4898 24.0177 22.4962 24.0246 22.5026 24.0314C23.2998 24.8808 24.0609 25.4078 24.9241 25.697L25.9203 22.5577C25.5565 22.4014 25.2047 22.1182 24.7959 21.6464Z"/><path fill="currentColor" d="M24.7774 21.6268C24.0893 20.8266 23.2381 19.4942 21.8991 17.3398L20.1542 14.4297L20.1402 14.4062L18.1156 17.4426L18.13 17.4668L19.3664 19.5467C20.5648 21.5522 21.5412 23.003 22.4834 24.0126C22.4898 24.0195 22.4962 24.0263 22.5026 24.0331L24.7958 21.6482C24.7897 21.6411 24.7836 21.634 24.7774 21.6268Z"/></svg>',
};
const AGENT_SPEC_DEFAULTS = {
  none: { kind: "none", label: "Shell", is_agent: false, prompt_marker: "", icon_svg: "",
    permissions: [{ value: "default", label: "Shell permissions" }],
    supports_resume: false, supports_fork: false, accepts_session_ref: false,
    records_raw_replay: false, has_prompt_queue: false, transcript_commands: [] },
  claude: { kind: "claude", label: "Claude", is_agent: true, prompt_marker: "❯", icon_svg: FALLBACK_ICON_SVGS.claude,
    permissions: [{ value: "default", label: "Default (Claude config)" }, { value: "accept-edits", label: "Accept edits" },
      { value: "auto", label: "Auto" }, { value: "full-access", label: "Full access" }],
    supports_resume: true, supports_fork: true, accepts_session_ref: true,
    records_raw_replay: true, has_prompt_queue: false,
    transcript_commands: [{ command: "/model", description: "Change the active model" },
      { command: "/compact", description: "Compact the conversation context" },
      { command: "/context", description: "Show current context usage" },
      { command: "/usage", description: "Show plan usage and session cost" }] },
  codex: { kind: "codex", label: "Codex", is_agent: true, prompt_marker: "›", icon_svg: FALLBACK_ICON_SVGS.codex,
    permissions: [{ value: "default", label: "Default (Codex config)" }, { value: "read-only", label: "Read only" },
      { value: "workspace-write", label: "Workspace write" }, { value: "full-access", label: "Full access" }],
    supports_resume: true, supports_fork: true, accepts_session_ref: true,
    records_raw_replay: true, has_prompt_queue: true,
    transcript_commands: [{ command: "/compact", description: "Compact the conversation context" },
      { command: "/status", description: "Show model, context, and usage status" },
      { command: "/ps", description: "Show background terminals and tasks" },
      { command: "/model", description: "Change the active model" },
      { command: "/plan", description: "Switch to plan mode" },
      { command: "/fast", description: "Toggle fast mode" }] },
  agy: { kind: "agy", label: "AGY", is_agent: true, prompt_marker: "", icon_svg: FALLBACK_ICON_SVGS.agy,
    permissions: [{ value: "default", label: "Default" }, { value: "accept-edits", label: "Accept edits" },
      { value: "plan", label: "Plan" }, { value: "sandbox", label: "Sandbox" }, { value: "full-access", label: "Full access" }],
    supports_resume: true, supports_fork: false, accepts_session_ref: true,
    model_placeholder: "model, optionally followed by low, medium, or high",
    model_help: "A trailing low, medium, or high value sets AGY reasoning effort.", activity_source: "transcript",
    records_raw_replay: false, has_prompt_queue: false, transcript_commands: [] },
  muse: { kind: "muse", label: "Muse", is_agent: true, prompt_marker: "", icon_svg: FALLBACK_ICON_SVGS.muse,
    permissions: [{ value: "default", label: "Default (approve on request)" }, { value: "untrusted", label: "Untrusted" },
      { value: "never", label: "Never ask" }, { value: "full-access", label: "Full access (--yolo)" }],
    supports_resume: true, supports_fork: true, accepts_session_ref: true,
    model_command: "/model",
    records_raw_replay: true, has_prompt_queue: false,
    transcript_commands: [{ command: "/model", description: "Change the active model" },
      { command: "/help", description: "Show Muse commands" }] },
  aider: { kind: "aider", label: "Aider", is_agent: true, prompt_marker: "", icon_svg: FALLBACK_ICON_SVGS.aider,
    permissions: [{ value: "default", label: "Default (confirm actions)" }, { value: "auto", label: "Auto-approve (--yes-always)" }],
    supports_resume: true, supports_fork: false, accepts_session_ref: false, sessionless: true,
    model_placeholder: "model or openrouter/provider/model",
    model_help: "OpenRouter models use openrouter/provider/model and your existing OPENROUTER_API_KEY.",
    activity_source: "terminal-output", records_raw_replay: false, has_prompt_queue: false,
    transcript_commands: [{ command: "/model", description: "Switch the active model" },
      { command: "/tokens", description: "Show context token usage" },
      { command: "/undo", description: "Undo the latest Aider commit" },
      { command: "/help", description: "Show Aider commands" }] },
  opencode: { kind: "opencode", label: "OpenCode", is_agent: true, prompt_marker: "┃", icon_svg: FALLBACK_ICON_SVGS.opencode,
    permissions: [{ value: "default", label: "Default (confirm actions)" }, { value: "auto", label: "Auto-approve" }],
    supports_resume: true, supports_fork: true, accepts_session_ref: true, fullscreen_tui: true,
    model_placeholder: "provider/model, for example openrouter/anthropic/claude-sonnet-4",
    model_help: "OpenRouter is built into OpenCode; connect it once with /connect, then use openrouter/model IDs.",
    activity_source: "session-database+terminal-output", records_raw_replay: true, has_prompt_queue: false,
    transcript_commands: [{ command: "/models", description: "Choose a provider and model" },
      { command: "/connect", description: "Configure a model provider" },
      { command: "/sessions", description: "Switch OpenCode sessions" },
      { command: "/compact", description: "Compact conversation context" }] },
};
const SEARCH_DEBOUNCE_MS = 500;
const TERMINAL_SEARCH_DEBOUNCE_MS = 700;
const TERMINAL_FIND_HIGHLIGHT_LIMIT = 2000;
const TERMINAL_FIND_DECORATIONS = Object.freeze({
  matchBackground: "#665000", matchBorder: "#d8ae00", matchOverviewRuler: "#d8ae00",
  activeMatchBackground: "#b85c00", activeMatchBorder: "#ffd166", activeMatchColorOverviewRuler: "#ff9f1c",
});
// Find reveals its hit with term.select(), so what the user actually sees is the ordinary SELECTION
// color -- theme selectionBackground, #3b4252, a dark slate barely a shade off the terminal background
// (confirmed by reading the painted .xterm-selection divs: rgb(59,66,82)). The decoration palette above
// never reaches the screen at all here, because nothing calls the search addon's own find methods
// (measured: zero .xterm-decoration elements while a match was highlighted). Borrowing the active-match
// orange from that palette for the selection keeps one consistent find color, and it is applied as a
// THEME override rather than CSS so it survives refreshTerminalAppearance and works under the WebGL
// renderer too (CSS could only ever style the DOM renderer's selection layer).
const TERMINAL_FIND_SELECTION_BACKGROUND = TERMINAL_FIND_DECORATIONS.activeMatchBackground;
const TERMINAL_FIND_SELECTION_FOREGROUND = "#ffffff";
const MOBILE_TERMINAL_LONG_PRESS_MS = 450;
const MOBILE_TERMINAL_SELECTION_MOVE_TOLERANCE = 12;
const MOBILE_SIDEBAR_CONTEXT_LONG_PRESS_MS = 500;
const MOBILE_SIDEBAR_CONTEXT_MOVE_TOLERANCE = 12;
const MOBILE_SIDEBAR_PINNED_KEY = "termdeck.mobile_sidebar_pinned";
// A finger dragging a row this close to the list's top or bottom edge scrolls the list, faster nearer it.
const MOBILE_SIDEBAR_DRAG_EDGE_PX = 48;
const MOBILE_SIDEBAR_DRAG_SCROLL_MAX_PX = 14;
// A held finger has to keep saying where it is, as a mouse drag does: the hold-to-group timers and the
// indicators they raise are driven by repeated dragover, which a still finger sends no moves for.
const MOBILE_SIDEBAR_DRAG_REPEAT_MS = 100;
const MOBILE_TERMINAL_SELECTION_BACKGROUND = "#287fd1";
const MOBILE_TERMINAL_SELECTION_FOREGROUND = "#ffffff";
const EXPANDED_AGENT_STACKS_KEY = "termdeck.expanded_agent_stacks";
// Spawned agents named on the collapsed summary line before it trails off. Two fit beside the count in
// a sidebar's width; the point of the line is that there are children and roughly who, not a roster.
const AGENT_STACK_SUMMARY_NAMES = 2;
const BROWSER_TALL_WEBGL_KEY = "termdeck.browser_tall_webgl";
const TRANSCRIPT_DRAFT_LOCAL_PREFIX = "termdeck.transcript-draft.v1";
const FILE_VIEW_STATE_LOCAL_KEY = "termdeck.file-view-states.v1";
const FILE_VIEW_STATE_MAX_ENTRIES = 200;
const ADDRESS_RECOVERY_KEY = "termdeck.address-recovery";
// Where an installed app reopens. Its launch address is fixed by the manifest, so the deck records
// its own as it moves and the boot script in index.html sends a cold launch back to it. Keep the
// name in step with that script, which cannot import this one.
const LAST_ADDRESS_KEY = "termdeck.last-address.v1";
// Colours a project or worktree can be given. Bright enough to read as a dot and as label text on
// every theme, distinct enough from one another to tell tabs apart from the tab strip.
const DECK_COLOR_PALETTE = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#06b6d4", "#3b82f6",
  "#8b5cf6", "#ec4899", "#94a3b8", "#fb7185", "#fb923c", "#facc15", "#a3e635", "#34d399", "#38bdf8",
  "#818cf8", "#e879f9", "#c084fc", "#f0abfc", "#fda4af", "#fdba74", "#bef264"];
const MOBILE_CONNECTION_WARNING_DELAY_MS = 1200;
// How long to wait before trying again once a reconnect attempt has not landed.
const MOBILE_CONNECTION_RETRY_MS = 3000;
// How long a stream socket may sit in CONNECTING before it is replaced. A handshake takes well
// under a second; past this the relay is holding the upgrade open without answering, and waiting
// on it kept the tab on "Reconnecting…" until a reload.
const STREAM_CONNECT_TIMEOUT_MS = 10000;
// A submitted prompt shows as Submitting until the agent's own transcript carries it back. Some
// submissions never come back as a user turn -- a slash command is handled by the CLI rather than
// recorded as a message -- so the wait is bounded: first the message says it could not be confirmed,
// and eventually it stops claiming to be in flight at all.
// As many copies as the server keeps; it does the capping, this is for the list on screen in between.
const SELECTION_COPY_HISTORY_MAX = 50;
const PENDING_PROMPT_UNCONFIRMED_MS = 25000;
const PENDING_PROMPT_DISCARD_MS = 600000;
// A prompt still waiting to be confirmed is looked for on this clock, rather than only when the
// transcript happens to say something. An agent that has taken the prompt and gone quiet says nothing
// for minutes, and meanwhile the message reads as one that was never delivered.
const PENDING_PROMPT_RECHECK_MS = 4000;
// Unfinished experiment: hold back writes to hidden terminals and catch them up on activation.
// No setting and no toggle — flip this constant to work on it. See drainTerminalWrites().
const DEFER_INACTIVE_TERMINAL_OUTPUT = false;
const MOBILE_DISPLAY_SCALE_KEY = "termdeck.mobile_display_scale";
const SERVER_LOCAL_SETTING_KEYS = new Set(["tall_webgl", "notebook_open"]);
const MOBILE_DISPLAY_SCALE_MIN = 0.5;
const MOBILE_DISPLAY_SCALE_MAX = 1.6;
const MOBILE_DISPLAY_SCALE_STEP = 0.1;
const MOBILE_SIDEBAR_SWIPE_PX = 60;
const MOBILE_SIDEBAR_SWIPE_MS = 600;
// How near the end of the transcript still counts as reading the end, matching captureHistoryScroll.
const HISTORY_BOTTOM_SLACK_PX = 80;
// Telling an iPhone keyboard from an Android one: iPhone Safari pans to the focused field itself,
// so its keyboard shrinks the visual viewport while the layout viewport stays put; Android shrinks
// both together and pans nothing. A gap between the two heights bigger than this means the browser
// is doing the shifting and ours would land on top of it. Small enough to catch any keyboard
// (~300px), big enough to ignore rounding and URL-bar noise.
const KEYBOARD_NATIVE_PAN_SLACK_PX = 24;
// Tall-terminal row budget. WebGL backs the terminal with one drawing buffer sized to the FULL terminal
// in DEVICE pixels, so the real ceiling is MAX_TEXTURE_SIZE / (cellHeight * devicePixelRatio). That dpr
// term is why a row count measured safe on one machine is wrong on another: a retina display needs twice
// the pixels for the same rows. Measured under headless SwiftShader (MAX_TEXTURE_SIZE 8192, 21px cell,
// dpr 1) the ceiling is 390 rows; a real GPU usually reports 16384, which lands at ~390 again at dpr 2
// and ~780 at dpr 1. Querying both at runtime is the only way to claim the tallest terminal the machine
// in front of us can actually back, instead of hardcoding a guess -- and it degrades to DOM by itself on
// a GPU too small to matter.
// 4000 rows, up from the original 1000: the DOM renderer has no texture limit, only content rows
// materialize as DOM nodes, and the attach replay is cheap since title churn stopped being replayed --
// so the extra height just moves the point where the scrollback bridge has to take over.
const TALL_ROWS_DOM = 4000;
// Renderer choice for the tall terminal, deliberately a code flag rather than a setting: DOM is good
// enough today and the settings surface is already crowded. WebGL is not a straight upgrade here -- it
// backs the terminal with one drawing buffer sized to the FULL terminal in device pixels, so
// MAX_TEXTURE_SIZE caps it near 390 rows on this hardware, against 1000 for DOM, which has no such
// limit. Flip to true to explore that trade again; tallRowPlan then sizes the terminal to whatever the
// GPU can actually back.
const TALL_ROWS_MIN_FOR_WEBGL = 120;
// Fraction of MAX_TEXTURE_SIZE the canvas may occupy. MAX_TEXTURE_SIZE is not the real ceiling: measured
// on a 16384 GPU, the renderer draws normally up to 11520 device pixels of canvas and paints NOTHING at
// 13920 -- no error, no fallback, just a black pane with a full buffer behind it. That is the "a new
// terminal shows nothing" report, and the old 0.85 put the canvas at 13926, landing exactly in the dead
// zone. Sized under the measured boundary rather than the advertised one, with room for other GPUs.
const TALL_WEBGL_TEXTURE_HEADROOM = 0.65;
// How close to the ceiling still counts as "at the bottom". Deliberately tiny: a row's worth of slack
// was enough to swallow a slow scroll whole -- nudging up a few pixels still measured as "at the bottom",
// so the settle handler turned following back on and pulled the view straight back down, and only a fast
// gesture (one that cleared the slack in a single step) could escape. Nothing needs the slack: every way
// of arriving at the bottom lands on the ceiling exactly, because the clamp puts it there.
const TALL_BOTTOM_TOLERANCE_PX = 2;
// How many frames a follow scroll keeps re-applying while the container clamps it short (see
// tallSetScrollTop): enough for the rows behind the growth to be laid out, few enough that a target
// that is genuinely unreachable stops asking.
const TALL_CLAMPED_SCROLL_RETRIES = 4;
// How far below the top edge the cursor's row is held when following is capped (see tallFollowTarget):
// enough rows for the composer's own top border to stay on screen above the cursor line.
const TALL_FOLLOW_CURSOR_TOP_MARGIN_ROWS = 3;
// How long after a fold glue before its one re-placement runs (see the glue's comment): long enough
// for a mid-redraw state to have resolved, short enough that a misfire's dip stays sub-second.
const TALL_GLUE_RECHECK_MS = 800;
// How long after the last scroll event a gesture is still considered in progress, and how long of a
// quiet period settles it. Both cover a scrollbar drag pausing mid-gesture without ending it.
const TALL_SCROLL_ACTIVE_MS = 250;
const TALL_SCROLL_SETTLE_MS = 150;
// How far the view may sit below the ceiling before a write treats it as "the user moved this", without
// waiting for the scroll event to say so. Several rows: the browser's own focus scroll-into-view nudges
// by a pixel or two, which must NOT count, while any real gesture clears this immediately.
const TALL_FOLLOW_BREAK_PX = 60;
// Overshoot small enough to simply leave alone. The scrollable area is a fixed 1000 rows while the
// content usually ends short of that, so a drag can reach a little past the last line -- on a full canvas
// that is the couple of blank rows below it. Correcting such a small overshoot is worse than allowing it:
// the correction is what the user sees as the view jumping back a line or two after the drag lands.
// Larger overshoots (a sparse terminal, where the empty area is enormous) are still pulled back.
const TALL_OVERSHOOT_DEADZONE_PX = 72;
// How long a smaller content height must persist before the scrollable box actually shrinks. A composer
// redrawing itself reports one row fewer for a frame at a time, and reacting to each dip makes the box
// oscillate; growth is always applied immediately, so nothing is ever unreachable while this waits.
const TALL_SHRINK_SETTLE_MS = 400;
const CODEX_COLLAPSE_SHRINK_SETTLE_MS = 1200;
const CODEX_COMMAND_COLLAPSE_BYTES = new TextEncoder().encode("ctrl + t to view transcript");
const CODEX_INITIAL_REPAINT_SETTLE_MS = 140;
const CODEX_INITIAL_REPAINT_MAX_MS = 700;
// How long to wait after attaching before deciding the terminal really has nothing to show. Long enough
// for a replay to arrive and paint, short enough that a genuinely blank pane is not left sitting there.
const TALL_BLANK_REPAINT_MS = 900;
// A tab that is already connected shows whatever its buffer holds the moment it becomes visible --
// including, for an agent whose screen went missing while it sat in the background, nothing at all.
// There is no attach replay to trigger the blank check above, so activation schedules its own: after
// a beat for post-activate output to land, an idle settled tab whose screen is missing despite
// scrollback asks the agent to repaint it. The idle gate keeps a mid-redraw clear gap from reading
// as a missing screen, and the cooldown keeps an agent that cannot repaint from being asked forever.
const TERMINAL_BLANK_RECOVERY_DELAY_MS = 1000;
const TERMINAL_BLANK_RECOVERY_IDLE_MS = 2000;
const TERMINAL_BLANK_RECOVERY_COOLDOWN_MS = 30000;
// A hole is at least a screenful of blank rows between content (never fewer than this many), seen
// twice a moment apart, and rebuilt from the recording at most this often per terminal.
const TERMINAL_HOLE_MIN_ROWS = 20;
const TERMINAL_HOLE_CHECK_DELAY_MS = 2500;
const TERMINAL_HOLE_CONFIRM_MS = 2500;
const TERMINAL_HOLE_REBUILD_COOLDOWN_MS = 120000;
// The server answers a prompt send once the agent has recorded the prompt or some fifteen seconds have
// passed without it, and it starts only after the one ahead of it for the same terminal has had the
// same. Giving up sooner said "message kept" about a prompt the server went on to deliver.
const PROMPT_SEND_TIMEOUT_MS = 60000;
// A freshly attached tab is not one paint but several: the saved recording replays, then the agent
// redraws its own screen over the tail of it (a lazily respawned codex reprints its whole conversation),
// and every frame in between is a position this view can be left at if the last one lands wrong -- the
// cursor walking high through a redraw reads as a fold, the resulting jump reads as "something moved
// this view", and the tab ends up parked mid-history with nothing left to drive it down. So a following
// view re-asserts its position for a bounded window after attaching, once the writes go quiet. Anything
// the user does with the scroll ends the window on the spot: this only ever corrects positions nobody
// asked for.
const TALL_ATTACH_SETTLE_WINDOW_MS = 8000;
const TALL_ATTACH_SETTLE_INTERVAL_MS = 400;
// How many consecutive "looks mid-redraw" frames may be skipped before the measurement is taken anyway.
const TALL_MAX_BLANK_SKIPS = 4;
const TALL_ROWS_MAX = 1000;
const CLAUDE_WEBGL_COLD_PRIME_MIN_MS = 900;
const CLAUDE_WEBGL_COLD_PRIME_IDLE_MS = 220;
const CLAUDE_WEBGL_COLD_PRIME_MAX_MS = 2400;
const CLAUDE_WEBGL_COLD_PRIME_RETRY_MS = 60;
// The entry in the model picker that means "not one of these".
const HISTORY_MODEL_OTHER = "__termdeck_other_model__";
// Trailing segments kept of a path that is not under the terminal's own directory.
const HISTORY_EDIT_SUMMARY_PATH_SEGMENTS = 2;
// Files named on a folded code edit's own line before it gives up and counts the rest.
const HISTORY_EDIT_SUMMARY_FILES = 2;
const HISTORY_BACKGROUND_TARGET_TURNS = 320;
const HISTORY_BACKGROUND_PAGE_TURNS = 160;
const HISTORY_BACKGROUND_LOAD_DELAY_MS = 180;
const SEARCH_HISTORY_STORAGE_KEY = "termdeck.search_history";
const SEARCH_HISTORY_RECORD_DELAY_MS = 3000;
const PROMPT_DRAFT_SYNC_PASTE_DELAY_MS = 250;
const FILE_AUTOSAVE_DELAY_MS = 500;
// Shortcuts that are also a text field's own editing gesture. They stand down while one has focus: the
// field's is what the person pressing them means, and it is the one the browser would have run.
const TEXT_EDITING_ACTIONS = new Set(["undo-terminal-edit"]);
const SESSION_GROUP_HOVER_DELAY_MS = 700;
// Holding on past the group offer files the terminal under the one being hovered instead. Two stages on
// one spot rather than two places to aim at: the label changes as it passes, so the second is found by
// anyone who holds a moment too long on the first.
const SESSION_PARENT_HOVER_DELAY_MS = 1500;
const CLOSED_SESSIONS_INITIAL_DISPLAY = 50;
const CLOSED_SESSIONS_MAX_DISPLAY = 100;
const TERMINAL_AGE_REFRESH_MS = 30000;
// A snapshot is hard-wrapped at the width it was taken at, and cannot be rewrapped once written into the
// buffer. A container that has not been laid out yet fits to a handful of columns, and saving then
// poisons the record: the width is stored with it, so a later restore at that same bogus width passes the
// equality check and paints history as an unreadable narrow column beside a full-width screen.
const TERMINAL_AGE_DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL_AGE_WEEK_MS = 7 * TERMINAL_AGE_DAY_MS;
const TERMINAL_AGE_INTERMEDIATE_FADE = 0.48;
const TERMINAL_GROUP_AGE_BRIGHTNESS = [1, 0.9, 0.8];
const TERMINAL_TAIL_REPAIR_LINES = 16;
const TERMINAL_RENDER_CHECK_INTERVAL_MS = 3000;
const TERMINAL_RENDER_CONFIRM_DELAY_MS = 700;
const TERMINAL_RENDER_REPAIR_COOLDOWN_MS = 10000;
const TERMINAL_VIEWPORT_RESTORE_IDLE_MS = 260;
const TERMINAL_VIEWPORT_RESTORE_TIMEOUT_MS = 3000;
const TERMINAL_VIEWPORT_ANCHOR_ROWS = 12;
const TERMINAL_VIEWPORT_ANCHOR_MAX_CHARS = 180;
const TERMINAL_VIEWPORT_ANCHOR_MIN_CHARS = 24;
const OPEN_FILES_MAX_ENTRIES = 80;
const RECENTLY_OPENED_TERMINALS_MAX_ENTRIES = 80;
const TERMINAL_V2_FIT_RETRY_LIMIT = 32;
const TERMINAL_V2_FIT_RETRY_DELAY_MS = 140;
// Three checks, well spread out, not five packed inside the first 600ms: only a genuine geometry change
// sends a pty resize, so a tight burst cannot interrupt an agent CLI's multi-line composer redraw.
const TERMINAL_ACTIVE_SETTLE_DELAYS_MS = [150, 800, 2000];
const TERMINAL_DEBUG_SNAPSHOT_LIMIT = 50;
const HEADER_PICKER_RESULT_LIMIT = 50;
// The project and worktree pickers list the last opened first. Per-browser recency, most recent
// first, like the expanded stacks: projects in one list, each project's worktrees in its own.
const HEADER_PICKER_RECENT_PROJECTS_KEY = "termdeck.recent_projects.v1";
const HEADER_PICKER_RECENT_WORKTREES_KEY_PREFIX = "termdeck.recent_worktrees.v1.";
const HEADER_PICKER_RECENT_MAX = 30;
const SELECTION_SEARCH_MAX_CHARS = 1000;
const SELECTION_ACTION_DELAY_MS = 500;
const IMAGE_ATTACHMENT_MIME_RE = /^image\//i;
const IMAGE_ATTACHMENT_EXTENSION_RE = /\.(?:avif|bmp|gif|heic|jpeg|jpg|png|svg|tif|tiff|webp)$/i;
const MAX_FORK_COUNT = 25;
const CLAUDE_STATUS_ROW_REFRESH_INTERVAL_MS = 500;
const CODEX_PROMPT_REFLOW_GUARD_MS = 1800;
const AGENT_PASTE_RETRY_DELAY_MS = 250;
const AGENT_PASTE_TIMEOUT_MS = 45000;
const AGENT_PASTE_OUTPUT_QUIET_MS = 600;
const DEFAULT_AGENT_PASTE_DELAY_MS = 250;
const TERMINAL_ATTENTION_ANIMATION_MS = 2600;
const TERMINAL_ATTENTION_TEXT_MARKERS = ["esc to cancel", "tab to amend"];
const KEYBOARD_SHORTCUT_SECTIONS = ["Terminal", "Files", "General"];
// Files viewer, file search, and terminal search share one files-section panel and one shortcut.
// The panel needs more room than the terminal list, so an unresized sidebar grows by this ratio
// while it is open; the workspace shifts over by the same amount rather than being covered.
const FILES_PANEL_WIDTH_RATIO = 1.5;
const FILES_PANEL_MIN_WIDTH = 300;
const FILES_SIDE_PANEL_TABS = ["project", "search", "git"];
// Navigation states that name a file, and therefore belong on the /f/ route no matter which side panel
// is open. Everything else lets the panel pick the route (see navUrl).
const FILE_ROUTE_NAV_KINDS = ["file", "open-file", "file-history", "file-history-path", "path"];
const CLOSED_SIDE_VIEW = "closed";
const ALL_WORKTREES_ID = "all";
const FILES_SIDE_PANEL_LAST_TAB_KEY = "termdeck.files_panel_last_tab";
// Which open files get the rendered-document toggle beside the tab strip, and how long a change to the
// source waits before the reading view is rebuilt (a save arrives as a burst of model edits).
// Monaco draws its own scrollbars rather than using the page's, and its default is noticeably fatter than
// everything else here. Matched to the app's 12px track (see ::-webkit-scrollbar in style.css) so the
// editor does not stand out beside a terminal; --editor-scrollbar-inset tracks this.
// The gutter is sized by Monaco from the EDITOR's font, so shrinking the digits in CSS alone leaves the
// width it reserved behind. Three characters is the minimum, not the maximum -- a file past 999 lines
// still gets the column it needs -- and the decorations strip beside it only has to separate the two.
const EDITOR_LINE_NUMBER_MIN_CHARS = 3;
const EDITOR_LINE_DECORATIONS_WIDTH = 4;
const EDITOR_SCROLLBAR_SIZE = 12;
const EDITOR_SCROLLBAR_OPTIONS = Object.freeze({
  verticalScrollbarSize: EDITOR_SCROLLBAR_SIZE, horizontalScrollbarSize: EDITOR_SCROLLBAR_SIZE,
  verticalSliderSize: EDITOR_SCROLLBAR_SIZE, horizontalSliderSize: EDITOR_SCROLLBAR_SIZE, useShadows: false,
});
// Files the editor cannot show but the browser can: opened as a preview instead of being refused as
// binary. The server serves the bytes from an allowlist of its own (ProjectFileService.MEDIA_CONTENT_TYPES);
// this map only decides which element to render them in.
const MEDIA_FILE_KINDS = {
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image", ".bmp": "image",
  ".ico": "image", ".avif": "image", ".svg": "image",
  ".mp4": "video", ".m4v": "video", ".webm": "video", ".mov": "video", ".ogv": "video",
  ".mp3": "audio", ".wav": "audio", ".m4a": "audio", ".flac": "audio", ".oga": "audio", ".ogg": "audio",
  ".pdf": "document",
};
const MARKDOWN_FILE_EXTENSIONS = [".md", ".markdown", ".mdown", ".mkd", ".mdx"];
const MARKDOWN_FILE_VIEW_RENDER_DEBOUNCE_MS = 150;
// The reading view parses on the main thread: a 2 MB slice froze the page for ~7 s, so only a
// bounded prefix is ever rendered. The editor still gets the whole slice.
const MARKDOWN_FILE_VIEW_MAX_CHARS = 200000;
const CLIENT_PLATFORM = String(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || globalThis.navigator?.userAgent || "").toLowerCase();
const IS_MAC_KEYBOARD_PLATFORM = /mac|iphone|ipad|ipod/.test(CLIENT_PLATFORM);
const PRIMARY_MODIFIER_DISPLAY = IS_MAC_KEYBOARD_PLATFORM ? "⌘" : "Ctrl";
const DESKTOP_KEYBINDINGS = [
  { id: "new-terminal", label: "New terminal", def: "Meta+b", section: "Terminal" },
  { id: "new-project", label: "New project", def: "Alt+Shift+s", section: "General" },
  { id: "new-worktree", label: "New worktree", def: "Alt+Shift+w", section: "General" },
  { id: "close-item", label: "Close active terminal / file", def: "Meta+Shift+Backspace", section: "General" },
  { id: "fork-terminal", label: "Fork active terminal", def: "Meta+Shift+b", section: "Terminal" },
  { id: "restart-terminal", label: "Restart active terminal", def: "Meta+Alt+r", section: "Terminal" },
  { id: "restore-last-closed-terminal", label: "Restore last closed terminal", def: "Alt+Shift+t", section: "Terminal" },
  { id: "resync-terminal", label: "Resync active terminal content", def: "Alt+Shift+r", section: "Terminal" },
  { id: "rename-terminal", label: "Rename active terminal", def: "Alt+r", section: "Terminal" },
  { id: "copy-session-id", label: "Copy active session id", def: "Alt+i", section: "Terminal" },
  { id: "session-info", label: "Show active terminal info", def: "Alt+Shift+i", section: "Terminal" },
  { id: "mark-terminal-unread", label: "Mark active terminal as unread", def: "Alt+u", section: "Terminal" },
  { id: "create-terminal-group-from-active", label: "Create group from active terminal", def: "Alt+Shift+g", section: "Terminal" },
  { id: "move-active-to-top", label: "Move active terminal / group to top", def: "Alt+t", section: "Terminal" },
  { id: "open-move-menu", label: "Open active terminal Move to menu", def: "Alt+m", section: "Terminal" },
  { id: "undo-terminal-edit", label: "Undo terminal composer edit", def: "Meta+z", section: "Terminal" },
  { id: "open-terminal-new-tab", label: "Open active terminal in a new browser tab", def: "Meta+Alt+o", section: "Terminal" },
  { id: "toggle-diagnostics-recording", label: "Record diagnostics for a bug report", def: "Ctrl+Alt+Shift+k", section: "Terminal" },
  { id: "save-file", label: "Save open file", def: "Meta+s", section: "Files" },
  { id: "toggle-markdown-view", label: "Markdown view for the open file", def: "Alt+Shift+m", section: "Files" },
  { id: "file-history-previous-change", label: "File history: previous change", def: "Alt+Shift+ArrowUp", section: "Files" },
  { id: "file-history-next-change", label: "File history: next change", def: "Alt+Shift+ArrowDown", section: "Files" },
  { id: "file-history-apply-change", label: "File history: apply change to current file", def: "Alt+Shift+ArrowRight", section: "Files" },
  { id: "prev-terminal", label: "Previous terminal", def: "Meta+Alt+ArrowUp", section: "Terminal" },
  { id: "next-terminal", label: "Next terminal", def: "Meta+Alt+ArrowDown", section: "Terminal" },
  { id: "cycle-side-panel", label: "Files / Search / Git (4th press closes)", def: "Meta+Shift+e", section: "Files" },
  { id: "open-files-panel", label: "Open files panel", def: "Meta+Shift+d", section: "Files" },
  { id: "open-file-search", label: "Open file-content search", def: "Meta+Shift+f", section: "Files" },
  { id: "open-git-panel", label: "Open Git panel", def: "Meta+Shift+g", section: "Files" },
  { id: "open-files-new-tab", label: "Open files in a new browser tab", def: "Meta+Alt+d", section: "Files" },
  { id: "open-search-new-tab", label: "Open file search in a new browser tab", def: "Meta+Alt+f", section: "Files" },
  { id: "open-terminal-search", label: "Search terminal names and output", def: "Meta+Shift+s", section: "Terminal" },
  { id: "view-terminals", label: "Terminals view", def: "Meta+Shift+t", section: "Terminal" },
  { id: "switch-project", label: "Switch project", def: "Alt+s", section: "General" },
  { id: "toggle-notebook", label: "Quick notebook", def: "Alt+n", section: "General" },
  { id: "selection-copy", label: "Copy selected terminal / transcript text", def: "Meta+c", section: "General" },
  { id: "selection-note-new", label: "Create note from selected text", def: "Meta+Alt+n", section: "General" },
  { id: "selection-note-append", label: "Append selected text to note", def: "Meta+Alt+Shift+n", section: "General" },
  { id: "selection-copy-history", label: "Open copied text history", def: "Meta+Shift+v", section: "General" },
  { id: "toggle-history", label: "Switch terminal / transcript", def: "Alt+g", section: "General" },
  { id: "scroll-bottom", label: "Scroll terminal / transcript to bottom", def: "Meta+Shift+ArrowDown", section: "General" },
  { id: "focus-prompt", label: "Focus active terminal / editor / transcript prompt", def: "Alt+f", section: "General" },
  { id: "select-active-input", label: "Select active terminal / editor / prompt text", def: "Alt+a", section: "General" },
  { id: "select-terminal-all", label: "Select all terminal text", def: "Meta+Shift+a", section: "Terminal" },
  { id: "recent-terminals", label: "Recently opened terminals", def: "Meta+e", section: "Terminal" },
  { id: "quick-open", label: "Quick Open", def: "Alt+p", section: "Files" },
  { id: "toggle-problems", label: "Problems panel", def: "Alt+Shift+p", section: "Files" },
  { id: "conversation-outline", label: "Outline", def: "Alt+o", section: "General" },
];
const FILE_HISTORY_SHORTCUT_ACTIONS = new Set([
  "file-history-previous-change", "file-history-next-change", "file-history-apply-change",
]);
const VSCODE_KEYBINDINGS = [
  { id: "new-terminal", label: "New terminal", def: "Ctrl+Alt+b", section: "Terminal" },
  { id: "close-item", label: "Close active terminal", def: "Ctrl+Alt+Backspace", section: "Terminal" },
  { id: "fork-terminal", label: "Fork active terminal", def: "Ctrl+Alt+Shift+b", section: "Terminal" },
  { id: "restart-terminal", label: "Restart active terminal", def: "Ctrl+Alt+Shift+r", section: "Terminal" },
  { id: "restore-last-closed-terminal", label: "Restore last closed terminal", def: "Ctrl+Alt+Shift+t", section: "Terminal" },
  { id: "resync-terminal", label: "Resync active terminal content", def: "Ctrl+Alt+r", section: "Terminal" },
  { id: "prev-terminal", label: "Previous terminal", def: "Ctrl+Alt+ArrowUp", section: "Terminal" },
  { id: "next-terminal", label: "Next terminal", def: "Ctrl+Alt+ArrowDown", section: "Terminal" },
  { id: "session-info", label: "Show active terminal info", def: "Ctrl+Alt+i", section: "Terminal" },
  { id: "open-terminal-new-tab", label: "Open active terminal in a new browser tab", def: "Ctrl+Alt+o", section: "Terminal" },
  { id: "toggle-diagnostics-recording", label: "Record diagnostics for a bug report", def: "Ctrl+Alt+Shift+k", section: "Terminal" },
  { id: "toggle-notebook", label: "Quick notebook", def: "Ctrl+Alt+n", section: "General" },
  { id: "open-files-new-tab", label: "Open files in a new browser tab", def: "Ctrl+Alt+d", section: "Files" },
  { id: "open-search-new-tab", label: "Open file search in a new browser tab", def: "Ctrl+Alt+f", section: "Files" },
  { id: "toggle-history", label: "Switch terminal / transcript", def: "Ctrl+Alt+m", section: "General" },
  { id: "select-terminal-all", label: "Select all terminal text", def: "Ctrl+Alt+Shift+a", section: "Terminal" },
  { id: "vscode-refresh", label: "Refresh TermDeck", def: "Ctrl+r", section: "General" },
  { id: "vscode-reload", label: "Reload TermDeck webview", def: "Ctrl+Shift+r", section: "General" },
];
const REFERENCE_KEYS = [
  { keys: `${PRIMARY_MODIFIER_DISPLAY}[ / ${PRIMARY_MODIFIER_DISPLAY}]`, label: "Browser back / forward (last-clicked navigation)", section: "General" },
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌃⇧F" : "Ctrl+Shift+F", label: "Focus file-content search", section: "Files" },
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌃⇧Space" : "Ctrl+Shift+Space", label: "Open file browser/search", section: "Files" },
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌃R / ⌃M / ⌘⌫" : "Ctrl+R / Ctrl+M / Ctrl+Backspace", label: "Rename / move / delete selected tree file", section: "Files" },
];
const VSCODE_REFERENCE_KEYS = [
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌘⇧P" : "Ctrl+Shift+P", label: "Open VS Code Command Palette", section: "General" },
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌘⇧E" : "Ctrl+Shift+E", label: "Open VS Code Explorer", section: "Files" },
  { keys: IS_MAC_KEYBOARD_PLATFORM ? "⌘W" : "Ctrl+W", label: "Close editor tab", section: "General" },
];
function parseModeFlag(raw) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw === 1;
  const value = String(raw || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return false;
}
const ALWAYS_EXCLUDED = TermDeckFileBrowser.alwaysExcluded;
const STATS_POLL_MS = 5000;
const STAT_HISTORY_MAX = 48;
const FONT_MIN = 8, FONT_MAX = 32;
const FONT_SIZE_SETTING_DEFINITIONS = [
  { key: "sidebar_font_size", label: "Terminal list" }, { key: "project_font_size", label: "Project title" },
  { key: "terminal_icon_size", label: "Terminal icons" }, { key: "terminal_font_size", label: "Terminal" },
  { key: "ui_font_size", label: "Status line" }, { key: "system_font_size", label: "Menus / lists" }, { key: "code_font_size", label: "Code" },
  { key: "files_tab_font_size", label: "File tabs" },
  { key: "bottom_font_size", label: "UI icons / spacing" }, { key: "diff_font_size", label: "Diff" },
  { key: "tree_font_size", label: "Tree / search" },
];
const RECENT_FILES_MIN_REFRESH_MS = 5000;
const RECENT_FILES_EVENT_DEBOUNCE_MS = 2000;
const FILE_TREE_WS_ROUTE = "/ws/files";
const FILE_TREE_CHANGED = "file_tree_changed";
// Answers xterm gives to queries it meets in a REPLAYED recording. The program that asked is long
// gone, so an answer sent now lands in whatever is at the prompt: a shell typed "12;2$y" eight times
// over, once per reconnect, from a cursor-blink mode query (DECRQM) that only the cursor-position and
// device-attribute forms below used to cover. Mode reports ($y), status reports (n) and keyboard-flag
// reports (u) are answers too, as are DCS and OSC replies.
const QUERY_RESPONSE_RE = /^(?:\x1b\[[?>=]?[\d;]*[Rcnu]|\x1b\[\?[\d;]*\$y|\x1bP[\s\S]*?\x1b\\|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))$/;
// The terminal's OWN replies -- focus in/out, device-attribute and cursor-position answers, mouse
// reports, DCS/OSC responses. Everything else on the input channel is a person: letters and Enter, but
// also the arrow keys used to navigate a prompt. Mirrors the server's _TERMINAL_REPLY_RE.
const TERMINAL_REPLY_RE = /\x1b\[[IO]|\x1b\[[0-9;]*n|\x1b\[[?>][0-9;]*c|\x1b\[[0-9;]*R|\x1b\[\?[0-9;]*\$y|\x1b\[\?[0-9;]*u|\x1b\[M[\s\S]{3}|\x1b\[<[0-9;]*[Mm]|\x1bP[\s\S]*?\x1b\\|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const PATH_LINK_RE = /(?:~\/|\.{1,2}\/|\/)?[\w@%+=.-]+(?:\/[\w@%+=.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+){0,2}/g;
// A web address in plain text. Without this the path pattern read the host as a file:
// "https://cisco.wd5.myworkdayjobs.com/Cisco_Careers/..." opened "/cisco.wd5.myworkdayjobs.com".
const WEB_URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;

function webUrlRanges(text) {
  const ranges = [];
  for (const match of String(text || "").matchAll(WEB_URL_RE)) {
    let url = match[0];
    // Sentence punctuation after a link is not part of it, and neither is a closing bracket it never opened.
    for (;;) {
      const last = url.slice(-1);
      if (/[.,;:!?'"]/.test(last)) url = url.slice(0, -1);
      else if (last === ")" && url.split("(").length < url.split(")").length) url = url.slice(0, -1);
      else if (last === "]" && url.split("[").length < url.split("]").length) url = url.slice(0, -1);
      else break;
    }
    if (url.length > "https://".length) ranges.push({ start: match.index, end: match.index + url.length, url });
  }
  return ranges;
}

const KNOWN_EXTS = new Set(["py", "md", "json", "js", "ts", "tsx", "css", "html", "sh", "zsh", "txt", "yaml", "yml",
  "toml", "csv", "log", "plist", "sql", "xml", "ini", "cfg", "lock", "ipynb", "rs", "go", "c", "h", "cpp", "hpp", "java"]);
const MATERIAL_ICONS_BASE = "/static/vendor/material-icons/icons/";
// Folder rows use a plain grey outline rather than a Material folder variant: the tree already carries
// colour on the FILE icons, so a coloured folder on every row competed with them for attention. Local
// SVGs (static/icons) instead of the vendored set, because none of its 225 folder variants is neutral.
const TERMDECK_ICONS_BASE = "/static/icons/";
const FOLDER_ICON_CLOSED = `${TERMDECK_ICONS_BASE}folder.svg`;
const FOLDER_ICON_OPEN = `${TERMDECK_ICONS_BASE}folder-open.svg`;
const MATERIAL_ICONS_MAP_URL = "/static/vendor/material-icons/dist/material-icons.json";
const HAS_VSCODE_WEBVIEW_API = typeof acquireVsCodeApi === "function";
const IS_VSCODE_EMBEDDED = window.parent !== window;
const HOST_HINT = String(location.host || "").toLowerCase();
const PATH_HINT = String(location.pathname || "").toLowerCase();
const LOCATION_HINT = String(location.href || "").toLowerCase();
const LOCATION_PARAMS = new URLSearchParams(location.search);
const SESSION_METADATA_FIELDS = Object.freeze({ description: "description", termdeckUrl: "termdeck_url", termdeckUrlPath: "termdeck_url_path" });
const WORKSPACE_ROOT_QUERY = LOCATION_PARAMS.get("workspace_root") || "";
const IS_PROJECT_NAVIGATION_PATH = /^\/[pfg]\/[^/]+\/[^/]+\/.+/.test(location.pathname);
if (location.hash && !IS_PROJECT_NAVIGATION_PATH) {
  const hash = location.hash.replace(/^#/, "");
  for (const [key, value] of new URLSearchParams(hash)) {
    LOCATION_PARAMS.set(key, value);
  }
}
const VS_CODE_PARAM = String(LOCATION_PARAMS.get("vscode") || "").toLowerCase();
const NATIVE_VSCODE_PARAM = String(LOCATION_PARAMS.get("native_terminal") || "").toLowerCase();
const VSCODE_EDITOR_PARAM = String(LOCATION_PARAMS.get("termdeck_editor") || "").toLowerCase();
const VSCODE_EDITOR_MODE = ["1", "true", "yes", "on"].includes(VSCODE_EDITOR_PARAM);
const REFERRER_HINT = String(document.referrer || "").toLowerCase();
const REFERRER_IS_VSCODE = /vscode-(webview|resource)|vscode-(?:assets|file)/.test(REFERRER_HINT) ||
  REFERRER_HINT.includes("vscode-webview://") || REFERRER_HINT.includes("vscode-resource:");
const URL_HINTS_VSCODE = LOCATION_HINT.includes("vscode-webview") ||
  LOCATION_HINT.includes("vscode-resource") || HOST_HINT.includes("vscode-webview") || PATH_HINT.includes("vscode-webview");
const VS_CODE_MODE = HAS_VSCODE_WEBVIEW_API || IS_VSCODE_EMBEDDED || URL_HINTS_VSCODE || (VS_CODE_PARAM &&
  ["1", "true", "yes", "on"].includes(VS_CODE_PARAM)) ||
  (NATIVE_VSCODE_PARAM && ["1", "true", "yes", "on"].includes(NATIVE_VSCODE_PARAM)) ||
  REFERRER_IS_VSCODE;
const NATIVE_VSCODE_MODE = VS_CODE_MODE &&
  (NATIVE_VSCODE_PARAM ? ["1", "true", "yes", "on"].includes(NATIVE_VSCODE_PARAM) : true);
const makeTerminalTheme = (background, foreground, cursor, selectionBackground, ansi) => {
  const [black, red, green, yellow, blue, magenta, cyan, white, brightBlack, brightRed, brightGreen,
    brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = ansi;
  return { background, foreground, cursor, selectionBackground,
    selectionInactiveBackground: selectionBackground,
    selectionForeground: foreground, black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite };
};
const rgbaThemeColor = (color, alpha) => {
  const match = String(color || "").match(/^#([0-9a-f]{6})$/i);
  if (!match) return color;
  const value = Number.parseInt(match[1], 16);
  return `rgba(${value >> 16}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
};
const monacoThemeColor = (color) => {
  const value = String(color || "").trim();
  const hex = value.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (hex) return `#${hex[1]}${hex[2] || "ff"}`;
  const rgba = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (!rgba) return "#00000000";
  const alpha = Math.round((rgba[4] == null ? 1 : Number(rgba[4])) * 255).toString(16).padStart(2, "0");
  return `#${[rgba[1], rgba[2], rgba[3]].map((channel) => Number(channel).toString(16).padStart(2, "0")).join("")}${alpha}`;
};
// A softer version of a theme colour, for surfaces that should register without claiming attention.
const fadedThemeColor = (color, factor) => {
  const hex = monacoThemeColor(color);
  const alpha = Math.round(Number.parseInt(hex.slice(7, 9), 16) * factor);
  return `${hex.slice(0, 7)}${Math.max(0, Math.min(255, alpha)).toString(16).padStart(2, "0")}`;
};
const makeTheme = (id, label, kind, colors, ansi, monacoBase = kind === "light" ? "vs" : "vs-dark") => {
  const activeBackground = colors.activeBg || rgbaThemeColor(colors.accent, 0.14);
  const activeBorder = colors.activeBorder || rgbaThemeColor(colors.accent, 0.45);
  const lineHighlightBackground = fadedThemeColor(colors.activeBg || rgbaThemeColor(colors.accent, 0.14), 0.85);
  const treeSelectedBackground = colors.treeSelectedBg || rgbaThemeColor(colors.accent, 0.17);
  const treeSelectedBorder = colors.treeSelectedBorder || rgbaThemeColor(colors.accent, 0.48);
  const terminalBackground = colors.term || colors.bg;
  const terminalForeground = colors.terminalForeground || colors.text;
  return {
    id, label, kind, monacoBase,
    css: {
      "--bg": colors.bg, "--panel": colors.panel, "--panel2": colors.panel2, "--border": colors.border,
      "--text": colors.text, "--dim": colors.dim, "--accent": colors.accent, "--working-blue": colors.working || colors.accent,
      "--sidebar-text-color": colors.sidebar || colors.text, "--green": colors.green, "--red": colors.red,
      "--term-bg": colors.term || colors.bg, "--term-text": terminalForeground, "--term-blue": ansi[12],
      "--term-cyan": ansi[14], "--term-green": ansi[10], "--term-yellow": ansi[11], "--term-magenta": ansi[13],
      "--scroll-thumb": colors.scroll || colors.border,
      "--scroll-thumb-hover": colors.scrollHover || colors.accent, "--active-bg": activeBackground,
      "--active-border": activeBorder, "--active-text": colors.activeText || colors.text,
      "--line-highlight": lineHighlightBackground,
      "--tree-selected-bg": treeSelectedBackground, "--tree-selected-border": treeSelectedBorder,
    },
    terminal: makeTerminalTheme(terminalBackground, terminalForeground, colors.cursor || colors.accent,
      colors.selection || activeBorder, ansi),
    monacoColors: {
      "editor.background": monacoThemeColor(colors.monacoBg || terminalBackground), "editor.foreground": monacoThemeColor(colors.text),
      "editorGutter.background": monacoThemeColor(colors.monacoBg || terminalBackground), "editorLineNumber.foreground": monacoThemeColor(colors.dim),
      "editorLineNumber.activeForeground": monacoThemeColor(colors.accent), "editor.selectionBackground": monacoThemeColor(colors.selection || activeBorder),
      "editorCursor.foreground": monacoThemeColor(colors.cursor || colors.accent),
      // The line the cursor is on marks itself with a faint tint and no outline: at the full active
      // colour, with a border top and bottom, it read as a selection rather than as the caret's line.
      "editor.lineHighlightBackground": lineHighlightBackground, "editor.lineHighlightBorder": "#00000000",
      "editorIndentGuide.background1": monacoThemeColor(colors.border), "editorIndentGuide.activeBackground1": monacoThemeColor(activeBorder),
      // The same thumb the rest of the app uses, so the editor's scrollbar is not a different object
      // from the terminal's (see ::-webkit-scrollbar in style.css).
      "scrollbarSlider.background": monacoThemeColor(colors.scroll || colors.border),
      "scrollbarSlider.hoverBackground": monacoThemeColor(colors.scrollHover || colors.accent),
      "scrollbarSlider.activeBackground": monacoThemeColor(colors.scrollHover || colors.accent),
      "editorOverviewRuler.border": "#00000000",
    },
  };
};
const THEME_DEFINITIONS = [
  makeTheme("dark", "Nord dark", "dark",
    { bg: "#0b0e12", panel: "#12161c", panel2: "#1a2029", border: "#232a35", text: "#d5dbe5", terminalForeground: "#d8dee9", dim: "#7a8494", accent: "#5ccfe6", working: "#83e6ff", green: "#9fe8a2", red: "#f28779", term: "#0a0c10", monacoBg: "#101418", cursor: "#8fbcbb", selection: "#3b4252", scroll: "#2b3440", scrollHover: "#3d4856", activeBg: "rgba(92, 207, 230, 0.13)", activeBorder: "rgba(92, 207, 230, 0.4)", activeText: "#eaf6f9", treeSelectedBg: "rgba(4, 57, 94, 0.55)", treeSelectedBorder: "rgba(0, 122, 204, 0.45)" },
    ["#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0", "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4"]),
  makeTheme("nord-vivid", "Nord dark vivid", "dark",
    { bg: "#0b0e12", panel: "#12161c", panel2: "#1a2029", border: "#2c3441", text: "#e2e8f0", terminalForeground: "#e5e9f0", dim: "#929fb3", accent: "#67e8f9", working: "#8befff", green: "#7ee787", red: "#ff6b81", term: "#0a0c10", monacoBg: "#101418", cursor: "#8befff", selection: "#3b4961", scroll: "#344052", scrollHover: "#4b5b72", activeBg: "rgba(103, 232, 249, 0.15)", activeBorder: "rgba(103, 232, 249, 0.48)", activeText: "#f3fbff", treeSelectedBg: "rgba(71, 148, 255, 0.22)", treeSelectedBorder: "rgba(103, 232, 249, 0.52)" },
    ["#3b4252", "#ff6b81", "#7ee787", "#f6c85f", "#82aaff", "#c792ea", "#67e8f9", "#e5e9f0", "#6272a4", "#ff8296", "#9bf6a5", "#ffe08a", "#9bbcff", "#d8a8ff", "#8befff", "#ffffff"]),
  makeTheme("light", "GitHub light", "light",
    { bg: "#f2f4f7", panel: "#ffffff", panel2: "#e9edf2", border: "#d4dbe3", text: "#24292f", terminalForeground: "#1f2328", dim: "#6b7580", accent: "#0969da", green: "#1a7f37", red: "#cf222e", term: "#ffffff", cursor: "#0969da", selection: "#b6d7fb", scroll: "#c7cfd8", scrollHover: "#aab2c0", activeBg: "rgba(9, 105, 218, 0.1)", activeBorder: "rgba(9, 105, 218, 0.35)", activeText: "#0a3069", treeSelectedBg: "rgba(9, 105, 218, 0.12)", treeSelectedBorder: "rgba(9, 105, 218, 0.3)" },
    ["#24292f", "#cf222e", "#116329", "#4d2d00", "#0969da", "#8250df", "#1b7c83", "#6e7781", "#57606a", "#a40e26", "#1a7f37", "#633c01", "#218bff", "#a475f9", "#3192aa", "#8c959f"]),
  makeTheme("mac-terminal", "macOS terminal", "dark",
    { bg: "#202124", panel: "#292a2d", panel2: "#343539", border: "#484a50", text: "#f1f3f4", dim: "#a9adb5", accent: "#7dd3fc", working: "#86efac", green: "#8bd49c", red: "#ff8a80", term: "#1e1f22", cursor: "#f1f3f4", selection: "#4b5563" },
    ["#303238", "#ff8a80", "#8bd49c", "#ffe082", "#82b1ff", "#cf93d9", "#80cbc4", "#f1f3f4", "#6b7078", "#ff5252", "#69f0ae", "#ffd740", "#448aff", "#e040fb", "#64ffda", "#ffffff"]),
  makeTheme("github-dark", "GitHub dark", "dark",
    { bg: "#0d1117", panel: "#161b22", panel2: "#21262d", border: "#30363d", text: "#c9d1d9", dim: "#8b949e", accent: "#58a6ff", working: "#79c0ff", green: "#7ee787", red: "#ff7b72", term: "#0d1117", cursor: "#58a6ff", selection: "#264f78" },
    ["#484f58", "#ff7b72", "#7ee787", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4", "#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc"]),
  makeTheme("one-dark", "One Dark", "dark",
    { bg: "#1e2127", panel: "#282c34", panel2: "#313640", border: "#3e4451", text: "#abb2bf", dim: "#7f848e", accent: "#61afef", working: "#56b6c2", green: "#98c379", red: "#e06c75", term: "#1e2127", cursor: "#61afef", selection: "#3e4451" },
    ["#545862", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#abb2bf", "#7f848e", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#ffffff"]),
  makeTheme("monokai", "Monokai", "dark",
    { bg: "#272822", panel: "#2d2e27", panel2: "#3e3d32", border: "#5a594f", text: "#f8f8f2", dim: "#a6a69c", accent: "#a6e22e", working: "#66d9ef", green: "#a6e22e", red: "#f92672", term: "#272822", cursor: "#f8f8f0", selection: "#49483e" },
    ["#272822", "#f92672", "#a6e22e", "#f4bf75", "#66d9ef", "#ae81ff", "#a1efe4", "#f8f8f2", "#75715e", "#f92672", "#a6e22e", "#f4bf75", "#66d9ef", "#ae81ff", "#a1efe4", "#f9f8f5"]),
  makeTheme("dracula", "Dracula", "dark",
    { bg: "#282a36", panel: "#303241", panel2: "#3a3c4e", border: "#4b4d60", text: "#f8f8f2", dim: "#a7a9be", accent: "#bd93f9", working: "#8be9fd", green: "#50fa7b", red: "#ff5555", term: "#282a36", cursor: "#f8f8f2", selection: "#44475a" },
    ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#8be9fd", "#bd93f9", "#8be9fd", "#f8f8f2", "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#a4ffff", "#d6acff", "#a4ffff", "#ffffff"]),
  makeTheme("solarized-dark", "Solarized dark", "dark",
    { bg: "#002b36", panel: "#073642", panel2: "#0b4654", border: "#1b5965", text: "#839496", dim: "#657b83", accent: "#2aa198", working: "#268bd2", green: "#859900", red: "#dc322f", term: "#002b36", cursor: "#2aa198", selection: "#174b55" },
    ["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#586e75", "#cb4b16", "#b4c342", "#c9a400", "#458bd2", "#d33682", "#2aa198", "#fdf6e3"]),
  makeTheme("solarized-light", "Solarized light", "light",
    { bg: "#fdf6e3", panel: "#eee8d5", panel2: "#e6dfcb", border: "#d8cfb9", text: "#586e75", dim: "#839496", accent: "#268bd2", green: "#859900", red: "#dc322f", term: "#fdf6e3", cursor: "#268bd2", selection: "#c9dff0" },
    ["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#586e75", "#cb4b16", "#b4c342", "#c9a400", "#458bd2", "#d33682", "#2aa198", "#fdf6e3"]),
  makeTheme("gruvbox-dark", "Gruvbox dark", "dark",
    { bg: "#282828", panel: "#32302f", panel2: "#3c3836", border: "#504945", text: "#ebdbb2", dim: "#a89984", accent: "#83a598", working: "#8ec07c", green: "#b8bb26", red: "#fb4934", term: "#282828", cursor: "#ebdbb2", selection: "#504945" },
    ["#3c3836", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984", "#7c6f64", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2"]),
  makeTheme("gruvbox-light", "Gruvbox light", "light",
    { bg: "#fbf1c7", panel: "#f2e5bc", panel2: "#ebdbb2", border: "#d5c4a1", text: "#3c3836", dim: "#7c6f64", accent: "#076678", green: "#79740e", red: "#9d0006", term: "#fbf1c7", cursor: "#076678", selection: "#d5e5e8" },
    ["#3c3836", "#9d0006", "#79740e", "#b57614", "#076678", "#8f3f71", "#427b58", "#7c6f64", "#928374", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#ebdbb2"]),
  makeTheme("tokyo-night", "Tokyo Night", "dark",
    { bg: "#16161e", panel: "#1f2335", panel2: "#292e42", border: "#3b4261", text: "#c0caf5", dim: "#7982a9", accent: "#7aa2f7", working: "#7dcfff", green: "#9ece6a", red: "#f7768e", term: "#16161e", cursor: "#7aa2f7", selection: "#283457" },
    ["#15161e", "#f7768e", "#41a6b5", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#7982a9", "#414868", "#ff7a93", "#73daca", "#ff9e64", "#8db0ff", "#c7a0ff", "#a4daff", "#acb0d0"]),
  makeTheme("catppuccin-mocha", "Catppuccin mocha", "dark",
    { bg: "#11111b", panel: "#181825", panel2: "#313244", border: "#45475a", text: "#cdd6f4", dim: "#9399b2", accent: "#89b4fa", working: "#74c7ec", green: "#a6e3a1", red: "#f38ba8", term: "#11111b", cursor: "#f5e0e6", selection: "#45475a" },
    ["#45475a", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de", "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#a6adc8"]),
  makeTheme("catppuccin-latte", "Catppuccin latte", "light",
    { bg: "#eff1f5", panel: "#e6e9ef", panel2: "#dce0e8", border: "#bcc0cc", text: "#4c4f69", dim: "#7c7f93", accent: "#1e66f5", green: "#40a02b", red: "#d20f39", term: "#eff1f5", cursor: "#1e66f5", selection: "#cbd7f5" },
    ["#5c5f77", "#d20f39", "#40a02b", "#df8e1d", "#1e66f5", "#8839ef", "#179299", "#acb0be", "#6c6f85", "#d20f39", "#40a02b", "#df8e1d", "#1e66f5", "#8839ef", "#179299", "#bcc0cc"]),
  makeTheme("rose-pine", "Rosé Pine", "dark",
    { bg: "#191724", panel: "#1f1d2e", panel2: "#26233a", border: "#403d52", text: "#e0def4", dim: "#908caa", accent: "#c4a7e7", working: "#9ccfd8", green: "#9ccfd8", red: "#eb6f92", term: "#191724", cursor: "#c4a7e7", selection: "#403d52" },
    ["#26233a", "#eb6f92", "#9ccfd8", "#f6c177", "#31748f", "#c4a7e7", "#ebbcba", "#e0def4", "#6e6a86", "#eb6f92", "#9ccfd8", "#f6c177", "#31748f", "#c4a7e7", "#ebbcba", "#e0def4"]),
  makeTheme("ayu-dark", "Ayu dark", "dark",
    { bg: "#0b0e14", panel: "#11151c", panel2: "#1b212b", border: "#303846", text: "#bfbdb6", dim: "#7d8799", accent: "#e6b450", working: "#59c2ff", green: "#aad94c", red: "#f07178", term: "#0b0e14", cursor: "#e6b450", selection: "#273747" },
    ["#0b0e14", "#f07178", "#aad94c", "#e6b450", "#59c2ff", "#d2a6ff", "#95e6cb", "#bfbdb6", "#565b66", "#ff8f8f", "#c2d94c", "#ffb454", "#73d0ff", "#dfbfff", "#a8e6cf", "#f8f8f2"]),
  makeTheme("ayu-light", "Ayu light", "light",
    { bg: "#fafafa", panel: "#f3f4f5", panel2: "#e7e9eb", border: "#cfd3d8", text: "#5c6166", dim: "#8a9199", accent: "#399ee6", green: "#86b300", red: "#ed9366", term: "#fafafa", cursor: "#399ee6", selection: "#cfe8f8" },
    ["#5c6166", "#f07171", "#86b300", "#f2ae49", "#399ee6", "#a37acc", "#4cbf99", "#fafafa", "#8a9199", "#f07171", "#86b300", "#f2ae49", "#399ee6", "#a37acc", "#4cbf99", "#ffffff"]),
  makeTheme("high-contrast", "High contrast", "dark",
    { bg: "#000000", panel: "#080808", panel2: "#171717", border: "#777777", text: "#ffffff", dim: "#c7c7c7", accent: "#00ffff", working: "#ffff00", green: "#00ff66", red: "#ff5555", term: "#000000", cursor: "#ffffff", selection: "#444444" },
    ["#000000", "#ff5555", "#00ff66", "#ffff00", "#55aaff", "#ff55ff", "#00ffff", "#ffffff", "#777777", "#ff7777", "#55ff88", "#ffff77", "#77bbff", "#ff77ff", "#77ffff", "#ffffff"], "hc-black"),
];
const THEME_BY_ID = Object.fromEntries(THEME_DEFINITIONS.map((theme) => [theme.id, theme]));

class TermdeckApp {
  constructor() {
    // First, before anything below reaches for an element: defined further down, the project label
    // set from the address threw, the app never started, and every page stuck at "Loading…".
    this.$ = (id) => document.getElementById(id);
    this.vscodeMode = VS_CODE_MODE;
    this.nativeVscodeMode = NATIVE_VSCODE_MODE;
    this.vscodeEditorMode = VSCODE_EDITOR_MODE;
    this.vscodeWorkspaceRoot = WORKSPACE_ROOT_QUERY || "";
    this.vscodeProjectName = "";
    document.body.classList.toggle("vscode-mode", this.vscodeMode);
    document.body.classList.toggle("vscode-native-mode", this.nativeVscodeMode);
    document.body.classList.toggle("vscode-editor-mode", this.vscodeEditorMode);
    this.hostStatePatched = false;
    this.handleHostMessageBound = this.handleHostMessage.bind(this);
    this.sessions = [];
    this.closedSessions = [];
    this.agentSpecs = AGENT_SPEC_DEFAULTS;
    this.agentRunStartedAt = new Map();
    this.initialLoadComplete = false;
    this.initialPageContentReady = false;
    this.views = new Map();
    this.transcriptSessionStates = new Map();
    this.openFiles = new Map();
    this.markdownFileViews = new Set();
    this.markdownFileViewScroll = new Map();
    // What the rendered document was made from, so a file rewritten with the same text is left alone.
    this.markdownFileViewRendered = { key: "", source: null };
    this.markdownFileViewListener = null;
    this.markdownFileViewModel = null;
    this.markdownFileViewRenderTimer = 0;
    this.lspClient = null;
    this.openFilesPersistPromise = Promise.resolve();
    // Per project, the open files this window has already told the server about: what it opens and
    // closes is written, and files opened in another window are left alone.
    this.persistedOpenFiles = new Map();
    // The opens and closes it has sent and not heard back about, so a second save in the same breath
    // knows what the first one already said.
    this.pendingOpenFileChanges = [];
    this.sidebarSelectedFileKeys = new Set();
    this.sidebarFileSelectionAnchorKey = null;
    this.activeId = null;
    this.activeFileKey = null;
    this.fileHistoryOpen = false;
    this.fileHistoryTabKey = null;
    this.fileHistoryLoadedKey = null;
    this.fileHistorySidebarVisible = false;
    this.fileHistoryMode = "all";
    this.fileHistorySelections = [];
    this.fileHistoryVersions = [];
    this.fileHistoryItems = [];
    this.fileHistoryLoadGeneration = 0;
    this.fileHistoryComparisonTimer = 0;
    this.fileHistoryDiffEditor = null;
    this.fileHistoryCurrentEditor = null;
    this.fileHistoryTransientModels = new Set();
    this.fileHistoryActiveComparison = null;
    this.fileHistoryDiffBlocks = [];
    this.fileHistoryDiffBlockIndex = -1;
    this.fileHistoryDiffPending = false;
    this.historyOpen = false;
    this.historySlashMenuIndex = -1;
    this.historySlashMenuMatches = [];
    this.terminalLayoutTransitionGeneration = 0;
    this.terminalLayoutTransitioning = false;
    this.historyRefreshTimer = 0;
    this.historyLoadBusy = false;
    this.historyWs = null;
    this.historyWsReconnectTimer = 0;
    this.historyStreamSessionId = null;
    this.historyStreamRestoreScroll = false;
    this.historyManualRefreshSessionId = "";
    this.historySnapshotBuffers = new Map();
    this.historyTurnsBySession = new Map();
    this.historyScrollBySession = new Map();
    this.historyLiveTurnsBySession = new Map();
    this.historyCommandResultsBySession = new Map();
    this.historyOlderTurnsBySession = new Map();
    this.historyBeforeBySession = new Map();
    this.historyHasMoreBySession = new Map();
    this.historyOlderLoadBusy = false;
    this.historyTopLoadObserver = null;
    this.historyBackgroundLoadTimer = 0;
    this.historyBackgroundLoadSessionId = "";
    this.historyFilteredLoadTimer = 0;
    this.historyStreamFresh = false;
    this.historyRevisions = new Map();
    this.historyPendingPrompts = new Map();
    this.historyPendingPromptSequence = 0;
    this.pendingPromptRecheckTimer = 0;
    this.historyFingerprint = "";
    this.historyTurns = [];
    this.historyRenderedTurns = [];
    this.historyLoaded = false;
    // Code edits start folded. Their summary names the files and the lines changed, which is what a
    // reader scanning a transcript is after; the diff itself is a wall of text between them and the next
    // thing the agent said, and it is one click away.
    this.historyEditsCollapsed = true;
    this.historyFilters = { hidePrompts: false, promptsOnly: false, responsesOnly: false, hideThinking: false, codeOnly: false, foldRepetitive: false };
    this.headerPickerActiveIndices = { project: 0, worktree: 0 };
    this.closedExpanded = false;
    this.restoreLastClosedTerminalBusy = false;
    this.restoreLastClosedTerminalNeedsConfirmation = false;
    this.closedDisplayLimit = CLOSED_SESSIONS_INITIAL_DISPLAY;
    this.terminalSearchText = "";
    this.terminalSearchEditorOpen = false;
    this.terminalSearchFocusIndex = -1;
    this.sidebarAnimationVisibilityObserver = null;
    this.settings = { ...SETTINGS_DEFAULTS };
    this.persistedSettings = { ...SETTINGS_DEFAULTS };
    this.readOnlyMode = false;
    this.sessionDescriptionEditingId = "";
    this.sessionDescriptionSaveTimer = 0;
    this.fontSampleSelectionIndex = 0;
    this.fontSampleReturnFocus = null;
    this.saveTimer = null;
    this.settingsSavePromise = Promise.resolve();
    this.projectStateSavePromise = Promise.resolve();
    this.treeRoot = null;
    this.treeDirs = new Map();
    this.treeReloadPromise = null;
    this.expandedDirs = new Set();
    this.treePollBusy = false;
    this.treeWs = null;
    this.treeWsRoot = "";
    this.treeWsReconnectTimer = 0;
    this.treeEventRefreshTimer = 0;
    this.treeChangedDirectories = new Set();
    this.treeChangedEntries = new Map();
    this.gitSideGeneration = 0;
    this.gitSideState = null;
    this.gitPanelView = "changes";
    this.gitSelectedPaths = new Set();
    this.gitSelectionRoot = "";
    this.gitSelectionExplicitlyCleared = false;
    this.gitSelectionAnchorPath = "";
    this.gitFocusedFile = null;
    this.gitReviewOpen = false;
    this.gitPendingReview = null;
    this.gitReviewDiffEditor = null;
    this.gitReviewTextEditor = null;
    this.gitReviewModels = [];
    this.gitReviewGeneration = 0;
    this.gitReviewDiffIndex = -1;
    this.gitReviewDiffPending = false;
    this.gitReviewSideBySide = true;
    this.gitConflictReview = null;
    this.gitConflictSource = "theirs";
    this.gitConflictResolutionInProgress = false;
    this.gitGraphGeneration = 0;
    this.gitExpandedCommitId = "";
    this.gitCommitDetails = new Map();
    this.gitCommitDetailGeneration = 0;
    this.gitHistoryLimit = 25;
    this.gitHistoryScopePaths = [];
    this.gitPendingHistoryScope = null;
    this.gitHistoryQuery = "";
    this.gitHistoryFilters = { author: "", since: "", until: "", revision: "", path: "" };
    this.gitHistoryFiltersOpen = false;
    this.gitHistorySearchTimer = 0;
    this.gitGraphPathsKey = "";
    this.gitGraphError = "";
    this.gitComparison = null;
    this.gitPullRequestRoot = "";
    this.gitPullRequestState = "open";
    this.gitPullRequests = [];
    this.gitPullRequestDetail = null;
    this.gitPullRequestLoading = false;
    this.gitPullRequestLoaded = false;
    this.gitPullRequestError = "";
    this.gitPullRequestGeneration = 0;
    this.gitStashesCollapsed = localStorage.getItem("termdeck.git_stashes_collapsed") === "1";
    this.recentFiles = [];
    this.recentFilesRoot = null;
    this.recentFilesFingerprint = "";
    this.recentFilesBusy = false;
    this.recentFilesFetchedAt = 0;
    this.recentFilesExpanded = false;
    this.recentFilesWs = null;
    this.recentFilesWsRoot = "";
    this.recentFilesWsReconnectTimer = 0;
    this.recentFilesEventRefreshTimer = 0;
    this.sideView = "terminals";
    this.filesSidePanelCycleView = null;
    this.filesSidePanelCycleTransition = false;
    this.fileTypeFilterMenuMode = "name";
    const savedFilesTab = localStorage.getItem(FILES_SIDE_PANEL_LAST_TAB_KEY);
    this.lastFilesSidePanelTab = FILES_SIDE_PANEL_TABS.includes(savedFilesTab) ? savedFilesTab : "project";
    this.searchWord = false;
    this.searchCase = false;
    this.searchRegex = false;
    this.nameSearchCase = false;
    this.searchGeneration = 0;
    this.searchHistory = [];
    this.searchHistorySelection = -1;
    this.pendingSearchHistoryState = null;
    this.searchHistoryRecordTimer = 0;
    this.searchSelection = { content: -1, name: -1 };
    this.contentSearchTree = null;
    this.nameSearchTree = null;
    this.treeSearchFilter = null;
    this.terminalSearchMatches = new Map();
    this.terminalSearchClosedMatches = new Map();
    this.terminalTitleSearchResults = [];
    this.historySearchResults = [];
    this.historySearchOperations = false;
    this.terminalSearchGroupSimilar = false;
    this.terminalSearchAbort = null;
    this.terminalSearchTimer = 0;
    this.terminalSearchGroupId = null;
    this.terminalSearchWorktreeId = null;
    this.terminalSearchHoverHideTimer = 0;
    this.pendingHistorySearchNavigation = null;
    this.historySearchNavigationBusy = false;
    this.terminalFindSessionId = "";
    this.terminalFindQuery = "";
    this.terminalFindFallbackMatches = [];
    this.terminalFindFallbackIndex = -1;
    this.nameSearchGeneration = 0;
    this.applyingHistory = false;
    this.lastNavJson = "";
    this.hideInactiveTerminals = false;
    this.sessionActivityAt = new Map();
    this.sessionTitleEls = new Map();
    this.sessionDescriptionEls = new Map();
    this.sessionSpinnerEls = new Map();
    this.sessionActivityEls = new Map();
    this.sessionDraftPenEls = new Map();
    // Activity detail arrives only over the status websocket; /api/sessions doesn't carry it,
    // so it must survive refresh() replacing the session objects (same reason processingStates
    // and sessionModelById are maps, not session fields).
    this.sessionActivityById = new Map();
    this.sessionStatusEls = new Map();
    this.sessionRowEls = new Map();
    this.spawnedChildrenByParent = new Map();
    this.expandedAgentStacks = new Set(this.storedExpandedAgentStacks());
    this.terminalAgeRefreshTimer = 0;
    this.sessionListSignature = "";
    this.dragGroupTimer = 0;
    this.dragGroupTargetKey = null;
    this.dragGroupHoverKey = null;
    this.sidebarSelectedSessionIds = new Set();
    this.sidebarSelectionAnchorId = null;
    // On a phone, a held row starts picking terminals: until it ends, a tap adds or drops one instead of
    // opening it. A finger dragging rows is the touch drag below, and the list waits to redraw until it lands.
    this.mobileSidebarSelecting = false;
    this.mobileSidebarDrag = null;
    this.mobileSidebarRenderDeferred = false;
    this.mobileSidebarPinned = false;
    this.contextMenuTarget = null;
    this.modalGroupId = null;
    this.modalAfterSessionId = null;
    this.worktreeReviewSessionId = null;
    this.revealActiveSessionOnLoad = true;
    this.processingStates = new Map();
    this.processingSince = new Map();
    this.attentionSessions = new Set();
    this.attentionTimers = new Map();
    this.attentionServerStates = new Map();
    this.attentionBellSignature = null;
    // A prompt can be accepted by the PTY before the agent reports
    // processing=true. Keep that hand-off visible in Markdown mode.
    this.historyPendingProcessing = new Map();
    this.processingTimer = 0;
    this.pageTitleFaviconState = "plain";
    this.pageFavicon = document.querySelector('link[rel~="icon"]');
    this.pageFaviconHref = this.pageFavicon?.getAttribute("href") || "/static/favicon.svg";
    this.pageFaviconType = this.pageFavicon?.getAttribute("type") || "image/svg+xml";
    this.viewedCompletedSessions = new Set();
    this.completionSeenAt = new Map();
    // Thinking items the reader has opened past their four-line preview, keyed by turn and position,
    // so a re-render while streaming does not fold them back.
    this.historyThinkingExpandedItems = new Set();
    this.historyPromptExpandedTurns = new Set();
    this.historyCopyActionTurnKey = "";
    this.unreadSessions = new Set();
    this.unreadManualHolds = new Set();
    this.statHistory = [];
    this.editor = null;
    this.secondaryEditor = null;
    this.secondaryDiffEditor = null;
    this.secondaryFileKey = null;
    this.fileInspectorMode = null;
    this.fileBlameGeneration = 0;
    this.fileBlameActiveKey = null;
    this.fileBlameRecordsByLine = new Map();
    this.fileBlameAuthorWidth = 0;
    this.fileBlameLineNumberWidth = 0;
    this.fileBlameDecorationIds = [];
    this.fileGitHunkGeneration = 0;
    this.fileGitHunkDecorationIds = [];
    this.fileGitHunksByLine = new Map();
    this.fileGitHunkRefreshTimer = 0;
    this.fileOutlineTimer = 0;
    this.problemsOpen = false;
    this.problemsRefreshTimer = 0;
    this.quickOpenResults = [];
    this.quickOpenSelection = 0;
    this.quickOpenMode = "all";
    this.quickOpenTimer = 0;
    this.quickOpenGeneration = 0;
    this.conversationOutlineOpen = false;
    this.conversationOutlineSessionId = null;
    this.conversationOutlineTurnsBySession = new Map();
    this.lastSearchFiles = [];
    this.notebookEditor = null;
    this.notebookEditorModels = new Map();
    this.notebookMounted = false;
    this.notebookCopiesOpen = false;
    this.notebookExpandedCopy = null;
    this.notebookSearchIndex = 0;
    this.notebookTitleTimer = 0;
    this.notebookResizePointerId = null;
    this.selectionActionState = null;
    this.selectionCopyHistoryIndex = 0;
    this.selectionActionUpdateFrame = 0;
    this.selectionActionUpdateTimer = 0;
    this.pendingNewAgentSelection = "";
    this.pendingNewAgentSelectionUseHistory = false;
    this.nativeSessionIds = new Set();
    this.sessionModelById = new Map();
    this.historyModelUsageBySession = new Map();
    this.historyModelUsageRequests = new Set();
    // Notes this page has deleted. Arriving project state can still carry them -- the copy on the server
    // is only as new as the last write to land -- and without this they would be put back by the very
    // merge that stops a new note being dropped.
    this.deletedNotebookNoteIds = new Set();
    // Notes made here whose write has not been acknowledged yet. Until it is, arriving state knows
    // nothing about them, so they are the ones worth holding on to.
    this.unsavedNotebookNoteIds = new Set();
    // Notes this page may not write: the server has a newer version than the one this page wrote from,
    // so the note is locked here until it has been refreshed.
    this.notebookNoteConflicts = new Map();
    this.notebookConflictDialogNoteId = "";
    // The versions view of the notebook: which note's versions, which one is selected, and its text.
    this.notebookHistoryOpen = false;
    this.notebookHistoryNoteId = "";
    this.notebookHistoryVersions = [];
    this.notebookHistorySelectedId = 0;
    this.notebookHistoryPreview = "";
    this.notebookErrorTimer = 0;
    // Notes with a write of their own outstanding. Text arriving from elsewhere waits for them.
    this.dirtyNotebookNoteIds = new Set();
    // Text already rescued into a note of its own, so a run of refusals makes one note, not twenty.
    this.rescuedNotebookText = new Map();
    // What this page last wrote for the notebook's own fields, per project, so a save writes the ones
    // that changed and leaves the others alone.
    this.savedNotebookProjectFields = new Map();
    this.selectedTreeRow = null;
    this.iconMap = null;
    this.lastValidNavState = null;
    this.statusWs = null;
    this.statusWsHasConnected = false;
    this.statusWsReconnectTimer = 0;
    this.mobileConnectionWarningTimer = 0;
    this.serverInstanceId = "";
    this.serverVersion = "";
    this.remoteIdleTimeoutMs = 0;
    this.remoteIdleLastInteractionAt = 0;
    this.remoteIdleTimer = 0;
    this.remoteIdleTransitioning = false;
    this.remoteBrowserEmail = "";
    this.remoteIdleActivityHandler = () => this.recordRemoteBrowserActivity();
    this.remoteIdleVisibilityHandler = () => this.handleRemoteBrowserVisibilityChange();
    this.mobileOnlineHandler = () => {
      this.reconnectFocusedConnections();
    };
    this.mobileOfflineHandler = () => this.setMobileConnectionWarning(true, "offline");
    this.focusedConnectionRecoveryHandler = () => this.reconnectFocusedConnections();
    this.layoutFitSettleTimer = 0;
    this.mobileOrientationChangeTimer = 0;
    // True until a scroll says otherwise: an opened transcript sits at its end.
    this.historyReaderAtBottom = true;
    this.mobileViewportResizeHandler = this.syncMobileVisualViewport.bind(this);
    this.mobileOrientationChangeHandler = this.scheduleMobileOrientationChange.bind(this);
    this.mobileOrientationFinishHandler = this.finishMobileOrientationChange.bind(this);
    this.sidebarResizeInProgress = false;
    this.sidebarResizeFinalFitFrame = 0;
    this.activeEditorFocusTimer = 0;
    this.projects = [];
    this.worktrees = [];
    this.worktreeId = "root";
    this.interactionWorktreeId = "root";
    this.renderWorktreeId = null;
    const fileModeRoute = location.pathname.startsWith("/f/");
    const gitModeRoute = location.pathname.startsWith("/g/");
    const projectMatch = location.pathname.match(/^\/[pfg]\/([^/]+)(?:\/([^/]+))?(?:\/(.*))?$/);
    this.projectSlug = projectMatch ? decodeURIComponent(projectMatch[1])
      : this.vscodeEditorMode ? (LOCATION_PARAMS.get("project") || null) : null;
    this.$("project-select-label").textContent = this.projectSlug || "All projects";
    this.requestedWorktreeUrlSegment = projectMatch?.[2] ? decodeURIComponent(projectMatch[2]) : "";
    this.requestedNavigationPath = projectMatch?.[3]
      ? projectMatch[3].split("/").map((segment) => decodeURIComponent(segment)).join("/") : "";
    const urlParams = new URLSearchParams(location.search);
    this.worktreeId = String(urlParams.get("wt") || "root").trim() || "root";
    // Every project page load is a visit: the pickers list the last opened first.
    if (this.projectSlug) this.recordHeaderPickerVisit("project", this.projectSlug);
    if (this.worktreeId !== ALL_WORKTREES_ID) this.recordHeaderPickerVisit("worktree", this.worktreeId);
    const requestedFileView = gitModeRoute ? "git"
      : ["project", "search", "git"].includes(urlParams.get("view")) ? urlParams.get("view") : "project";
    if (urlParams.get("t")) this.initialNav = { kind: "term", id: urlParams.get("t") };
    // Not gated on the route any more: an open diff is ?git_path= on the files route (older addresses put
    // it on /g/, which still arrives here with the same parameters).
    else if (urlParams.get("git_path")) {
      this.initialNav = { kind: "git-diff", path: urlParams.get("git_path"), scope: urlParams.get("git_scope") || "working",
        revision: urlParams.get("git_revision") || "", previous_path: urlParams.get("git_previous_path") || "",
        base: urlParams.get("git_base") || "", target: urlParams.get("git_target") || "" };
    } else if (fileModeRoute && this.requestedNavigationPath && urlParams.has("history")) {
      this.initialNav = { kind: "file-history-path", selector: this.requestedNavigationPath,
        mode: ["all", "local", "git"].includes(urlParams.get("history")) ? urlParams.get("history") : "all",
        selection: (urlParams.get("history_selection") || "").split(",").filter(Boolean), view: requestedFileView };
    }
    else if (urlParams.get("f") && urlParams.has("history")) {
      this.initialNav = { kind: "file-history", key: urlParams.get("f"),
        mode: ["all", "local", "git"].includes(urlParams.get("history")) ? urlParams.get("history") : "all",
        selection: (urlParams.get("history_selection") || "").split(",").filter(Boolean), view: requestedFileView };
    } else if (urlParams.get("f")) {
      this.initialNav = {
        kind: "open-file",
        key: urlParams.get("f"),
        view: requestedFileView,
        return_to: String(urlParams.get("rt") || "").trim(),
      };
    } else if ((fileModeRoute || gitModeRoute) && this.requestedNavigationPath) {
      // A path segment on /g/ is a file, not part of the git route: TermDeck used to put an open file
      // there whenever the Git panel was up, and those addresses are in people's history and bookmarks.
      // They open the file with the Git panel selected, which is what they always meant.
      this.initialNav = { kind: "path", selector: this.requestedNavigationPath, view: requestedFileView };
    } else if (fileModeRoute || gitModeRoute || ["project", "search", "git"].includes(urlParams.get("view"))) {
      this.initialNav = { kind: "files", view: requestedFileView, q: urlParams.get("q") || "" };
    }
    else if (urlParams.get("q")) {
      this.initialNav = { kind: "search", q: urlParams.get("q"), glob: urlParams.get("glob") || "",
                          word: urlParams.get("w") === "1", case_sensitive: urlParams.get("c") === "1",
                          regex: urlParams.get("re") === "1" };
    } else this.initialNav = this.requestedNavigationPath ? { kind: "path", selector: this.requestedNavigationPath } : null;
    this.positionHistoryComposerControls();
    this.ensureDesktopTerminalsHeader();
    this.applyVscodeModeLayout();
  }

  touchMobileLayoutEnabled() {
    return window.matchMedia("(max-width: 900px), (hover: none) and (pointer: coarse)").matches;
  }

  storedExpandedAgentStacks() {
    // Which stacks are open is a per-browser convenience, so it lives in localStorage and a refusal to
    // read it costs a closed stack, not an error.
    try {
      const stored = JSON.parse(localStorage.getItem(EXPANDED_AGENT_STACKS_KEY) || "[]");
      return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  browserBooleanSetting(storageKey, fallback) {
    const stored = localStorage.getItem(storageKey);
    return stored == null ? !!fallback : stored === "1";
  }

  setBrowserBooleanSetting(storageKey, enabled) {
    localStorage.setItem(storageKey, enabled ? "1" : "0");
  }

  initializeBrowserRendererSettings() {
    if (localStorage.getItem(BROWSER_TALL_WEBGL_KEY) == null) {
      this.setBrowserBooleanSetting(BROWSER_TALL_WEBGL_KEY, true);
    }
  }

  mobileDisplayScale() {
    const stored = Number(localStorage.getItem(MOBILE_DISPLAY_SCALE_KEY));
    if (!Number.isFinite(stored) || stored <= 0) return 1;
    return Math.max(MOBILE_DISPLAY_SCALE_MIN, Math.min(MOBILE_DISPLAY_SCALE_MAX, stored));
  }

  displayScale() {
    return this.touchMobileLayoutEnabled() ? this.mobileDisplayScale() : 1;
  }

  scaledSettingSize(key) {
    const configured = this.touchMobileLayoutEnabled() ? SETTINGS_DEFAULTS[key] : this.settings[key];
    const base = Number(configured) || SETTINGS_DEFAULTS[key];
    return Math.round(base * this.displayScale() * 100) / 100;
  }

  setMobileDisplayScale(scale) {
    const previous = this.mobileDisplayScale();
    const normalized = Math.max(MOBILE_DISPLAY_SCALE_MIN, Math.min(MOBILE_DISPLAY_SCALE_MAX,
      Math.round(Number(scale) / MOBILE_DISPLAY_SCALE_STEP) * MOBILE_DISPLAY_SCALE_STEP));
    // Zooming reflows every transcript line while the browser keeps scrollTop in pixels, so the
    // reader used to land somewhere else in the conversation. Anchor on the topmost visible turn
    // and put it back where it was, with its offset scaled the way the text was.
    const body = this.$("history-body");
    const snapshot = body && this.historyOpen && this.historyLoaded && this.activeFileKey === null
      ? this.captureHistoryScroll(body) : null;
    localStorage.setItem(MOBILE_DISPLAY_SCALE_KEY, String(normalized));
    this.applySettings();
    if (snapshot) {
      snapshot.anchorOffset *= previous > 0 ? normalized / previous : 1;
      this.restoreHistoryScroll(body, snapshot);
    }
  }

  syncMobileSidebarIdentity(session = this.session(this.activeId)) {
    const button = this.$("mobile-sidebar-toggle");
    const iconHost = this.$("mobile-sidebar-agent-icon");
    const title = this.$("mobile-sidebar-title");
    const modelHost = this.$("mobile-sidebar-model");
    if (!button || !iconHost || !title || !modelHost) return;
    if (!session) {
      iconHost.replaceChildren();
      title.textContent = "";
      modelHost.textContent = "";
      modelHost.classList.add("hidden");
      button.title = "Show sidebar";
      button.setAttribute("aria-label", "Show sidebar");
      return;
    }
    const sessionTitle = this.titlePresentation(session).text;
    const agentName = this.agentLabel(session.agent_kind, "Shell");
    const icon = this.terminalTypeIcon(session);
    icon.classList.add("on", "mobile-sidebar-agent-icon-rendered");
    icon.classList.remove("terminal-status-active");
    iconHost.replaceChildren(icon);
    title.textContent = sessionTitle;
    const turns = this.historyTurnsBySession?.get(session.session_id) || [];
    const usage = this.historyModelUsage(session);
    const statusModel = session.agent_kind === "claude" ? "" : this.terminalStatusModel(this.views.get(session.session_id));
    const model = this.historyModelDisplayForCurrentSession(session, turns, statusModel, usage);
    const visibleModel = this.historyModelIsGeneric(model) ? "" : model;
    modelHost.textContent = visibleModel;
    modelHost.classList.toggle("hidden", !visibleModel);
    const modelDescription = visibleModel ? ` · ${visibleModel}` : "";
    button.title = `Show sidebar · ${agentName} · ${sessionTitle}${modelDescription}`;
    button.setAttribute("aria-label", `Show sidebar · ${agentName} · ${sessionTitle}${modelDescription}`);
  }

  setMobileSidebarCollapsed(collapsed) {
    if (!this.touchMobileLayoutEnabled()) return;
    const next = !!collapsed && this.initialPageContentReady;
    document.body.classList.toggle("mobile-sidebar-collapsed", next);
    if (!next) this.closeHistoryFilterMenu?.();
    if (next) this.endMobileSidebarSelection();
    document.body.scrollTo({ left: 0, behavior: "auto" });
    requestAnimationFrame(() => {
      this.syncMobileVisualViewport();
      this.scheduleTerminalLayoutFit();
    });
  }

  // Pinned, the sidebar stays open through choosing a terminal and through taps on the transcript, so
  // terminals can be stepped through one after another. Only its own collapse button folds it then.
  storedMobileSidebarPinned() {
    try {
      return localStorage.getItem(MOBILE_SIDEBAR_PINNED_KEY) === "1";
    } catch {
      return false;
    }
  }

  setMobileSidebarPinned(pinned) {
    this.mobileSidebarPinned = pinned;
    try {
      localStorage.setItem(MOBILE_SIDEBAR_PINNED_KEY, pinned ? "1" : "0");
    } catch { /* a private window refuses storage; the pin holds until the page is closed */ }
    this.syncMobileSidebarControls();
  }

  syncMobileSidebarControls() {
    const pinned = this.mobileSidebarPinned;
    document.body.classList.toggle("mobile-sidebar-pinned", pinned);
    const pin = this.$("mobile-sidebar-pin");
    if (!pin) return;
    pin.setAttribute("aria-pressed", String(pinned));
    pin.title = pinned ? "Unpin sidebar" : "Keep sidebar open after selection";
    pin.setAttribute("aria-label", pin.title);
    const icon = pin.querySelector(".codicon");
    icon?.classList.toggle("codicon-pin", !pinned);
    icon?.classList.toggle("codicon-pinned", pinned);
  }

  collapseMobileSidebarAfterSelection() {
    if (!this.touchMobileLayoutEnabled() || this.mobileSidebarPinned) return;
    this.setMobileSidebarCollapsed(true);
  }

  // The sidebar follows a sideways swipe: right draws it out, left folds it. Let go past half way, or flick,
  // and it finishes; otherwise it springs back. A swipe that something under the finger can still scroll
  // that way (a wide code block, the debug terminal) is that element's.
  installMobileSidebarSwipe() {
    const sidebar = this.$("sidebar");
    let start = null;
    window.addEventListener("touchstart", (event) => {
      const touch = event.touches[0];
      start = event.touches.length === 1
        ? { x: touch.clientX, y: touch.clientY, at: Date.now(), scrollers: this.sidewaysScrollers(event.target),
          drag: null, offset: 0 } : null;
    }, { passive: true, capture: true });
    window.addEventListener("touchmove", (event) => {
      const touch = event.touches[0];
      if (!start || start.drag === false || !touch) return;
      const dx = touch.clientX - start.x;
      if (start.drag === null) {
        const dy = touch.clientY - start.y;
        // Far enough that whatever under the finger scrolls sideways has started to.
        if (Math.abs(dx) < 16 && Math.abs(dy) < 16) return;
        const collapsed = document.body.classList.contains("mobile-sidebar-collapsed");
        start.drag = Math.abs(dx) >= 2 * Math.abs(dy) && (collapsed ? dx > 0 : dx < 0) &&
          start.scrollers.every(([left, right]) => (dx > 0 ? left : right) <= 1) && { opening: collapsed };
        if (!start.drag) return;
        document.body.classList.remove("mobile-sidebar-collapsed");
        start.drag.width = sidebar.offsetWidth;
      }
      const { opening, width } = start.drag;
      start.offset = Math.max(-width, Math.min(0, opening ? dx - width : dx));
      sidebar.style.transform = `translateX(${start.offset}px)`;
    }, { passive: true, capture: true });
    const release = (event) => {
      const touch = event.changedTouches[0];
      const drag = start?.drag;
      if (!drag || !touch) {
        start = null;
        return;
      }
      const dx = touch.clientX - start.x;
      const flick = Math.abs(dx) >= MOBILE_SIDEBAR_SWIPE_PX && Date.now() - start.at <= MOBILE_SIDEBAR_SWIPE_MS;
      const open = event.type === "touchend" ? (flick ? dx > 0 : start.offset > -drag.width / 2) : !drag.opening;
      start = null;
      sidebar.style.transition = "transform 180ms ease-out";
      sidebar.style.transform = `translateX(${open ? 0 : -drag.width}px)`;
      setTimeout(() => {
        sidebar.style.transition = "";
        sidebar.style.transform = "";
        this.setMobileSidebarCollapsed(!open);
      }, 180);
    };
    window.addEventListener("touchend", release, { passive: true, capture: true });
    window.addEventListener("touchcancel", release, { passive: true, capture: true });
  }

  // What under the finger the finger itself could scroll sideways, as [room to the left, room to the
  // right]. Only one with room in the swipe's direction takes it. Watching scrollLeft move instead lost
  // every swipe over a wide table or code block once iOS rubber-banded it at its edge, and an
  // overflow-hidden box left a few pixels off its edge swallowed every swipe after it.
  sidewaysScrollers(target) {
    const scrollers = [];
    for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) {
        scrollers.push([el.scrollLeft, el.scrollWidth - el.clientWidth - el.scrollLeft]);
      }
    }
    return scrollers;
  }

  initializeMobileSidebar() {
    if (!this.touchMobileLayoutEnabled()) return;
    document.body.classList.add("mobile-touch-layout");
    document.body.classList.remove("mobile-sidebar-collapsed");
    this.mobileSidebarPinned = this.storedMobileSidebarPinned();
    this.syncMobileSidebarControls();
    this.$("mobile-sidebar-toggle").onclick = () => this.setMobileSidebarCollapsed(false);
    this.$("mobile-sidebar-collapse").onclick = () => this.setMobileSidebarCollapsed(true);
    this.$("mobile-sidebar-pin").onclick = () => this.setMobileSidebarPinned(!this.mobileSidebarPinned);
    this.$("mobile-sidebar-selection-done").onclick = () => this.endMobileSidebarSelection();
    this.syncMobileSidebarIdentity();
    this.installMobileSidebarSwipe();
    const activeView = () => this.views.get(this.activeId);
    this.terminalKeys = this.terminalKeyPad(() => activeView()?.term, (data) => {
      if (activeView() && !this.readOnlyMode) this.sendTrackedInput(activeView(), data);
    });
    this.terminalKeys.id = "terminal-keys";
    this.$("terminal-area").after(this.terminalKeys);
    this.$("main")?.addEventListener("click", () => {
      if (document.body.classList.contains("mobile-sidebar-collapsed")) return;
      this.collapseMobileSidebarAfterSelection();
    }, { capture: true });
    this.$("mobile-display-smaller").onclick = () => this.setMobileDisplayScale(this.mobileDisplayScale() - MOBILE_DISPLAY_SCALE_STEP);
    this.$("mobile-display-larger").onclick = () => this.setMobileDisplayScale(this.mobileDisplayScale() + MOBILE_DISPLAY_SCALE_STEP);
  }

  syncMobileVisualViewport() {
    const viewport = window.visualViewport;
    // Measured before the height changes: once the variable below shrinks the body, the transcript has
    // already been pushed and there is no telling where it had been sitting.
    const wasAtBottom = this.historyBodyAtBottom();
    if (!this.touchMobileLayoutEnabled() || !viewport || !Number.isFinite(viewport.height) || viewport.height <= 0) {
      document.documentElement.style.removeProperty("--mobile-visual-height");
      this.keepHistoryPinnedToBottom(wasAtBottom);
      return;
    }
    if (this.keyboardShiftIsNative()) {
      // Safari already shifted the page for its keyboard; shrinking the body to the visual height
      // and pinning the transcript on top of that moves everything twice. Leave the layout alone --
      // the full-height body is what the native pan moves over.
      this.resetMainScrollAfterKeyboard();
      return;
    }
    document.documentElement.style.setProperty("--mobile-visual-height", `${Math.round(viewport.height)}px`);
    this.keepHistoryPinnedToBottom(wasAtBottom);
    this.resetMainScrollAfterKeyboard();
  }

  historyBodyAtBottom() {
    const body = this.$("history-body");
    if (!body) return false;
    return body.scrollHeight - body.scrollTop - body.clientHeight < HISTORY_BOTTOM_SLACK_PX;
  }

  rememberHistoryReaderPosition() {
    // Recorded as the reader moves, because the events that need it -- a layout viewport shrinking
    // under a keyboard -- arrive too late to ask. Starts true: a freshly opened transcript is at its
    // end, and nothing has scrolled yet to say otherwise.
    this.historyReaderAtBottom = this.historyBodyAtBottom();
  }

  resetMainScrollAfterKeyboard() {
    // overflow: clip already forbids this pan where supported; this is for browsers that fall back
    // to hidden, and for any pan already in flight. #main never scrolls on purpose -- the terminal
    // and the transcript have their own scrollers -- so zeroing it after a keyboard resize is safe.
    requestAnimationFrame(() => {
      const main = this.$("main");
      if (main) { main.scrollTop = 0; main.scrollLeft = 0; }
    });
  }


  keyboardShiftIsNative() {
    // True when the browser is moving the content for its keyboard itself -- iPhone Safari pans to
    // the focused field, which shrinks the visual viewport while the layout viewport stays put.
    // Shifting the transcript ourselves then moves everything twice; Android shrinks both viewports
    // together and pans nothing, which is what our own shift is for.
    const viewport = window.visualViewport;
    if (!viewport || !Number.isFinite(viewport.height)) return false;
    return window.innerHeight - viewport.height > KEYBOARD_NATIVE_PAN_SLACK_PX;
  }

  keepHistoryPinnedToBottom(wasAtBottom) {
    // The keyboard takes half the screen, the transcript keeps its scrollTop, and the newest lines --
    // the ones being replied to -- end up below the fold behind the keyboard. #history-body sets
    // overflow-anchor: none, so the browser will not hold the bottom for us either.
    //
    // Only when the reader was already at the bottom: someone who had scrolled up to read something
    // is not asking to be thrown back to the end because a keyboard appeared. And never when the
    // browser pans natively: Safari already shifted the page, and pinning here shifts it twice.
    if (!wasAtBottom || this.keyboardShiftIsNative()) return;
    const body = this.$("history-body");
    if (!body) return;
    // After the reflow the variable triggers, and again on the frame after that, because the keyboard
    // animates in and the composer's textarea can grow as it does.
    const pin = () => { body.scrollTop = body.scrollHeight; };
    requestAnimationFrame(() => {
      pin();
      requestAnimationFrame(pin);
    });
  }

  scheduleMobileOrientationChange() {
    clearTimeout(this.mobileOrientationChangeTimer);
    this.mobileOrientationChangeTimer = window.setTimeout(this.mobileOrientationFinishHandler, 250);
  }

  finishMobileOrientationChange() {
    this.mobileOrientationChangeTimer = 0;
    this.syncMobileVisualViewport();
    const scrollingElement = document.scrollingElement;
    if (scrollingElement) scrollingElement.scrollTop = 0;
    this.scheduleTerminalLayoutFit();
  }

  projectQuery() {
    if (!this.projectSlug) return "";
    const params = new URLSearchParams({ project: this.projectSlug });
    if (this.worktreeId !== ALL_WORKTREES_ID) params.set("worktree_id", this.worktreeId || "root");
    return `?${params}`;
  }

  worktreeForUrlSegment(segment) {
    const value = String(segment || "").trim();
    if (!value) return null;
    if (value === ALL_WORKTREES_ID) {
      return this.worktrees.filter((worktree) => worktree.available).length > 1
        ? { id: ALL_WORKTREES_ID, branch: ALL_WORKTREES_ID, name: ALL_WORKTREES_ID } : null;
    }
    const exactId = this.worktrees.find((worktree) => worktree.available && worktree.id === value);
    if (exactId) return exactId;
    const branchMatches = this.worktrees.filter((worktree) => worktree.available && String(worktree.branch || "") === value);
    if (branchMatches.length) return branchMatches.length === 1 ? branchMatches[0] : null;
    const nameMatches = this.worktrees.filter((worktree) => worktree.available && String(worktree.name || "") === value);
    return nameMatches.length === 1 ? nameMatches[0] : null;
  }

  worktreeUrlSegment(worktreeId = this.stateWorktreeId()) {
    if (worktreeId === ALL_WORKTREES_ID) return ALL_WORKTREES_ID;
    const worktree = this.worktrees.find((candidate) => candidate.id === (worktreeId || "root"));
    return String(worktree?.branch || worktree?.name || worktreeId || "root");
  }

  encodedProjectWorktreePath(project = this.projectSlug, worktreeId = this.stateWorktreeId()) {
    if (!project) return location.pathname;
    return `/p/${encodeURIComponent(project)}/${encodeURIComponent(this.worktreeUrlSegment(worktreeId))}`;
  }

  encodedFileModeWorktreePath(project = this.projectSlug, worktreeId = this.stateWorktreeId()) {
    if (!project) return location.pathname;
    return `/f/${encodeURIComponent(project)}/${encodeURIComponent(this.worktreeUrlSegment(worktreeId))}`;
  }

  encodedRelativeFilePath(path) {
    return String(path || "").split("/").filter(Boolean).map((segment) => encodeURIComponent(segment)).join("/");
  }

  normalizedFileSystemPath(path) {
    const normalized = String(path || "").replaceAll("\\", "/").replace(/\/{2,}/g, "/");
    return normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
  }

  relativeNavigationPathForFileKey(key) {
    const separator = String(key || "").indexOf("|");
    if (separator <= 0) return "";
    const worktreeRoot = this.normalizedFileSystemPath(this.worktreeRoot());
    const fileRoot = this.normalizedFileSystemPath(String(key).slice(0, separator));
    const filePath = this.normalizedFileSystemPath(String(key).slice(separator + 1));
    const absoluteFilePath = filePath.startsWith("/") ? filePath : this.normalizedFileSystemPath(`${fileRoot}/${filePath}`);
    if (!worktreeRoot || absoluteFilePath === worktreeRoot || !absoluteFilePath.startsWith(`${worktreeRoot}/`)) return "";
    return this.encodedRelativeFilePath(absoluteFilePath.slice(worktreeRoot.length + 1));
  }

  applyVscodeModeLayout() {
    document.body.classList.toggle("vscode-mode", this.vscodeMode);
    document.body.classList.toggle("vscode-native-mode", this.nativeVscodeMode);
    document.body.classList.toggle("vscode-editor-mode", this.vscodeEditorMode);
    if (!this.vscodeMode) return;
    const forceHidden = ["active-toggle", "view-project", "view-search", "view-git", "files-section", "side-split",
      "project-worktree-header", "project-select", "project-select-label"];
    for (const id of forceHidden) {
      const el = this.$(id);
      if (el) {
        el.style.display = "none";
        el.classList.add("hidden");
      }
    }
    this.setSideView("terminals", false);
  }

  applyHostModeState({ vscode, nativeTerminal }) {
    const nextVscodeMode = parseModeFlag(vscode);
    const nextNativeMode = typeof nativeTerminal === "undefined" ? this.nativeVscodeMode : parseModeFlag(nativeTerminal);
    const shouldRefreshNative = !this.hostStatePatched && nextVscodeMode && nextNativeMode &&
      (this.vscodeMode !== nextVscodeMode || this.nativeVscodeMode !== nextNativeMode);
    this.vscodeMode = nextVscodeMode;
    this.nativeVscodeMode = nextNativeMode;
    this.hostStatePatched = true;
    this.applyVscodeModeLayout();
    if (shouldRefreshNative) void this.refresh();
  }

  applyVscodeContextState(payload) {
    const nextWorkspaceRoot = typeof payload.workspaceRoot === "string" ? payload.workspaceRoot
      : typeof payload.workspace_root === "string" ? payload.workspace_root : "";
    const nextProjectName = typeof payload.projectName === "string" ? payload.projectName
      : typeof payload.project_name === "string" ? payload.project_name : null;
    if (nextWorkspaceRoot) this.vscodeWorkspaceRoot = nextWorkspaceRoot;
    this.vscodeProjectName = nextProjectName === null ? this.vscodeProjectName : nextProjectName;
    if (!this.vscodeProjectName) this.vscodeProjectName = "";
  }

  projectFallbackFromWorkspaceRoot() {
    if (!this.vscodeMode || !this.vscodeWorkspaceRoot || !this.projects.length) return "";
    const fallback = this.projects.find((candidate) => {
      const root = String(candidate.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
      const source = this.vscodeWorkspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
      return root === source;
    });
    if (!fallback) return "";
    this.vscodeProjectName = fallback.name;
    return fallback.root;
  }

  applyVscodeDefaultProjectState() {
    if (!this.vscodeMode) {
      if (this.vscodeProjectName) {
        if (this.projectSlug !== this.vscodeProjectName) this.projectSlug = this.vscodeProjectName;
        this.updateHeaderPickerDisplay("project");
        return;
      }
      if (this.projectFallbackFromWorkspaceRoot()) {
        this.projectSlug = this.vscodeProjectName;
        return;
      }
      this.projectSlug = this.projectSlug || null;
      return;
    }
    if (!this.vscodeEditorMode) this.projectSlug = null;
    return;
  }

  resolveVscodeDefaultCwd() {
    const workspaceRoot = this.vscodeWorkspaceRoot || WORKSPACE_ROOT_QUERY;
    if (workspaceRoot) return workspaceRoot;
    if (this.vscodeMode) {
      const fallback = this.projectFallbackFromWorkspaceRoot();
      if (fallback) return fallback;
    }
    const activeSession = this.session(this.activeId);
    return activeSession?.cwd || this.projectRoot() || DEFAULT_CWD;
  }

  handleHostMessage(event) {
    if (!event?.data) return;
    if (event.data.type === "termdeck-action") {
      const action = String(event.data.action || "");
      const payload = event.data.payload || {};
      if (!action) return;
      if (action === "new-terminal" || action === "new-group" || action === "vscode-refresh" || action === "vscode-reload") {
        this.runAction(action);
        return;
      }
      if (action === "select-session") {
        const sessionId = String(payload.session_id || payload.sessionId || "");
        if (sessionId) {
          if (this.session(sessionId)) this.activate(sessionId, { reveal: false });
          else void this.refresh().then(() => {
            if (this.session(sessionId)) this.activate(sessionId, { reveal: false });
          });
        }
        return;
      }
      if (action === "toggle-history") {
        this.toggleHistory();
        return;
      }
      if (action === "set-history") {
        this.setHistoryMode(!!payload.enabled);
        return;
      }
      if (action === "refresh") {
        this.requestVscodeRefresh(!!payload.hard);
        return;
      }
      return;
    }
    if (event.data.type !== "termdeck-host-state") return;
    if (typeof event.data.vscode === "undefined") return;
    const previousProjectSlug = this.projectSlug;
    this.applyHostModeState({
      vscode: event.data.vscode,
      native_terminal: event.data.native_terminal,
    });
    this.applyVscodeContextState(event.data);
    this.applyVscodeDefaultProjectState();
    if (this.vscodeEditorMode && this.vscodeProjectName && this.projectSlug !== this.vscodeProjectName) {
      this.projectSlug = this.vscodeProjectName;
    }
    if (this.projectSlug && this.projectSlug !== previousProjectSlug) {
      void this.refresh();
    }
  }

  projectStateKeyFor(worktreeId) {
    const project = this.projectSlug || "__all__";
    return worktreeId && worktreeId !== "root" ? `${project}::worktree:${worktreeId}` : project;
  }

  stateWorktreeId() {
    if (this.renderWorktreeId) return this.renderWorktreeId;
    if (this.worktreeId === ALL_WORKTREES_ID) return this.interactionWorktreeId || "root";
    return this.worktreeId || "root";
  }

  projectStateKey() {
    return this.projectStateKeyFor(this.stateWorktreeId());
  }

  getProjectStateForWorktree(worktreeId) {
    const states = this.settings.project_state || {};
    const key = this.projectStateKeyFor(worktreeId || "root");
    const state = states[key] || {};
    return {
      active_session_id: "", open_files: [], open_files_collapsed: false, recent_files_collapsed: true,
      recent_file_exclude_glob: "!*.json, !*.log, !*.csv",
      recently_opened_terminal_ids: [], unread_sessions: [],
      terminal_groups: [], session_groups: {}, session_view_modes: {},
      notebook_notes: [], notebook_active_note_id: "", notebook_notes_initialized: false, notebook_text: "",
      selection_copy_history: [], selection_copy_history_initialized: false, color: "", root_worktree_color: "",
      ...state,
      recent_files_collapsed: state.recent_files_collapsed ?? true,
    };
  }

  getProjectState() {
    return this.getProjectStateForWorktree(this.stateWorktreeId());
  }

  worktreeSectionStorageKey(worktreeId, field) {
    return `termdeck.${this.projectSlug || "__all__"}.worktree.${worktreeId}.${field}`;
  }

  worktreeSectionCollapsed(worktreeId) {
    const saved = this.settings.worktree_ui_state?.[this.worktreeSectionStorageKey(worktreeId, "state")];
    if (saved && typeof saved.collapsed === "boolean") return saved.collapsed;
    try {
      return window.localStorage.getItem(this.worktreeSectionStorageKey(worktreeId, "collapsed")) === "1";
    } catch (error) {
      return false;
    }
  }

  setWorktreeSectionCollapsed(worktreeId, collapsed) {
    const key = this.worktreeSectionStorageKey(worktreeId, "state");
    const current = this.settings.worktree_ui_state?.[key] || {};
    this.settings.worktree_ui_state = { ...(this.settings.worktree_ui_state || {}),
      [key]: { ...current, collapsed: !!collapsed } };
    this.saveSettings();
    try {
      window.localStorage.setItem(this.worktreeSectionStorageKey(worktreeId, "collapsed"), collapsed ? "1" : "0");
    } catch (error) {
      return;
    }
  }

  worktreeClosedExpanded(worktreeId) {
    if (this.worktreeId !== ALL_WORKTREES_ID) return this.closedExpanded;
    const saved = this.settings.worktree_ui_state?.[this.worktreeSectionStorageKey(worktreeId, "state")];
    if (saved && typeof saved.closed_expanded === "boolean") return saved.closed_expanded;
    try {
      const stored = window.localStorage.getItem(this.worktreeSectionStorageKey(worktreeId, "closed-expanded"));
      return stored === null ? false : stored === "1";
    } catch (error) {
      return false;
    }
  }

  setWorktreeClosedExpanded(worktreeId, expanded) {
    if (this.worktreeId !== ALL_WORKTREES_ID) {
      this.closedExpanded = expanded;
    }
    const key = this.worktreeSectionStorageKey(worktreeId, "state");
    const current = this.settings.worktree_ui_state?.[key] || {};
    this.settings.worktree_ui_state = { ...(this.settings.worktree_ui_state || {}),
      [key]: { ...current, closed_expanded: !!expanded } };
    this.saveSettings();
    try {
      window.localStorage.setItem(this.worktreeSectionStorageKey(worktreeId, "closed-expanded"), expanded ? "1" : "0");
    } catch (error) {
      return;
    }
  }

  worktreeIdForSession(session) {
    return String(session?.worktree_id || "root").trim() || "root";
  }

  sessionsForWorktree(worktreeId, sessions = this.sessions) {
    return sessions.filter((session) => this.worktreeIdForSession(session) === worktreeId);
  }

  setInteractionWorktreeFromElement(element, fallbackSession = null) {
    if (this.worktreeId !== ALL_WORKTREES_ID) return;
    const worktreeId = String(element?.dataset?.worktreeId || this.worktreeIdForSession(fallbackSession)).trim();
    if (worktreeId && worktreeId !== ALL_WORKTREES_ID && this.interactionWorktreeId !== worktreeId) {
      this.interactionWorktreeId = worktreeId;
      this.updateRecentFilesWatch();
    }
  }

  availableWorktreeSections() {
    const sections = this.worktrees.filter((worktree) => worktree.available).map((worktree) => ({ ...worktree }));
    const knownIds = new Set(sections.map((worktree) => String(worktree.id)));
    const records = [...this.sessions, ...this.closedSessions];
    for (const record of records) {
      const id = this.worktreeIdForSession(record);
      if (knownIds.has(id)) continue;
      knownIds.add(id);
      sections.push({ id, name: id === "root" ? "Project root" : `Worktree ${id}`, branch: "", path: "", available: true });
    }
    if (!sections.length && this.projectSlug) {
      sections.push({ id: "root", name: this.projectSlug, branch: "", path: this.projectRoot() || "", available: true });
    }
    return sections;
  }

  // Unread is project state, so it arrives from elsewhere: another window, a phone, or this window's own
  // marking from while it was not being read. The terminal it names can be the one already on screen --
  // and nothing cleared that, because activating it is what clears a badge and it is already active. The
  // badge then sat on the terminal the user was looking at until they switched away and back.
  refreshUnreadSessionsFromState() {
    this.unreadSessions = this.unreadSessionIdsForCurrentWorktreeView();
    this.markActiveSessionRead();
  }

  unreadSessionIdsForCurrentWorktreeView() {
    if (this.worktreeId !== ALL_WORKTREES_ID) return new Set(this.getProjectState().unread_sessions || []);
    const project = this.projectSlug || "__all__";
    const prefix = `${project}::worktree:`;
    const ids = new Set();
    for (const [key, state] of Object.entries(this.settings.project_state || {})) {
      if (key !== project && !key.startsWith(prefix)) continue;
      for (const sessionId of state.unread_sessions || []) ids.add(sessionId);
    }
    return ids;
  }

  patchProjectState(patch) {
    const resourceFields = new Set(["terminal_groups", "session_groups", "terminal_layout", "session_order",
      "unread_sessions", "recently_opened_terminal_ids", "session_view_modes", "notebook_notes",
      "selection_copy_history", "open_files"]);
    const invalidFields = Object.keys(patch).filter((field) => resourceFields.has(field));
    if (invalidFields.length) throw new Error(`project resources require targeted APIs: ${invalidFields.join(", ")}`);
    const states = this.settings.project_state || {};
    const stateKey = this.projectStateKey();
    states[stateKey] = { ...this.getProjectState(), ...patch };
    this.settings.project_state = states;
    this.queueProjectStatePatch(stateKey, patch);
  }

  projectStateSearchParams(stateKey) {
    const params = new URLSearchParams();
    if (stateKey !== "__all__") {
      const [projectName, worktreeId] = stateKey.split("::worktree:");
      params.set("project", projectName);
      params.set("worktree_id", worktreeId || "root");
    }
    return params;
  }

  applyLocalProjectStatePatch(patch, stateKey = this.projectStateKey()) {
    const states = this.settings.project_state || {};
    const current = states[stateKey] || {};
    states[stateKey] = { ...current, ...patch, ...this.notebookNotesPatch(patch, current),
      ...this.selectionCopyHistoryPatch(patch, current) };
    this.settings.project_state = states;
  }

  // Copies are collected by every window, and the list is written back whole, so taking whatever
  // arrives put an older window's list back over the newer one: things copied a minute ago were gone
  // and week-old ones were at the top. Both lists are kept, newest first, and the cap applied after.
  selectionCopyHistoryPatch(patch, current) {
    if (!Array.isArray(patch?.selection_copy_history) || !Array.isArray(current?.selection_copy_history)) return {};
    const entries = new Map();
    for (const entry of [...patch.selection_copy_history, ...current.selection_copy_history]) {
      const text = typeof entry === "string" ? entry : String(entry?.text || "");
      if (!text) continue;
      const copiedAt = Number(typeof entry === "string" ? 0 : entry?.copied_at_ms) || 0;
      const known = entries.get(text);
      if (!known || copiedAt > known.copied_at_ms) entries.set(text, { text, copied_at_ms: copiedAt });
    }
    const merged = [...entries.values()].sort((left, right) => right.copied_at_ms - left.copied_at_ms)
      .slice(0, SELECTION_COPY_HISTORY_MAX);
    return { selection_copy_history: merged };
  }

  // Project state arrives whole -- from a refetch, or from the broadcast every save anywhere in the deck
  // produces -- and taking it whole threw away a note this page had just made, because the copy on the
  // server is only as new as the last write to land. The note was written the moment it was made, but a
  // broadcast could still overtake it, and then it was gone from the list: the editor moved to another
  // note, and everything typed after that went there instead. A note is never dropped by arriving state;
  // only deleting one removes it, which is what the tombstones are for.
  notebookNotesPatch(patch, current) {
    if (!Array.isArray(patch?.notebook_notes) || !Array.isArray(current?.notebook_notes)) return {};
    // A note deleted here is gone both ways: state that still carries it was written before the delete
    // landed, and taking it whole put the note back -- its tab returned, and only the next thing to
    // redraw the strip took it away again, which read as a delete that did not take.
    const localNotes = new Map(current.notebook_notes.map((note) => [String(note?.note_id || ""), note]));
    const arriving = patch.notebook_notes
      .filter((note) => !this.deletedNotebookNoteIds.has(String(note?.note_id || "")))
      .map((note) => {
        const id = String(note?.note_id || "");
        const local = localNotes.get(id);
        return local && (this.dirtyNotebookNoteIds?.has(id) || this.unsavedNotebookNoteIds.has(id)) ? local : note;
      });
    const arrivingIds = new Set(arriving.map((note) => String(note?.note_id || "")));
    // Only a note the server has not acknowledged yet is held back from what arrives. Holding every
    // note this page happens to have meant a note deleted in another window could never go: its
    // absence is indistinguishable from a note of ours that has not landed, until the write lands.
    const kept = current.notebook_notes.filter((note) => {
      const noteId = String(note?.note_id || "");
      return noteId && !arrivingIds.has(noteId) && this.unsavedNotebookNoteIds.has(noteId);
    });
    const notes = [...arriving, ...kept];
    const merged = { notebook_notes: notes };
    // Which note a window is looking at is that window's business. Two windows on the same project
    // each write their own, so following whatever arrived made the tabs jump to the other window's
    // note and back again on every save -- one tap read as two. This page keeps its own choice for as
    // long as that note is still there; when it is not, whatever arrived decides.
    const openHere = String(current?.notebook_active_note_id || "");
    if (openHere && notes.some((note) => String(note?.note_id || "") === openHere)) {
      merged.notebook_active_note_id = openHere;
      if (typeof current.notebook_text === "string") merged.notebook_text = current.notebook_text;
    }
    return merged;
  }

  async refreshCurrentProjectState() {
    const stateKey = this.projectStateKey();
    // Captured before the first await, not after: this runs when the tab becomes visible, which is
    // exactly when a notification click hands the user back to the deck and they immediately act.
    // Anything they do from here on is newer than what the fetch returns, and applying the response
    // then reverted the selected terminal and the transcript/terminal mode under them
    // (reconcileActiveSessionViewMode forces the mode back to the fetched copy), which read as
    // clicks not registering.
    const revision = this.projectStateLocalRevision || 0;
    await this.projectStateSavePromise;
    const params = this.projectStateSearchParams(stateKey);
    let response;
    try {
      response = await fetch(`/api/terminal-layout?${params}`);
    } catch (error) {
      return;
    }
    if (this.remoteLoginRequired(response)) return;
    if (!response.ok || stateKey !== this.projectStateKey()) return;
    const payload = await response.json();
    if ((this.projectStateLocalRevision || 0) !== revision) return;
    const nextState = {};
    for (const field of ["active_session_id", "open_files", "open_files_collapsed", "recent_files_collapsed",
      "recent_file_exclude_glob", "recently_opened_terminal_ids", "session_order", "pinned_sessions", "pinned_groups",
      "unread_sessions", "terminal_groups", "session_groups", "terminal_layout", "session_view_modes", "notebook_notes",
      "notebook_active_note_id", "notebook_notes_initialized", "notebook_text", "selection_copy_history",
      "selection_copy_history_initialized", "color", "root_worktree_color"]) {
      if (Object.prototype.hasOwnProperty.call(payload, field)) nextState[field] = payload[field];
    }
    const previous = this.settings.project_state?.[stateKey] || {};
    if (JSON.stringify(previous) === JSON.stringify(nextState)) {
      this.reconcileActiveSessionViewMode();
      return;
    }
    const notebookBefore = this.notebookSignature();
    this.applyLocalProjectStatePatch(nextState, stateKey);
    this.reconcileNotebookAfterProjectState(notebookBefore);
    this.refreshUnreadSessionsFromState();
    this.renderList();
    this.reconcileActiveSessionViewMode();
  }

  queueProjectResourceRequest(stateKey, path, method, body = null, options = {}) {
    // Every local change to project state goes through here, so this counter is how a refresh
    // in flight can tell that what it fetched is already out of date.
    this.projectStateLocalRevision = (this.projectStateLocalRevision || 0) + 1;
    const params = this.projectStateSearchParams(stateKey);
    const separator = path.includes("?") ? "&" : "?";
    const query = params.toString();
    const url = query ? `${path}${separator}${query}` : path;
    this.projectStateSavePromise = this.projectStateSavePromise.catch((error) => {
      console.error("TermDeck project resource save failed", error);
    }).then(async () => {
      // Built when the request goes out, not when it was queued: a caller whose body carries the
      // version it is writing from -- a note -- would otherwise send the version it had several
      // queued writes ago, and be told it is out of date by its own earlier self.
      const value = typeof body === "function" ? body() : body;
      const payload = value === null || value === undefined ? "" : JSON.stringify(this.copySettings(value));
      let response;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          response = await fetch(url, { method, keepalive: payload.length < 60000,
            headers: payload ? { "Content-Type": "application/json" } : {}, body: payload || undefined });
          if (response.ok || response.status < 500) break;
        } catch (error) {
          if (attempt === 1) throw error;
        }
      }
      // A refusal the caller knows how to answer is its business, not an error to report: a note
      // written from a copy that is no longer current is refused, and the page has to say so and
      // offer the newer text rather than flash a status line and carry on.
      if (response && !response.ok && options.onRefused) {
        const detail = await response.json().catch(() => ({}));
        if (options.onRefused(response.status, detail?.detail ?? detail)) return;
      }
      if (!response?.ok) throw new Error(`project resource save failed (${response?.status || "network"})`);
      // The caller may need to know the server has it now, and not merely that it was asked.
      options.onSaved?.(await response.clone().json().catch(() => ({})));
    }).catch((error) => {
      console.error("TermDeck project resource save failed", error);
      options.onFailed?.(error);
      if (options.silent) return;
      const status = this.$("stat-text");
      if (status) status.textContent = error.message;
      void this.refreshCurrentProjectState();
    });
  }

  applyProjectStateEvent(message) {
    const project = String(message.project || "");
    const worktreeId = String(message.worktree_id || "root");
    const state = message.state;
    const stateKey = this.projectStateKeyFor(worktreeId);
    if (project !== String(this.projectSlug || "") || stateKey !== this.projectStateKey() ||
        !state || typeof state !== "object") return;
    const previousState = this.settings.project_state?.[stateKey] || {};
    const stateChanged = JSON.stringify(previousState) !== JSON.stringify(state);
    const allWorktrees = this.worktreeId === ALL_WORKTREES_ID;
    const notebookBefore = this.notebookSignature();
    if (stateChanged) {
      this.applyLocalProjectStatePatch(state, stateKey);
      this.reconcileNotebookAfterProjectState(notebookBefore);
      this.projectStateLocalRevision = (this.projectStateLocalRevision || 0) + 1;
      // The surface a terminal opens on is project state like any other, so it can change under an open
      // window: another client, another device, or the session-view-mode API. Only refreshCurrentProject-
      // State reconciled it, and that runs when the tab is brought back to the front -- so a window left
      // open kept showing the transcript for a terminal that is on the terminal surface everywhere else,
      // with its own toggle appearing to do nothing.
      this.reconcileActiveSessionViewMode();
    }
    if (allWorktrees) {
      if (stateChanged) {
        this.refreshUnreadSessionsFromState();
        this.renderList();
      }
      void this.refresh();
      return;
    }
    let sessionsChanged = false;
    if (Array.isArray(message.sessions)) {
      const nextSessions = this.applySessionOrder(message.sessions);
      sessionsChanged = this.sessionListSignatureFor(nextSessions) !== this.sessionListSignatureFor(this.sessions);
      const nextIds = new Set(nextSessions.map((session) => session.session_id));
      if (sessionsChanged) {
        for (const [sessionId, view] of [...this.views]) {
          if (!nextIds.has(sessionId)) {
            this.postVscodeNativeClose(sessionId);
            this.destroyView(sessionId, view);
          }
        }
        for (const sessionId of [...this.transcriptSessionStates.keys()]) {
          if (!nextIds.has(sessionId)) this.transcriptSessionStates.delete(sessionId);
        }
        this.sessions = nextSessions;
        if (this.activeId && !nextIds.has(this.activeId)) this.activeId = null;
      }
    }
    const closedSessionsChanged = Array.isArray(message.closed_sessions) &&
      JSON.stringify(this.closedSessions) !== JSON.stringify(message.closed_sessions);
    if (closedSessionsChanged) this.closedSessions = message.closed_sessions;
    if (!stateChanged && !sessionsChanged && !closedSessionsChanged) return;
    this.refreshUnreadSessionsFromState();
    this.renderList();
    this.renderTopbar();
  }

  // One field, one request. A write that carried the whole state carried the sending window's copy of
  // every other field with it, so clearing the pins put that window's notes, layout and copied text
  // back over whatever had been saved since it loaded.
  queueProjectStatePatch(stateKey, patch) {
    for (const [field, value] of Object.entries(patch)) {
      this.queueProjectResourceRequest(stateKey, `/api/project-state/${encodeURIComponent(field)}`, "PUT", { value });
    }
  }

  queueTerminalGroupCreate(group, sessionIds = [], anchorToken = "", after = false, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, "/api/terminal-groups", "POST", {
      group_id: group.id, name: group.name, collapsed: !!group.collapsed,
      session_ids: sessionIds, anchor_token: anchorToken, after,
    });
  }

  queueTerminalGroupUpdate(groupId, patch, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, `/api/terminal-groups/${encodeURIComponent(groupId)}`, "PATCH", patch);
  }

  queueTerminalGroupDelete(groupId, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, `/api/terminal-groups/${encodeURIComponent(groupId)}`, "DELETE");
  }

  queueTerminalGroupMerge(sourceGroupId, targetGroupId, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, `/api/terminal-groups/${encodeURIComponent(sourceGroupId)}/merge`, "POST",
      { target_group_id: targetGroupId });
  }

  queueSessionGroupAssignments(assignments, targetSessionId = "", after = false, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, "/api/session-group-assignments", "PUT",
      { assignments, target_session_id: targetSessionId || "", after });
  }

  queueTerminalLayoutMove(token, targetToken = "", after = false, toTop = false, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, "/api/terminal-layout/move", "PATCH",
      { token, target_token: targetToken, after, to_top: toTop });
  }

  queueSessionOrderMove(sessionIds, targetSessionId = "", after = false, stateKey = this.projectStateKey()) {
    this.queueProjectResourceRequest(stateKey, "/api/session-order/move", "PATCH",
      { session_ids: sessionIds, target_session_id: targetSessionId, after });
  }

  persistUnreadSessionDelta(sessionIds, unread) {
    const idsByStateKey = new Map();
    const project = this.projectSlug || "__all__";
    const prefix = `${project}::worktree:`;
    for (const sessionId of [...new Set(sessionIds)].filter(Boolean)) {
      const session = this.session(sessionId);
      let stateKeys = session ? [this.projectStateKeyFor(this.worktreeIdForSession(session))] : [];
      if (!stateKeys.length) {
        stateKeys = Object.entries(this.settings.project_state || {})
          .filter(([key, state]) => (key === project || key.startsWith(prefix)) &&
            (state.unread_sessions || []).includes(sessionId))
          .map(([key]) => key);
      }
      if (!stateKeys.length) stateKeys = [this.projectStateKey()];
      for (const stateKey of stateKeys) {
        if (!idsByStateKey.has(stateKey)) idsByStateKey.set(stateKey, []);
        idsByStateKey.get(stateKey).push(sessionId);
      }
    }
    for (const [stateKey, ids] of idsByStateKey) {
      const current = this.settings.project_state?.[stateKey] || {};
      const unreadIds = new Set(current.unread_sessions || []);
      for (const sessionId of ids) {
        if (unread) unreadIds.add(sessionId);
        else unreadIds.delete(sessionId);
      }
      this.applyLocalProjectStatePatch({ unread_sessions: [...unreadIds] }, stateKey);
      this.queueProjectResourceRequest(stateKey, "/api/session-unread", "PUT", { session_ids: ids, unread });
    }
  }

  rememberRecentlyOpenedTerminal(sessionId) {
    if (!sessionId || !this.session(sessionId)) return;
    const current = this.getProjectState().recently_opened_terminal_ids || [];
    const next = [sessionId, ...current.filter((id) => id !== sessionId)].slice(0, RECENTLY_OPENED_TERMINALS_MAX_ENTRIES);
    if (next.length === current.length && next.every((id, index) => id === current[index])) return;
    this.applyLocalProjectStatePatch({ recently_opened_terminal_ids: next });
    this.queueProjectResourceRequest(this.projectStateKey(),
      `/api/recently-opened-terminals/${encodeURIComponent(sessionId)}`, "POST");
  }

  previouslyOpenedTerminalId(excludedSessionIds) {
    const excluded = excludedSessionIds instanceof Set ? excludedSessionIds : new Set(excludedSessionIds || []);
    for (const sessionId of this.getProjectState().recently_opened_terminal_ids || []) {
      if (!excluded.has(sessionId) && this.session(sessionId)) return sessionId;
    }
    return "";
  }

  sectionCollapsed(field) {
    return !!this.getProjectState()[field];
  }

  setSectionCollapsed(field, collapsed) {
    this.patchProjectState({ [field]: collapsed });
    try {
      window.localStorage.setItem(`termdeck.${this.projectStateKey()}.${field}`, collapsed ? "1" : "0");
    } catch (error) {
      // The server-backed project state is still updated.
    }
  }

  toggleSectionCollapsed(field) {
    const collapsed = !this.sectionCollapsed(field);
    this.setSectionCollapsed(field, collapsed);
    this.renderList();
    if (field !== "recent_files_collapsed") return;
    this.updateRecentFilesWatch();
    if (!collapsed) void this.refreshRecentFiles(true);
  }

  recentFilesVisibleRoot() {
    const activeRoot = this.session(this.activeId)?.cwd || this.worktreeRoot();
    const filesVisible = !this.$("files-section").classList.contains("hidden");
    return (filesVisible && this.treeRoot) || activeRoot || "";
  }

  updateRecentFilesWatch() {
    const root = this.recentFilesVisibleRoot();
    if (this.vscodeMode || document.hidden || this.sectionCollapsed("recent_files_collapsed") || !root) {
      this.disconnectRecentFilesWatch();
      return;
    }
    if (this.recentFilesWs && this.recentFilesWsRoot === root &&
        (this.recentFilesWs.readyState === WebSocket.CONNECTING || this.recentFilesWs.readyState === WebSocket.OPEN)) return;
    this.disconnectRecentFilesWatch();
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}${FILE_TREE_WS_ROUTE}?root=${encodeURIComponent(root)}`);
    this.recentFilesWs = socket;
    this.recentFilesWsRoot = root;
    socket.onmessage = (event) => {
      if (this.recentFilesWs !== socket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      if (message.type === FILE_TREE_CHANGED) this.queueRecentFilesEventRefresh();
    };
    socket.onclose = () => {
      if (this.recentFilesWs !== socket) return;
      this.recentFilesWs = null;
      this.recentFilesWsRoot = "";
      if (document.hidden || this.sectionCollapsed("recent_files_collapsed")) return;
      clearTimeout(this.recentFilesWsReconnectTimer);
      this.recentFilesWsReconnectTimer = window.setTimeout(() => {
        this.recentFilesWsReconnectTimer = 0;
        this.updateRecentFilesWatch();
      }, 5000);
    };
  }

  disconnectRecentFilesWatch() {
    clearTimeout(this.recentFilesWsReconnectTimer);
    this.recentFilesWsReconnectTimer = 0;
    clearTimeout(this.recentFilesEventRefreshTimer);
    this.recentFilesEventRefreshTimer = 0;
    const socket = this.recentFilesWs;
    this.recentFilesWs = null;
    this.recentFilesWsRoot = "";
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  }

  queueRecentFilesEventRefresh() {
    if (this.sectionCollapsed("recent_files_collapsed") || document.hidden) return;
    clearTimeout(this.recentFilesEventRefreshTimer);
    this.recentFilesEventRefreshTimer = window.setTimeout(() => {
      this.recentFilesEventRefreshTimer = 0;
      void this.refreshRecentFiles();
    }, RECENT_FILES_EVENT_DEBOUNCE_MS);
  }

  terminalGroups() {
    return this.terminalGroupsForWorktree();
  }

  terminalGroupsForWorktree(worktreeId = this.stateWorktreeId()) {
    return (this.getProjectStateForWorktree(worktreeId).terminal_groups || [])
      .filter((group) => group && group.id && String(group.name || "").trim())
      .map((group) => ({ id: String(group.id), name: String(group.name).trim(), collapsed: !!group.collapsed }));
  }

  terminalGroupNameForSession(sessionId, worktreeId = this.stateWorktreeId()) {
    const groupId = this.getProjectStateForWorktree(worktreeId).session_groups?.[sessionId];
    return this.terminalGroupsForWorktree(worktreeId).find((group) => group.id === groupId)?.name || "";
  }

  async createTerminalGroup() {
    const name = await uiPrompt("Name for the terminal group", "New group");
    if (!name || !name.trim()) return;
    const groups = this.terminalGroups();
    const group = { id: this.newTerminalGroupId(), name: name.trim(), collapsed: false };
    this.applyLocalProjectStatePatch({ terminal_groups: [...groups, group] });
    this.queueTerminalGroupCreate(group);
    this.renderList();
  }

  newTerminalGroupId() {
    return `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  async renameTerminalGroup(groupId) {
    const group = this.terminalGroups().find((candidate) => candidate.id === groupId);
    if (!group) return;
    const name = await uiPrompt("Rename terminal group", group.name);
    if (!name || !name.trim() || name.trim() === group.name) return;
    const groups = this.terminalGroups().map((candidate) => candidate.id === groupId
      ? { ...candidate, name: name.trim() } : candidate);
    this.applyLocalProjectStatePatch({ terminal_groups: groups });
    this.queueTerminalGroupUpdate(groupId, { name: name.trim() });
    this.renderList();
  }

  async deleteTerminalGroup(groupId) {
    const group = this.terminalGroups().find((candidate) => candidate.id === groupId);
    if (!group || !await uiConfirm(`Delete group "${group.name}"? Terminals will remain ungrouped.`)) return;
    this.applyLocalProjectStatePatch(this.terminalGroupDeletionPatch(groupId));
    this.queueTerminalGroupDelete(groupId);
    this.renderList();
  }

  terminalGroupDeletionPatch(groupId) {
    const state = this.getProjectState();
    const sessionGroups = { ...(state.session_groups || {}) };
    const availableIds = new Set(this.sessionsForWorktree(this.stateWorktreeId()).map((session) => session.session_id));
    const memberIds = (state.session_order || [])
      .filter((sessionId) => availableIds.has(sessionId) && sessionGroups[sessionId] === groupId);
    memberIds.push(...Object.entries(sessionGroups)
      .filter(([sessionId, assignedGroupId]) => assignedGroupId === groupId && availableIds.has(sessionId) &&
        !memberIds.includes(sessionId))
      .map(([sessionId]) => sessionId));
    for (const [sessionId, assignedGroupId] of Object.entries(sessionGroups)) {
      if (assignedGroupId === groupId) delete sessionGroups[sessionId];
    }
    const groupToken = `group:${groupId}`;
    const layout = this.terminalLayout();
    const groupIndex = layout.includes(groupToken) ? layout.indexOf(groupToken) : layout.length;
    const terminalLayout = layout.filter((entry) => entry !== groupToken);
    terminalLayout.splice(groupIndex, 0, ...memberIds.map((sessionId) => `session:${sessionId}`)
      .filter((entry) => !terminalLayout.includes(entry)));
    return {
      terminal_groups: this.terminalGroups().filter((candidate) => candidate.id !== groupId),
      session_groups: sessionGroups,
      terminal_layout: terminalLayout,
    };
  }

  toggleTerminalGroup(groupId) {
    const current = this.terminalGroups().find((group) => group.id === groupId);
    if (!current) return;
    const collapsed = !current.collapsed;
    const groups = this.terminalGroups().map((group) => group.id === groupId
      ? { ...group, collapsed } : group);
    this.applyLocalProjectStatePatch({ terminal_groups: groups });
    this.queueTerminalGroupUpdate(groupId, { collapsed });
    const groupBox = this.$("session-list").querySelector(`[data-group-id="${CSS.escape(groupId)}"]`);
    const members = groupBox?.querySelector(".terminal-group-members");
    if (!members) {
      this.renderList();
      return;
    }
    members.classList.toggle("collapsed", collapsed);
    const chevron = groupBox.querySelector(".terminal-group-label > .codicon");
    if (chevron) chevron.className = `codicon ${collapsed ? "codicon-chevron-right" : "codicon-chevron-down"}`;
  }

  groupSessionIds(groupId, sessionGroups = this.getProjectState().session_groups || {}) {
    const currentSessionIds = new Set(this.sessionsForWorktree(this.stateWorktreeId()).map((session) => session.session_id));
    return Object.entries(sessionGroups)
      .filter(([sessionId, assignedGroupId]) => assignedGroupId === groupId && currentSessionIds.has(sessionId))
      .map(([sessionId]) => sessionId);
  }

  assignSessionGroup(sessionId, groupId) {
    const state = this.getProjectState();
    const layout = this.terminalLayout();
    const sessionGroups = { ...(state.session_groups || {}) };
    const oldGroupId = sessionGroups[sessionId] || null;
    if (groupId) sessionGroups[sessionId] = groupId;
    else delete sessionGroups[sessionId];
    const patch = { session_groups: sessionGroups };
    if (groupId) {
      const token = `session:${sessionId}`;
      patch.terminal_layout = layout.filter((entry) => entry !== token);
    } else if (!layout.includes(`session:${sessionId}`)) {
      const groupIndex = oldGroupId ? layout.indexOf(`group:${oldGroupId}`) : -1;
      const insertAt = groupIndex < 0 ? layout.length : groupIndex + 1;
      layout.splice(insertAt, 0, `session:${sessionId}`);
      patch.terminal_layout = layout;
    }
    this.applyLocalProjectStatePatch(patch);
    this.queueSessionGroupAssignments({ [sessionId]: groupId || null });
    this.renderList();
  }

  sidebarSessionIdsInRenderOrder() {
    const rows = this.$("session-list")?.querySelectorAll(".session-item[data-session-id]") || [];
    const ids = [...rows].map((row) => row.dataset.sessionId).filter((id) => !!this.session(id));
    return ids.length ? ids : this.sessions.map((session) => session.session_id);
  }

  applySidebarSelectionStyles() {
    const rows = this.$("session-list")?.querySelectorAll(".session-item[data-session-id]") || [];
    for (const row of rows) row.classList.toggle("sidebar-selected", this.sidebarSelectedSessionIds.has(row.dataset.sessionId));
  }

  openFileKeysInRenderOrder() {
    const rows = this.$("session-list")?.querySelectorAll(".file-item[data-file-key]") || [];
    const keys = [...rows].map((row) => row.dataset.fileKey).filter((key) => this.openFiles.has(key));
    return keys.length ? keys : [...this.openFiles.keys()];
  }

  applySidebarFileSelectionStyles() {
    const rows = this.$("session-list")?.querySelectorAll(".file-item[data-file-key]") || [];
    for (const row of rows) row.classList.toggle("sidebar-selected", this.sidebarSelectedFileKeys.has(row.dataset.fileKey));
  }

  handleOpenFileRowSelection(event, key) {
    const orderedKeys = this.openFileKeysInRenderOrder();
    const multiSelect = event.metaKey || event.ctrlKey;
    if (event.shiftKey) {
      const anchorKey = this.sidebarFileSelectionAnchorKey && orderedKeys.includes(this.sidebarFileSelectionAnchorKey)
        ? this.sidebarFileSelectionAnchorKey : key;
      const anchorIndex = orderedKeys.indexOf(anchorKey);
      const targetIndex = orderedKeys.indexOf(key);
      const range = orderedKeys.slice(Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex) + 1);
      this.sidebarSelectedFileKeys = multiSelect
        ? new Set([...this.sidebarSelectedFileKeys, ...range]) : new Set(range);
      this.sidebarFileSelectionAnchorKey = anchorKey;
    } else if (multiSelect) {
      const next = new Set(this.sidebarSelectedFileKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      this.sidebarSelectedFileKeys = next;
      this.sidebarFileSelectionAnchorKey = key;
    } else {
      this.sidebarSelectedFileKeys = new Set([key]);
      this.sidebarFileSelectionAnchorKey = key;
    }
    this.sidebarSelectedSessionIds.clear();
    this.applySidebarSelectionStyles();
    this.applySidebarFileSelectionStyles();
    void this.activateFile(key, null, { fromOpenFiles: true }).then(() => {
      if (!event.shiftKey && !multiSelect && this.activeFileKey === key && this.openFiles.get(key)?.model) {
        this.collapseMobileSidebarAfterSelection();
      }
    });
  }

  selectContextMenuFileKeys(key) {
    if (!this.sidebarSelectedFileKeys.has(key)) {
      this.sidebarSelectedFileKeys = new Set([key]);
      this.sidebarFileSelectionAnchorKey = key;
      this.sidebarSelectedSessionIds.clear();
      this.applySidebarSelectionStyles();
      this.applySidebarFileSelectionStyles();
    }
    const selected = this.sidebarSelectedFileKeys.has(key) ? [...this.sidebarSelectedFileKeys] : [key];
    const order = new Map(this.openFileKeysInRenderOrder().map((fileKey, index) => [fileKey, index]));
    return [...new Set(selected)].filter((fileKey) => this.openFiles.has(fileKey))
      .sort((left, right) => (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER));
  }

  handleSessionRowSelection(event, sessionId) {
    if (this.mobileSidebarSelecting) {
      this.toggleMobileSidebarSelection(sessionId);
      return;
    }
    this.setInteractionWorktreeFromElement(event.currentTarget, this.session(sessionId));
    const selectedWorktreeId = this.stateWorktreeId();
    const orderedIds = this.sidebarSessionIdsInRenderOrder()
      .filter((id) => this.worktreeIdForSession(this.session(id)) === selectedWorktreeId);
    const multiSelect = event.metaKey || event.ctrlKey;
    if (event.shiftKey) {
      const anchorId = this.sidebarSelectionAnchorId && orderedIds.includes(this.sidebarSelectionAnchorId)
        ? this.sidebarSelectionAnchorId : sessionId;
      const anchorIndex = orderedIds.indexOf(anchorId);
      const targetIndex = orderedIds.indexOf(sessionId);
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const range = orderedIds.slice(start, end + 1);
      this.sidebarSelectedSessionIds = multiSelect
        ? new Set([...this.sidebarSelectedSessionIds, ...range])
        : new Set(range);
      this.sidebarSelectionAnchorId = anchorId;
    } else if (multiSelect) {
      const next = new Set(this.sidebarSelectedSessionIds);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      this.sidebarSelectedSessionIds = next;
      this.sidebarSelectionAnchorId = sessionId;
    } else {
      this.sidebarSelectedSessionIds = new Set([sessionId]);
      this.sidebarSelectionAnchorId = sessionId;
    }
    this.sidebarSelectedFileKeys.clear();
    this.applySidebarSelectionStyles();
    this.applySidebarFileSelectionStyles();
    this.activate(sessionId);
    if (!event.shiftKey && !multiSelect) this.collapseMobileSidebarAfterSelection();
  }

  selectedSessionIdsForDrag(sessionId) {
    const selectedWorktreeId = this.stateWorktreeId();
    const selected = this.sidebarSelectedSessionIds.has(sessionId)
      ? [...this.sidebarSelectedSessionIds]
      : [sessionId];
    const order = new Map(this.sidebarSessionIdsInRenderOrder().map((id, index) => [id, index]));
    return [...new Set(selected)]
      .filter((id) => !!this.session(id) && this.worktreeIdForSession(this.session(id)) === selectedWorktreeId)
      .sort((left, right) => (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER));
  }

  selectContextMenuSessionIds(sessionId) {
    this.sidebarSelectedFileKeys.clear();
    this.applySidebarFileSelectionStyles();
    if (!this.sidebarSelectedSessionIds.has(sessionId)) {
      this.sidebarSelectedSessionIds = new Set([sessionId]);
      this.sidebarSelectionAnchorId = sessionId;
      this.applySidebarSelectionStyles();
    }
    return this.selectedSessionIdsForDrag(sessionId);
  }

  // A hold on a phone: the first one starts picking from just that terminal, later ones add to it.
  addMobileSidebarSelection(sessionId) {
    if (!this.mobileSidebarSelecting) {
      this.mobileSidebarSelecting = true;
      this.sidebarSelectedSessionIds = new Set();
    }
    this.sidebarSelectedSessionIds.add(sessionId);
    this.sidebarSelectionAnchorId = sessionId;
    this.sidebarSelectedFileKeys.clear();
    this.applySidebarFileSelectionStyles();
    this.syncMobileSidebarSelection();
  }

  toggleMobileSidebarSelection(sessionId) {
    if (!this.sidebarSelectedSessionIds.delete(sessionId)) this.sidebarSelectedSessionIds.add(sessionId);
    this.syncMobileSidebarSelection();
  }

  endMobileSidebarSelection() {
    if (!this.mobileSidebarSelecting) return;
    this.mobileSidebarSelecting = false;
    const active = this.activeId && this.activeFileKey === null ? this.activeId : null;
    this.sidebarSelectedSessionIds = new Set(active ? [active] : []);
    this.sidebarSelectionAnchorId = active;
    this.syncMobileSidebarSelection();
  }

  // Picking ends by itself once nothing is left picked: the last one tapped off, or its terminal closed.
  syncMobileSidebarSelection() {
    if (this.mobileSidebarSelecting && !this.sidebarSelectedSessionIds.size) {
      this.endMobileSidebarSelection();
      return;
    }
    document.body.classList.toggle("mobile-sidebar-selecting", this.mobileSidebarSelecting);
    const count = this.$("mobile-sidebar-selection-count");
    if (count) count.textContent = `${this.sidebarSelectedSessionIds.size} selected`;
    this.applySidebarSelectionStyles();
  }

  sessionIdsFromDragItem(dragItem) {
    if (dragItem?.kind !== "session") return [];
    const tokens = Array.isArray(dragItem.tokens) ? dragItem.tokens : [dragItem.token];
    return [...new Set(tokens
      .filter((token) => String(token).startsWith("session:"))
      .map((token) => String(token).slice("session:".length)))]
      .filter((id) => !!this.session(id));
  }

  sessionOrderWithSelectedIdsAroundTarget(selectedIds, targetId, after = false) {
    const selected = new Set(selectedIds);
    const order = this.sessionsForWorktree(this.stateWorktreeId()).map((session) => session.session_id)
      .filter((id) => !selected.has(id));
    const targetIndex = order.indexOf(targetId);
    if (targetIndex < 0) return order;
    order.splice(targetIndex + (after ? 1 : 0), 0, ...selectedIds);
    return order;
  }

  // The selected agents that are filed under an agent none of them is taking with them: filing one
  // into a group its parent is not in is what stops it being that agent's child, and without it the
  // terminal is in the group by every record and still drawn where it was.
  async releaseSpawnedFromStacks(sessionIds) {
    const staying = new Set(sessionIds);
    const leaving = sessionIds.filter((id) => {
      const parentId = this.session(id)?.spawned_by_session_id || "";
      return parentId && !staying.has(parentId);
    });
    if (leaving.length) await this.setSpawnedParent(leaving, "");
  }

  async moveSelectedSessionsIntoGroup(sessionIds, groupId, targetId = null, after = false) {
    if (groupId) await this.releaseSpawnedFromStacks(sessionIds);
    const selectedWorktreeId = this.stateWorktreeId();
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id) &&
      this.worktreeIdForSession(this.session(id)) === selectedWorktreeId);
    if (!ids.length) return;
    const state = this.getProjectState();
    const sessionGroups = { ...(state.session_groups || {}) };
    const selectedTokens = new Set(ids.map((id) => `session:${id}`));
    const layout = this.terminalLayout().filter((entry) => !selectedTokens.has(entry));
    for (const id of ids) {
      if (groupId) sessionGroups[id] = groupId;
      else delete sessionGroups[id];
    }
    if (!groupId) layout.push(...ids.map((id) => `session:${id}`));
    const patch = { session_groups: sessionGroups, terminal_layout: layout };
    if (groupId && targetId) {
      patch.session_order = this.sessionOrderWithSelectedIdsAroundTarget(
        ids.filter((id) => id !== targetId), targetId, after);
    }
    this.applyLocalProjectStatePatch(patch);
    this.queueSessionGroupAssignments(Object.fromEntries(ids.map((id) => [id, groupId || null])), targetId || "", after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  async moveSelectedSessionsToProject(sessionIds, project, navigate = true) {
    const sessions = [...new Set(sessionIds)].map((id) => this.session(id))
      .filter((session) => !!session && session.project !== project);
    if (!project || !sessions.length) return false;
    const responses = await Promise.all(sessions.map((session) => fetch(`/api/sessions/${session.session_id}/project`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project }),
    })));
    const failure = responses.find((response) => !response.ok);
    if (failure) {
      void uiAlert(`move ${sessions.length === 1 ? "terminal" : "terminals"} to project failed (${failure.status})`);
      await this.refresh();
      return false;
    }
    // A caller with more to do on the other side says so: following the terminals over there now would
    // reload the page out from under the rest of the move.
    if (!navigate) return true;
    if (this.projectSlug && this.projectSlug !== project) {
      location.href = `/p/${encodeURIComponent(project)}`;
      return true;
    }
    await this.refresh();
    return true;
  }

  // Everything in a group, and everything filed under what is in it: a spawned agent is drawn inside
  // its parent's row rather than the group's list, so moving the group without it would leave it
  // behind in a project its parent is no longer in.
  groupSessionIdsWithSpawned(groupId) {
    const wanted = [];
    const pending = [...this.groupSessionIds(groupId)];
    const seen = new Set();
    while (pending.length) {
      const sessionId = pending.shift();
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      wanted.push(sessionId);
      for (const child of this.sessions.filter((session) => session.spawned_by_session_id === sessionId)) {
        pending.push(child.session_id);
      }
    }
    return wanted;
  }

  async moveTerminalGroupToProject(groupId, project) {
    const group = this.terminalGroups().find((candidate) => candidate.id === groupId);
    const sessionIds = this.groupSessionIdsWithSpawned(groupId);
    if (!group || !project || !sessionIds.length) return;
    // Which id the group will have over there, settled before anything moves: the other project may
    // already have a group under this one's id -- this group's own, if it was moved from there once
    // before -- and finding that out afterwards leaves the terminals moved and ungrouped.
    const destinationId = await this.freeTerminalGroupId(project, group.id);
    if (!destinationId) return;
    // One at a time, so a refusal halfway through can say which terminals went: all at once, the ones
    // that moved are left in the other project with no way to tell them from the ones that did not.
    const moved = [];
    let uncertain = "";
    for (const sessionId of sessionIds) {
      // A request that never arrived and one that was refused leave the same question behind -- did
      // this terminal move? -- and both have to leave the ones that did go grouped and named. A
      // connection lost mid-move is the case where the answer is genuinely unknown, so it is asked
      // again below rather than assumed either way.
      let landed = false;
      try {
        const response = await fetch(`/api/sessions/${sessionId}/project`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project }),
        });
        landed = response.ok;
      } catch (error) {
        landed = false;
      }
      if (!landed) {
        // Asked of the terminal itself rather than of this project's list: a terminal that did move
        // is no longer in that list, and its absence would read as proof it stayed.
        const settled = await this.sessionProjectFromServer(sessionId);
        if (settled === project) moved.push(sessionId);
        else if (!settled) uncertain = sessionId;
        break;
      }
      moved.push(sessionId);
    }
    // The group is the project's, not the terminals': moving the terminals alone would scatter them
    // through the list they arrive in. It is made again on the other side, with the same name.
    if (moved.length) {
      const params = new URLSearchParams({ project, worktree_id: "root" });
      const response = await fetch(`/api/terminal-groups?${params}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ group_id: destinationId, name: group.name, collapsed: !!group.collapsed,
          session_ids: moved }),
      });
      if (!response.ok) void uiAlert(`moved the terminals, but could not group them there (${response.status})`);
    }
    // Nothing left in it here, so the group goes: leaving it behind is what makes moving it back land
    // on its own id. Waited for, because the page is about to follow the terminals to the other
    // project and a request still in the queue when it does never leaves -- which is how an empty
    // group was left behind in the project the terminals came from.
    if (moved.length === sessionIds.length) {
      this.removeTerminalGroup(group.id);
      await this.projectStateSavePromise;
    }
    else {
      const name = (id) => this.titlePresentation(this.session(id)).text || id;
      const stayed = sessionIds.filter((id) => !moved.includes(id) && id !== uncertain);
      void uiAlert(`moved ${moved.length} of ${sessionIds.length} to ${project}.` +
        (stayed.length ? ` Still here: ${stayed.map(name).join(", ")}.` : "") +
        // Said plainly rather than counted as one or the other: the deck asked and got no answer.
        (uncertain ? ` Could not tell where ${name(uncertain)} ended up — check both projects.` : "") +
        " Try again to move the rest.");
    }
    if (moved.length && this.projectSlug && this.projectSlug !== project) {
      location.href = `/p/${encodeURIComponent(project)}`;
      return;
    }
    await this.refresh();
  }

  // What the server says about one terminal, whichever project it is in: session ids are global, so
  // this answers for a terminal that has just left the project whose list this window is showing.
  // Empty when the question cannot be put, which is not the same as an answer.
  async sessionProjectFromServer(sessionId) {
    try {
      const response = await fetch(`/api/sessions/${sessionId}`);
      if (!response.ok) return "";
      const session = await response.json();
      return String(session?.project || "");
    } catch (error) {
      return "";
    }
  }

  // An id nothing in that project is using: this group's own where it is free, a new one where it is
  // not. Empty when the project cannot be read, which is its own answer -- moving terminals into a
  // project whose groups cannot be listed would leave them there ungrouped.
  async freeTerminalGroupId(project, preferredId) {
    const params = new URLSearchParams({ project, worktree_id: "root" });
    let taken = [];
    try {
      const response = await fetch(`/api/terminal-groups?${params}`);
      if (!response.ok) throw new Error(String(response.status));
      taken = await response.json();
    } catch (error) {
      void uiAlert(`could not read the groups of ${project} (${error.message})`);
      return "";
    }
    const groups = Array.isArray(taken?.terminal_groups) ? taken.terminal_groups : [];
    const used = new Set(groups.map((group) => String(group.id || "")));
    return used.has(preferredId) ? this.newTerminalGroupId() : preferredId;
  }

  repositionSelectedSessions(sessionIds, targetId, after = false) {
    const selectedWorktreeId = this.stateWorktreeId();
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id) && id !== targetId &&
      this.worktreeIdForSession(this.session(id)) === selectedWorktreeId);
    const target = this.session(targetId);
    if (!ids.length || !target || this.worktreeIdForSession(target) !== selectedWorktreeId) return;
    const state = this.getProjectState();
    const targetGroupId = state.session_groups?.[targetId] || null;
    if (targetGroupId) {
      this.moveSelectedSessionsIntoGroup(ids, targetGroupId, targetId, after);
      return;
    }
    const selectedTokens = new Set(ids.map((id) => `session:${id}`));
    const sessionGroups = { ...(state.session_groups || {}) };
    for (const id of ids) delete sessionGroups[id];
    const layout = this.terminalLayout().filter((entry) => !selectedTokens.has(entry));
    const targetIndex = layout.indexOf(`session:${targetId}`);
    if (targetIndex < 0) return;
    layout.splice(targetIndex + (after ? 1 : 0), 0, ...ids.map((id) => `session:${id}`));
    this.applyLocalProjectStatePatch({
      session_groups: sessionGroups,
      terminal_layout: layout,
      session_order: this.sessionOrderWithSelectedIdsAroundTarget(ids, targetId, after),
    });
    this.queueSessionGroupAssignments(Object.fromEntries(ids.map((id) => [id, null])), targetId, after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  repositionSelectedSessionsAroundLayoutToken(sessionIds, targetToken, after = false) {
    const selectedWorktreeId = this.stateWorktreeId();
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id) &&
      this.worktreeIdForSession(this.session(id)) === selectedWorktreeId);
    if (!ids.length || !targetToken) return;
    const state = this.getProjectState();
    const selectedTokens = new Set(ids.map((id) => `session:${id}`));
    const layout = this.terminalLayout().filter((entry) => !selectedTokens.has(entry));
    const targetIndex = layout.indexOf(targetToken);
    if (targetIndex < 0) return;
    const sessionGroups = { ...(state.session_groups || {}) };
    for (const id of ids) delete sessionGroups[id];
    layout.splice(targetIndex + (after ? 1 : 0), 0, ...ids.map((id) => `session:${id}`));
    this.applyLocalProjectStatePatch({ session_groups: sessionGroups, terminal_layout: layout });
    this.queueSessionGroupAssignments(Object.fromEntries(ids.map((id) => [id, null])));
    const moves = after ? [...ids].reverse() : ids;
    for (const id of moves) this.queueTerminalLayoutMove(`session:${id}`, targetToken, after);
    this.renderList();
  }

  async groupSelectedSessionsFromDrop(sessionIds, targetId, after = false) {
    const selectedWorktreeId = this.stateWorktreeId();
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id) && id !== targetId &&
      this.worktreeIdForSession(this.session(id)) === selectedWorktreeId);
    const target = this.session(targetId);
    if (!ids.length || !target || this.worktreeIdForSession(target) !== selectedWorktreeId) return;
    const state = this.getProjectState();
    const sessionGroups = state.session_groups || {};
    const targetGroupId = sessionGroups[targetId] || null;
    if (targetGroupId) {
      this.moveSelectedSessionsIntoGroup(ids, targetGroupId, targetId, after);
      return;
    }
    const sourceGroupIds = [...new Set(ids.map((id) => sessionGroups[id]).filter(Boolean))];
    if (sourceGroupIds.length === 1) {
      this.moveSelectedSessionsIntoGroup([...ids, targetId], sourceGroupIds[0], targetId, after);
      return;
    }
    const name = await uiPrompt("Name for the new terminal group", `${this.effectiveTitle(target)} group`);
    if (!name || !name.trim()) return;
    const group = { id: this.newTerminalGroupId(), name: name.trim(), collapsed: false };
    const allIds = [...ids, targetId];
    const allTokens = new Set(allIds.map((id) => `session:${id}`));
    const currentLayout = this.terminalLayout();
    const targetIndex = currentLayout.indexOf(`session:${targetId}`);
    const layout = currentLayout.filter((entry) => !allTokens.has(entry));
    layout.splice(targetIndex < 0 ? layout.length : Math.min(targetIndex, layout.length), 0, `group:${group.id}`);
    const nextSessionGroups = { ...sessionGroups };
    for (const id of allIds) nextSessionGroups[id] = group.id;
    this.applyLocalProjectStatePatch({
      terminal_groups: [...this.terminalGroups(), group],
      session_groups: nextSessionGroups,
      terminal_layout: layout,
      session_order: this.sessionOrderWithSelectedIdsAroundTarget(ids, targetId, after),
    });
    this.queueTerminalGroupCreate(group, allIds, `session:${targetId}`, after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  moveSessionToGroup(sessionId, groupId, targetId = null, after = false) {
    const state = this.getProjectState();
    const currentGroupId = state.session_groups?.[sessionId] || null;
    if (currentGroupId === groupId && targetId) {
      this.reorderGroupedSessions(sessionId, targetId, after);
      return;
    }
    const sessionGroups = { ...(state.session_groups || {}) };
    if (groupId) sessionGroups[sessionId] = groupId;
    else delete sessionGroups[sessionId];
    const patch = { session_groups: sessionGroups };
    const layout = this.terminalLayout().filter((entry) => entry !== `session:${sessionId}`);
    if (groupId) {
      patch.terminal_layout = layout;
    } else {
      const targetIndex = targetId ? layout.indexOf(`session:${targetId}`) : -1;
      if (targetIndex >= 0) layout.splice(targetIndex + (after ? 1 : 0), 0, `session:${sessionId}`);
      else {
        const oldGroupIndex = currentGroupId ? layout.indexOf(`group:${currentGroupId}`) : -1;
        layout.splice(oldGroupIndex >= 0 ? oldGroupIndex + 1 : layout.length, 0, `session:${sessionId}`);
      }
      patch.terminal_layout = layout;
    }
    if (groupId && targetId) {
      const order = this.sessions.map((session) => session.session_id).filter((id) => id !== sessionId);
      const targetIndex = order.indexOf(targetId);
      if (targetIndex >= 0) order.splice(targetIndex + (after ? 1 : 0), 0, sessionId);
      patch.session_order = order;
    }
    this.applyLocalProjectStatePatch(patch);
    this.queueSessionGroupAssignments({ [sessionId]: groupId || null }, targetId || "", after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  terminalLayout(sessions = this.sessions) {
    const state = this.getProjectState();
    const scopedSessions = this.worktreeId === ALL_WORKTREES_ID && !this.renderWorktreeId
      ? this.sessionsForWorktree(this.stateWorktreeId(), sessions) : sessions;
    const groups = this.terminalGroups();
    const groupIds = new Set(groups.map((group) => group.id));
    const sessionIds = new Set(scopedSessions.map((session) => session.session_id));
    const sessionGroups = state.session_groups || {};
    const layout = [];
    const seen = new Set();
    const add = (entry) => {
      if (seen.has(entry)) return;
      const [kind, id] = String(entry).split(":", 2);
      if (kind === "group" && !groupIds.has(id)) return;
      if (kind === "session" && (!sessionIds.has(id) || sessionGroups[id])) return;
      if (kind !== "group" && kind !== "session") return;
      seen.add(entry);
      layout.push(entry);
    };
    if (Array.isArray(state.terminal_layout)) {
      state.terminal_layout.forEach(add);
    } else {
      // Migrate older group state by placing each group beside its earliest
      // member instead of losing the relationship at the end of the list.
      const orderedIds = state.session_order?.length
        ? state.session_order
        : scopedSessions.map((session) => session.session_id);
      const groupsAt = new Map();
      for (const group of groups) {
        const memberIndex = orderedIds.findIndex((id) => sessionGroups[id] === group.id);
        if (memberIndex >= 0) {
          if (!groupsAt.has(memberIndex)) groupsAt.set(memberIndex, []);
          groupsAt.get(memberIndex).push(group);
        }
      }
      for (let index = 0; index <= orderedIds.length; index += 1) {
        for (const group of groupsAt.get(index) || []) add(`group:${group.id}`);
        if (index < orderedIds.length) add(`session:${orderedIds[index]}`);
      }
    }
    for (const session of scopedSessions) add(`session:${session.session_id}`);
    for (const group of groups) add(`group:${group.id}`);
    return layout;
  }

  migrateLegacyPinnedLayout() {
    const state = this.getProjectState();
    const pinnedSessions = new Set(state.pinned_sessions || []);
    const pinnedGroups = new Set(state.pinned_groups || []);
    if (!pinnedSessions.size && !pinnedGroups.size) return;
    const sessionGroups = state.session_groups || {};
    for (const [sessionId, groupId] of Object.entries(sessionGroups)) {
      if (pinnedSessions.has(sessionId)) pinnedGroups.add(groupId);
    }
    const legacyTokens = new Set([
      ...[...pinnedGroups].map((id) => `group:${id}`),
      ...[...pinnedSessions]
        .filter((id) => !sessionGroups[id])
        .map((id) => `session:${id}`),
    ]);
    const layout = this.terminalLayout();
    const top = layout.filter((entry) => legacyTokens.has(entry));
    const nextLayout = [...top, ...layout.filter((entry) => !legacyTokens.has(entry))];
    this.applyLocalProjectStatePatch({ terminal_layout: nextLayout, pinned_sessions: [], pinned_groups: [] });
    for (const token of [...top].reverse()) this.queueTerminalLayoutMove(token, "", false, true);
    this.patchProjectState({ pinned_sessions: [], pinned_groups: [] });
  }

  moveTerminalLayoutToTop(token) {
    const current = this.terminalLayout();
    if (!current.includes(token)) return;
    const layout = current.filter((entry) => entry !== token);
    layout.unshift(token);
    this.applyLocalProjectStatePatch({ terminal_layout: layout });
    this.queueTerminalLayoutMove(token, "", false, true);
    this.renderList();
  }

  reorderTerminalLayout(draggedToken, targetToken, after = false) {
    const state = this.getProjectState();
    const layout = this.terminalLayout().filter((entry) => entry !== draggedToken);
    const targetIndex = layout.indexOf(targetToken);
    if (targetIndex < 0) return;
    layout.splice(targetIndex + (after ? 1 : 0), 0, draggedToken);
    const patch = { terminal_layout: layout };
    const [kind, id] = draggedToken.split(":", 2);
    if (kind === "session" && state.session_groups?.[id]) {
      const oldGroupId = state.session_groups[id];
      const sessionGroups = { ...(state.session_groups || {}) };
      delete sessionGroups[id];
      patch.session_groups = sessionGroups;
    }
    this.applyLocalProjectStatePatch(patch);
    if (kind === "session" && state.session_groups?.[id]) this.queueSessionGroupAssignments({ [id]: null });
    this.queueTerminalLayoutMove(draggedToken, targetToken, after);
    this.renderList();
  }

  reorderGroupedSessions(draggedId, targetId, after = false) {
    const ids = this.sessions.map((session) => session.session_id).filter((id) => id !== draggedId);
    const targetIndex = ids.indexOf(targetId);
    if (targetIndex < 0) return;
    ids.splice(targetIndex + (after ? 1 : 0), 0, draggedId);
    this.applyLocalProjectStatePatch({ session_order: ids });
    this.queueSessionOrderMove([draggedId], targetId, after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  mergeTerminalGroups(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const groups = this.terminalGroups();
    if (!groups.some((group) => group.id === sourceId) || !groups.some((group) => group.id === targetId)) return;
    const state = this.getProjectState();
    const sessionGroups = { ...(state.session_groups || {}) };
    for (const [sessionId, groupId] of Object.entries(sessionGroups)) {
      if (groupId === sourceId) sessionGroups[sessionId] = targetId;
    }
    this.applyLocalProjectStatePatch({
      terminal_groups: groups.filter((group) => group.id !== sourceId),
      session_groups: sessionGroups,
      terminal_layout: this.terminalLayout().filter((entry) => entry !== `group:${sourceId}`),
    });
    this.queueTerminalGroupMerge(sourceId, targetId);
    this.renderList();
  }

  async groupSessionsFromDrop(draggedId, targetId, after = false) {
    const state = this.getProjectState();
    const sessionGroups = { ...(state.session_groups || {}) };
    const draggedGroupId = sessionGroups[draggedId] || null;
    const targetGroupId = sessionGroups[targetId] || null;
    if (draggedGroupId && draggedGroupId === targetGroupId) {
      this.reorderGroupedSessions(draggedId, targetId, after);
      return;
    }
    if (targetGroupId) {
      this.assignSessionGroup(draggedId, targetGroupId);
      this.reorderGroupedSessions(draggedId, targetId, after);
      return;
    }
    if (draggedGroupId) {
      this.assignSessionGroup(targetId, draggedGroupId);
      // The dragged member remains the anchor: dropping after the target
      // means the target belongs immediately before the dragged member.
      this.reorderGroupedSessions(targetId, draggedId, !after);
      return;
    }
    const dragged = this.session(draggedId), target = this.session(targetId);
    if (!dragged || !target) return;
    const suggestion = `${this.effectiveTitle(target)} group`;
    const name = await uiPrompt("Name for the new terminal group", suggestion);
    if (!name || !name.trim()) return;
    const group = { id: this.newTerminalGroupId(), name: name.trim(), collapsed: false };
    const layout = this.terminalLayout().filter((entry) => entry !== `session:${draggedId}` && entry !== `session:${targetId}`);
    const targetIndex = this.terminalLayout().indexOf(`session:${targetId}`);
    layout.splice(targetIndex < 0 ? layout.length : Math.min(targetIndex, layout.length), 0, `group:${group.id}`);
    sessionGroups[draggedId] = group.id;
    sessionGroups[targetId] = group.id;
    this.applyLocalProjectStatePatch({ terminal_groups: [...this.terminalGroups(), group], session_groups: sessionGroups,
      terminal_layout: layout });
    this.queueTerminalGroupCreate(group, [draggedId, targetId], `session:${targetId}`, after);
    this.reorderGroupedSessions(draggedId, targetId, after);
  }

  // Where a row is drawn in the layout, which is not always the row itself: a spawned agent is drawn
  // inside the agent that spawned it, and its own token is nowhere in the layout -- so a group made
  // from one landed at the end of the list rather than where the row was.
  layoutAnchorTokenFor(sessionId) {
    const groups = this.getProjectState().session_groups || {};
    const seen = new Set();
    let id = sessionId;
    while (id && !seen.has(id)) {
      seen.add(id);
      if (groups[id]) return `group:${groups[id]}`;
      const parentId = this.session(id)?.spawned_by_session_id || "";
      if (!parentId) return `session:${id}`;
      id = parentId;
    }
    return `session:${sessionId}`;
  }

  createTerminalGroupFromSession(sessionId) {
    this.createTerminalGroupFromSessions([sessionId]);
  }

  async createTerminalGroupFromSessions(sessionIds, anchorSessionId = "") {
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id));
    if (!ids.length) return;
    const anchorId = ids.includes(anchorSessionId) ? anchorSessionId : ids[0];
    // Worked out before anything is unfiled, because where the new group belongs is where the row
    // that was right-clicked is drawn now.
    const anchorToken = this.layoutAnchorTokenFor(anchorId);
    const firstSession = this.session(anchorId);
    const suggestion = ids.length === 1 ? `${this.effectiveTitle(firstSession)} group`
      : `${this.effectiveTitle(firstSession)} + ${ids.length - 1} group`;
    const name = await uiPrompt("Name for the new terminal group", suggestion);
    if (!name || !name.trim()) return;
    // After the name and not before it: a spawned agent is drawn under the agent that spawned it
    // wherever it is filed, so one whose parent is staying behind has to leave that stack to appear
    // in the group -- but a dialog that was cancelled asked for no group and must change nothing.
    await this.releaseSpawnedFromStacks(ids);
    const state = this.getProjectState();
    const sessionGroups = { ...(state.session_groups || {}) };
    const group = { id: this.newTerminalGroupId(), name: name.trim(), collapsed: false };
    const layout = this.terminalLayout();
    const selectedTokens = new Set(ids.map((id) => `session:${id}`));
    const anchorIndex = layout.indexOf(anchorToken);
    const nextLayout = layout.filter((entry) => !selectedTokens.has(entry));
    const retainedAnchorIndex = nextLayout.indexOf(anchorToken);
    // After the thing the row was drawn inside -- its group, or the agent it was filed under -- and in
    // the row's own place when it was drawn at the top level.
    const insertAfterAnchor = anchorToken !== `session:${anchorId}` && retainedAnchorIndex >= 0;
    const insertIndex = insertAfterAnchor ? retainedAnchorIndex + 1
      : anchorIndex < 0 ? nextLayout.length : Math.min(anchorIndex, nextLayout.length);
    nextLayout.splice(insertIndex, 0, `group:${group.id}`);
    for (const id of ids) sessionGroups[id] = group.id;
    this.applyLocalProjectStatePatch({
      terminal_groups: [...this.terminalGroups(), group],
      session_groups: sessionGroups,
      terminal_layout: nextLayout,
    });
    this.queueTerminalGroupCreate(group, ids, anchorIndex < 0 ? "" : anchorToken, insertAfterAnchor);
    this.renderList();
  }

  removeTerminalGroup(groupId) {
    const group = this.terminalGroups().find((candidate) => candidate.id === groupId);
    if (!group) return;
    this.applyLocalProjectStatePatch(this.terminalGroupDeletionPatch(groupId));
    this.queueTerminalGroupDelete(groupId);
    this.renderList();
  }

  async closeAllInTerminalGroup(groupId) {
    const sessionGroups = this.getProjectState().session_groups || {};
    const sessions = this.sessions.filter((session) => sessionGroups[session.session_id] === groupId);
    if (!sessions.length) return;
    const group = this.terminalGroups().find((candidate) => candidate.id === groupId);
    const label = group?.name || "this group";
    if (!await uiConfirm(`Close all ${sessions.length} terminals in "${label}"?`)) return;
    if (!await uiConfirm(`Confirm closing all terminals in "${label}". Running agents will be stopped.`)) return;
    const responses = await Promise.all(sessions.map((session) => fetch(`/api/sessions/${session.session_id}`, { method: "DELETE" })));
    if (responses.some((response) => response.ok)) this.restoreLastClosedTerminalNeedsConfirmation = false;
    this.refresh();
  }

  openTerminalGroupContextMenu(event, group) {
    event.preventDefault();
    event.stopPropagation();
    group = this.terminalGroups().find((candidate) => candidate.id === group.id) || group;
    const menu = this.$("context-menu");
    menu.textContent = "";
    this.contextMenuTarget = { type: "group", id: group.id };
    this.addContextItem(menu, this.shortcutLabel("Move group to top", "move-active-to-top"),
      () => this.moveTerminalLayoutToTop(`group:${group.id}`), "arrow-up");
    this.addContextItem(menu, group.collapsed ? "Expand group" : "Collapse group",
      () => this.toggleTerminalGroup(group.id), group.collapsed ? "chevron-down" : "chevron-up");
    this.addContextItem(menu, this.shortcutLabel("Rename group", "rename-terminal"),
      () => this.renameTerminalGroup(group.id), "edit");
    this.addContextItem(menu, this.shortcutLabel("Mark group as unread", "mark-terminal-unread"),
      () => this.markTerminalGroupUnread(group.id), "eye-closed");
    this.addContextItem(menu, this.shortcutLabel("Remove grouping", "create-terminal-group-from-active"),
      () => this.removeTerminalGroup(group.id), "ungroup-by-ref-type");
    // The same move a single terminal offers, for everything in the group at once: moving them one by
    // one leaves the group behind and scatters them through the list they arrive in.
    if (!this.vscodeMode) {
      const elsewhere = this.projects.filter((project) => project.name && project.name !== this.projectSlug);
      this.addContextSubmenu(menu, "Move group to project…",
        elsewhere.length ? elsewhere.map((project) => ({
          label: project.name, icon: "folder",
          handler: () => void this.moveTerminalGroupToProject(group.id, project.name),
        })) : [{ label: "No other registered projects", handler: null, icon: "info" }], "arrow-swap");
    }
    this.addContextItem(menu, this.shortcutLabel("Close all", "close-item"),
      () => this.closeAllInTerminalGroup(group.id), "close-all");
    this.positionContextMenu(menu, event.clientX, event.clientY);
  }

  attachGroupDropTarget(element, groupId) {
    element.ondragover = (event) => {
      if (this.dragItem?.type !== "layout" || this.dragItem.kind !== "session") return;
      event.preventDefault();
      this.clearDragLandingIndicator();
      element.classList.add("drop-group");
    };
    element.ondragleave = () => {
      element.classList.remove("drop-group");
      this.clearDragGroupingTimer();
    };
    element.ondrop = (event) => {
      if (this.dragItem?.type !== "layout" || this.dragItem.kind !== "session") return;
      event.preventDefault();
      const sessionIds = this.sessionIdsFromDragItem(this.dragItem);
      this.clearDragLandingIndicator();
      this.moveSelectedSessionsIntoGroup(sessionIds, groupId);
      this.dragItem = null;
    };
  }

  appendTerminalLayoutDropZone(list, targetToken, after = false) {
    if (this.vscodeMode || !targetToken) return;
    const zone = document.createElement("div");
    zone.className = "terminal-layout-drop-zone";
    zone.dataset.worktreeId = this.stateWorktreeId();
    zone.ondragover = (event) => {
      this.setInteractionWorktreeFromElement(zone);
      const source = this.dragItem;
      if (!source || source.type !== "layout" || source.token === targetToken ||
          (source.worktreeId && source.worktreeId !== this.stateWorktreeId())) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      this.clearDragLandingIndicator();
      zone.classList.add("drop-target");
    };
    zone.ondragleave = (event) => {
      if (!event.relatedTarget || !zone.contains(event.relatedTarget)) zone.classList.remove("drop-target");
    };
    zone.ondrop = (event) => {
      this.setInteractionWorktreeFromElement(zone);
      event.preventDefault();
      const source = this.dragItem;
      if (source?.type === "layout" && source.token !== targetToken &&
          (!source.worktreeId || source.worktreeId === this.stateWorktreeId())) {
        if (source.kind === "session") {
          const sessionIds = this.sessionIdsFromDragItem(source);
          // The zones sit at the list's top level, so a spawned child dropped into one is leaving
          // its stack -- the same escape a drop onto an outside row performs. Without the un-file
          // first, the layout move below runs against a row that is not drawn from the layout and
          // the drop visibly does nothing.
          const dragged = new Set(sessionIds);
          const escaping = sessionIds.filter((id) =>
            (this.session(id)?.spawned_by_session_id || "") && !dragged.has(this.session(id).spawned_by_session_id));
          if (escaping.length) {
            void this.setSpawnedParent(escaping, "").then(() =>
              this.repositionSelectedSessionsAroundLayoutToken(sessionIds, targetToken, after));
          } else this.repositionSelectedSessionsAroundLayoutToken(sessionIds, targetToken, after);
        } else this.reorderTerminalLayout(source.token, targetToken, after);
      }
      zone.classList.remove("drop-target");
      this.clearDragLandingIndicator();
      this.dragItem = null;
    };
    list.appendChild(zone);
  }

  async loadProjects() {
    if (this.vscodeMode) {
      this.projects = [];
      const button = this.$("project-select");
      button.disabled = true;
      button.style.display = "none";
      button.classList.add("hidden");
      if (!this.vscodeEditorMode) this.projectSlug = null;
      return;
    }
    try {
      const res = await fetch("/api/projects");
      this.projects = await res.json();
    } catch (err) {
      this.projects = [];
    }
    const button = this.$("project-select");
    button.disabled = false;
    button.style.display = "";
    button.classList.remove("hidden");
    this.applyVscodeDefaultProjectState();
    if (this.vscodeMode) {
      button.disabled = true;
      button.style.display = "none";
      button.classList.add("hidden");
      return;
    }
    this.updateHeaderPickerDisplay("project");
    await this.loadWorktrees();
  }

  async loadWorktrees() {
    const row = this.$("worktree-header-row");
    const button = this.$("worktree-select");
    if (!row || !button || !this.projectSlug || this.vscodeMode) {
      this.worktrees = [];
      row?.classList.add("hidden");
      this.updateHeaderAddMenu();
      return;
    }
    try {
      const response = await fetch(`/api/worktrees?project=${encodeURIComponent(this.projectSlug)}`);
      if (!response.ok) throw new Error("worktree list failed");
      this.worktrees = await response.json();
    } catch (error) {
      this.worktrees = [];
    }
    const availableWorktrees = this.worktrees.filter((worktree) => worktree.available);
    const requestedWorktreeUrlSegment = this.requestedWorktreeUrlSegment;
    const requestedWorktree = this.worktreeForUrlSegment(requestedWorktreeUrlSegment);
    if (requestedWorktreeUrlSegment && !requestedWorktree) {
      // A worktree segment nothing here answers to -- deleted since the link was made, or never a
      // worktree at all. Throwing here left the page on "loading TermDeck…" for good; the project
      // root is what the address was about, so that is where it lands. Whatever the rest of the
      // address asked for (a terminal, a file) belonged to that worktree and goes with it.
      console.warn(`unknown worktree in address, opening the project root instead: ${requestedWorktreeUrlSegment}`);
      this.worktreeId = "root";
      this.initialNav = null;
    }
    if (requestedWorktree) this.worktreeId = requestedWorktree.id;
    this.requestedWorktreeUrlSegment = "";
    if (!this.worktrees.length) {
      row.classList.add("hidden");
      this.updateHeaderAddMenu();
      return;
    }
    const saved = this.settings.selected_worktrees?.[this.projectSlug] ||
      localStorage.getItem(`termdeck.${this.projectSlug}.worktree_id`) || "";
    const availableIds = new Set(availableWorktrees.map((worktree) => worktree.id));
    if (availableWorktrees.length > 1) availableIds.add(ALL_WORKTREES_ID);
    if (!availableIds.has(this.worktreeId)) this.worktreeId = availableIds.has(saved) ? saved : "root";
    if (!availableIds.has(this.worktreeId)) this.worktreeId = "root";
    this.updateHeaderPickerDisplay("worktree");
    row.classList.remove("hidden");
    this.updateHeaderAddMenu();
  }

  async switchWorktree(worktreeId) {
    if (worktreeId === ALL_WORKTREES_ID && this.worktrees.filter((worktree) => worktree.available).length > 1) {
      this.worktreeId = ALL_WORKTREES_ID;
    } else {
      const selected = this.worktrees.find((worktree) => worktree.id === worktreeId);
      if (!selected || !selected.available) return;
      this.worktreeId = selected.id;
    }
    this.interactionWorktreeId = this.worktreeId === ALL_WORKTREES_ID ? this.interactionWorktreeId : this.worktreeId;
    if (this.worktreeId !== ALL_WORKTREES_ID) this.recordHeaderPickerVisit("worktree", this.worktreeId);
    this.updateHeaderPickerDisplay("worktree");
    this.disconnectRecentFilesWatch();
    this.unreadSessions = this.unreadSessionIdsForCurrentWorktreeView();
    this.settings.selected_worktrees = { ...(this.settings.selected_worktrees || {}), [this.projectSlug]: this.worktreeId };
    this.saveSettings();
    localStorage.setItem(`termdeck.${this.projectSlug}.worktree_id`, this.worktreeId);
    history.pushState({ kind: "init" }, "", this.navUrl({ kind: "init" }));
    if (this.fileHistoryTabKey !== null) this.closeFileHistory(false);
    this.activeId = null;
    this.activeFileKey = null;
    this.openFiles.clear();
    this.treeRoot = null;
    await this.refresh();
    this.setSideView("terminals", false);
  }

  async addProjectFromHeader() {
    await this.chooseProjectFolder();
  }

  chooseSessionArchive() {
    if (!this.projectSlug) {
      void uiAlert("Select a project before importing a session.");
      return;
    }
    const input = this.$("session-import-input");
    input.value = "";
    input.click();
  }

  async importSessionArchive(file) {
    const form = new FormData();
    form.append("file", file);
    this.$("status-name").textContent = "checking session archive…";
    try {
      const inspectionResponse = await fetch("/api/imports/inspect", { method: "POST", body: form });
      const inspection = await inspectionResponse.json().catch(() => ({}));
      if (!inspectionResponse.ok) throw new Error(inspection.detail || `archive inspection failed: ${inspectionResponse.status}`);
      const sessionCount = Number(inspection.sessions || 0);
      let importMode = "merge";
      if (sessionCount > 1) {
        const createNewProject = await uiConfirm(
          `${file.name} contains ${sessionCount} sessions. Open it as a separate project, or merge the sessions into ` +
          `${this.projectSlug}?`,
          { title: "Choose import destination", confirmLabel: "New project", cancelLabel: "Merge current" });
        importMode = createNewProject ? "new" : "merge";
      }
      const destination = importMode === "new" ? "a new project" : this.projectSlug;
      const confirmed = await uiConfirm(
        `Import ${sessionCount === 1 ? "1 dormant session" : `${sessionCount} dormant sessions`} into ${destination}? ` +
        "Source files and Git worktrees are not included. Opening an imported tab may run or resume its saved command, " +
        "so import only an archive you trust.",
        { title: "Import sessions", confirmLabel: "Import", cancelLabel: "Cancel" });
      if (!confirmed) {
        this.$("status-name").textContent = "import cancelled";
        return;
      }
      const upload = new FormData();
      upload.append("file", file);
      const legacySession = inspection.archive_type === "legacy-session";
      const params = legacySession
        ? new URLSearchParams({ project: this.projectSlug, worktree_id: this.stateWorktreeId(), trusted: "true" })
        : new URLSearchParams({ project: this.projectSlug, trusted: "true", import_mode: importMode });
      this.$("status-name").textContent = "importing sessions…";
      const route = legacySession ? "/api/sessions/import" : "/api/projects/import";
      const response = await fetch(`${route}?${params}`, { method: "POST", body: upload });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || `session import failed: ${response.status}`);
      if (payload.created_project) {
        const url = new URL(`/p/${encodeURIComponent(payload.target_project)}`, location.href);
        this.showWorktreeResult("Project imported", payload.target_project, url, payload.project_root || "");
        this.$("status-name").textContent = `imported ${payload.sessions || sessionCount} dormant session(s)`;
        return;
      }
      await this.refresh();
      const importedCount = payload.sessions || (payload.session ? 1 : sessionCount);
      const unmatched = payload.unmatched_worktrees?.length
        ? ` · ${payload.unmatched_worktrees.length} worktree(s) placed in root` : "";
      this.$("status-name").textContent = `imported ${importedCount} dormant session(s)${unmatched}`;
    } catch (error) {
      this.$("status-name").textContent = `unable to import sessions: ${error.message}`;
    }
  }

  async exportProjectArchive() {
    if (!this.projectSlug) return;
    this.$("status-name").textContent = "exporting all sessions…";
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(this.projectSlug)}/export`);
      if (!response.ok) throw new Error(`project export failed: ${response.status}`);
      const disposition = response.headers.get("Content-Disposition") || "";
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] || "project.termdeck-project";
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
      this.$("status-name").textContent = "exported all sessions";
    } catch (error) {
      this.$("status-name").textContent = `unable to export project: ${error.message}`;
    }
  }

  headerPickerElements(kind) {
    return {
      button: this.$(`${kind}-select`), input: this.$(`${kind}-select-input`), label: this.$(`${kind}-select-label`),
      list: this.$(`${kind}-select-list`), menu: this.$(`${kind}-select-menu`), summary: this.$(`${kind}-select-summary`),
    };
  }

  headerPickerOptions(kind) {
    if (kind === "project") {
      return this.sortHeaderPickerOptionsByRecency(kind,
        [{ value: "", label: "All projects", detail: "", disabled: false }, ...this.projects.map((project) => ({
          value: project.name, label: project.name, detail: this.compactProjectPath(project.root), disabled: false,
        }))]);
    }
    const available = this.worktrees.filter((worktree) => worktree.available);
    const options = available.length > 1
      ? [{ value: ALL_WORKTREES_ID, label: "All worktrees", detail: "Every worktree", disabled: false }]
      : [];
    return this.sortHeaderPickerOptionsByRecency(kind, [...options, ...this.worktrees.map((worktree) => ({
      value: worktree.id, label: `${worktree.branch || worktree.name || worktree.path}${worktree.available ? "" : " (missing)"}`,
      detail: this.compactProjectPath(worktree.path), disabled: !worktree.available,
    }))]);
  }

  headerPickerRecentKey(kind) {
    if (kind === "project") return HEADER_PICKER_RECENT_PROJECTS_KEY;
    if (kind === "worktree" && this.projectSlug) return `${HEADER_PICKER_RECENT_WORKTREES_KEY_PREFIX}${this.projectSlug}`;
    return "";
  }

  headerPickerRecentValues(kind) {
    const key = this.headerPickerRecentKey(kind);
    if (!key) return [];
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(parsed) ? parsed.filter((value) => typeof value === "string") : [];
    } catch {
      return [];
    }
  }

  recordHeaderPickerVisit(kind, value) {
    const key = this.headerPickerRecentKey(kind);
    const slug = String(value || "");
    if (!key || !slug) return;
    const recent = this.headerPickerRecentValues(kind).filter((entry) => entry !== slug);
    recent.unshift(slug);
    try {
      localStorage.setItem(key, JSON.stringify(recent.slice(0, HEADER_PICKER_RECENT_MAX)));
    } catch (_error) {
      // a private window or blocked storage just loses the memory, not the deck
    }
  }

  sortHeaderPickerOptionsByRecency(kind, options) {
    // The "All ..." rows stay pinned at the top; visited entries follow in recency order, and
    // anything never visited keeps its server order after them. A copy: the server order of the
    // underlying lists is left alone for everything else that reads them.
    const rank = new Map(this.headerPickerRecentValues(kind).map((value, index) => [value, index]));
    const pinned = [];
    const visited = [];
    const rest = [];
    for (const option of options) {
      if (option.value === "" || option.value === ALL_WORKTREES_ID) pinned.push(option);
      else if (rank.has(option.value)) visited.push(option);
      else rest.push(option);
    }
    visited.sort((a, b) => rank.get(a.value) - rank.get(b.value));
    return [...pinned, ...visited, ...rest];
  }

  currentHeaderPickerValue(kind) {
    return kind === "project" ? this.projectSlug || "" : this.worktreeId;
  }

  matchingHeaderPickerOptions(kind) {
    const input = this.headerPickerElements(kind).input;
    const query = String(input?.value || "").trim().toLowerCase();
    const options = this.headerPickerOptions(kind);
    if (!query) return options;
    const prefix = options.filter((option) => option.label.toLowerCase().startsWith(query));
    const rest = options.filter((option) => !option.label.toLowerCase().startsWith(query) &&
      `${option.label} ${option.detail}`.toLowerCase().includes(query));
    return [...prefix, ...rest];
  }

  updateHeaderPickerDisplay(kind) {
    const elements = this.headerPickerElements(kind);
    if (!elements.label || !elements.button) return;
    const current = this.headerPickerOptions(kind).find((option) => option.value === this.currentHeaderPickerValue(kind));
    elements.label.textContent = current?.label || (kind === "project" ? "All projects" : "Worktree");
    elements.button.title = current?.detail || (kind === "project" ? "Switch project" : "Switch worktree");
    this.applyHeaderPickerColor(kind);
    this.refreshPageFavicon();
  }

  // -- project and worktree colours ------------------------------------------------------------
  // A colour lives in the project state of the thing it names: the project's root key, or the
  // worktree's own key. The worktree's colour, when it has one, is what the deck shows.

  headerPickerColorStorage(kind) {
    if (!this.projectSlug || this.vscodeMode) return null;
    if (kind === "project") return { key: this.projectStateKeyFor("root"), field: "color" };
    if (!this.worktreeId || this.worktreeId === ALL_WORKTREES_ID) return null;
    if (this.worktreeId === "root") return { key: this.projectStateKeyFor("root"), field: "root_worktree_color" };
    return { key: this.projectStateKeyFor(this.worktreeId), field: "color" };
  }

  deckColorForKey(stateKey, field = "color") {
    const color = String(this.settings.project_state?.[stateKey]?.[field] || "").trim();
    return /^#[0-9a-f]{6}$/i.test(color) ? color : "";
  }

  headerPickerColor(kind) {
    const storage = this.headerPickerColorStorage(kind);
    return storage ? this.deckColorForKey(storage.key, storage.field) : "";
  }

  effectiveDeckColor() {
    return this.headerPickerColor("worktree") || this.headerPickerColor("project");
  }

  setHeaderPickerColor(kind, color) {
    const storage = this.headerPickerColorStorage(kind);
    if (!storage) return;
    this.applyLocalProjectStatePatch({ [storage.field]: color }, storage.key);
    this.queueProjectStatePatch(storage.key, { [storage.field]: color });
    for (const each of ["project", "worktree"]) {
      this.applyHeaderPickerColor(each);
      this.renderHeaderPickerColors(each);
    }
    this.refreshPageFavicon();
  }

  applyHeaderPickerColor(kind) {
    const elements = this.headerPickerElements(kind);
    if (!elements.label || !elements.button) return;
    const color = this.headerPickerColor(kind);
    let dot = elements.button.querySelector(".header-picker-dot");
    if (color && !dot) {
      dot = document.createElement("span");
      dot.className = "header-picker-dot";
      elements.button.insertBefore(dot, elements.label);
    }
    if (dot) {
      dot.style.background = color;
      dot.classList.toggle("hidden", !color);
    }
    elements.label.style.color = color;
  }

  renderHeaderPickerColors(kind) {
    const container = this.$(`${kind}-select-colors`);
    if (!container) return;
    const storage = this.headerPickerColorStorage(kind);
    container.classList.toggle("hidden", !storage);
    container.textContent = "";
    if (!storage) return;
    const current = this.deckColorForKey(storage.key, storage.field);
    const title = document.createElement("span");
    title.className = "header-picker-colors-label";
    title.textContent = kind === "project" ? "Project colour" : "Worktree colour";
    container.appendChild(title);
    for (const color of ["", ...DECK_COLOR_PALETTE]) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = `header-picker-color${color ? "" : " none"}${color === current ? " selected" : ""}`;
      swatch.title = color ? `Use ${color}` : "No colour";
      if (color) swatch.style.background = color;
      swatch.onmousedown = (event) => {
        event.preventDefault();
        this.setHeaderPickerColor(kind, color);
      };
      container.appendChild(swatch);
    }
  }

  renderHeaderPicker(kind) {
    const elements = this.headerPickerElements(kind);
    const matches = this.matchingHeaderPickerOptions(kind);
    const shown = matches.slice(0, HEADER_PICKER_RESULT_LIMIT);
    const activeIndex = Math.max(0, Math.min(this.headerPickerActiveIndices[kind], shown.length - 1));
    this.headerPickerActiveIndices[kind] = shown.length ? activeIndex : -1;
    elements.list.textContent = "";
    if (!shown.length) {
      const empty = document.createElement("div");
      empty.className = "header-picker-empty";
      empty.textContent = `No matching ${kind === "project" ? "project" : "worktree"}`;
      elements.list.appendChild(empty);
    }
    for (const [index, option] of shown.entries()) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `header-picker-option${index === activeIndex ? " active" : ""}${option.value === this.currentHeaderPickerValue(kind) ? " selected" : ""}${option.disabled ? " disabled" : ""}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(option.value === this.currentHeaderPickerValue(kind)));
      row.disabled = option.disabled;
      const check = document.createElement("span");
      check.className = `header-picker-option-check codicon ${option.value === this.currentHeaderPickerValue(kind) ? "codicon-check" : ""}`;
      const copy = document.createElement("span");
      copy.className = "header-picker-option-copy";
      const label = document.createElement("span");
      label.className = "header-picker-option-label";
      label.textContent = option.label;
      copy.appendChild(label);
      if (option.detail) {
        const detail = document.createElement("span");
        detail.className = "header-picker-option-detail";
        detail.textContent = option.detail;
        copy.appendChild(detail);
      }
      row.append(check, copy);
      row.onmouseenter = () => {
        this.headerPickerActiveIndices[kind] = index;
        elements.list.querySelectorAll(".header-picker-option.active").forEach((item) => item.classList.remove("active"));
        row.classList.add("active");
      };
      row.onmousedown = (event) => {
        event.preventDefault();
        if (!option.disabled) this.selectHeaderPickerOption(kind, option.value);
      };
      elements.list.appendChild(row);
    }
    elements.summary.classList.toggle("hidden", matches.length <= HEADER_PICKER_RESULT_LIMIT);
    elements.summary.textContent = matches.length > HEADER_PICKER_RESULT_LIMIT
      ? `Showing 50 of ${matches.length}; type to narrow` : "";
    elements.list.querySelector(".header-picker-option.active")?.scrollIntoView({ block: "nearest" });
  }

  openHeaderPicker(kind) {
    this.closeHeaderPickers();
    this.closeHeaderAddMenu();
    const elements = this.headerPickerElements(kind);
    if (!elements.button || elements.button.disabled) return;
    elements.input.value = "";
    const currentIndex = this.headerPickerOptions(kind).findIndex((option) => option.value === this.currentHeaderPickerValue(kind));
    this.headerPickerActiveIndices[kind] = currentIndex >= 0 && currentIndex < HEADER_PICKER_RESULT_LIMIT ? currentIndex : 0;
    this.renderHeaderPicker(kind);
    this.renderHeaderPickerColors(kind);
    elements.menu.classList.remove("hidden");
    elements.button.setAttribute("aria-expanded", "true");
    elements.input.focus();
  }

  closeHeaderPickers() {
    for (const kind of ["project", "worktree"]) {
      const elements = this.headerPickerElements(kind);
      elements.menu?.classList.add("hidden");
      elements.button?.setAttribute("aria-expanded", "false");
    }
  }

  toggleHeaderPicker(kind) {
    const elements = this.headerPickerElements(kind);
    if (elements.menu.classList.contains("hidden")) this.openHeaderPicker(kind);
    else this.closeHeaderPickers();
  }

  selectHeaderPickerOption(kind, value) {
    const option = this.headerPickerOptions(kind).find((candidate) => candidate.value === value);
    if (!option || option.disabled) return;
    this.closeHeaderPickers();
    if (kind === "project") location.href = value ? `/p/${encodeURIComponent(value)}` : "/";
    else void this.switchWorktree(value);
  }

  handleHeaderPickerKeydown(kind, event) {
    const elements = this.headerPickerElements(kind);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.closeHeaderPickers();
      elements.button.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    const shown = this.matchingHeaderPickerOptions(kind).slice(0, HEADER_PICKER_RESULT_LIMIT);
    if (!shown.length) return;
    if (event.key === "Enter") {
      const option = shown[this.headerPickerActiveIndices[kind]];
      if (option && !option.disabled) this.selectHeaderPickerOption(kind, option.value);
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : -1;
    let next = this.headerPickerActiveIndices[kind];
    for (let attempts = 0; attempts < shown.length; attempts += 1) {
      next = (next + step + shown.length) % shown.length;
      if (!shown[next].disabled) break;
    }
    this.headerPickerActiveIndices[kind] = next;
    this.renderHeaderPicker(kind);
  }

  initHeaderPickers() {
    for (const kind of ["project", "worktree"]) {
      const elements = this.headerPickerElements(kind);
      elements.button.onclick = (event) => {
        event.stopPropagation();
        this.toggleHeaderPicker(kind);
      };
      elements.input.oninput = () => {
        this.headerPickerActiveIndices[kind] = 0;
        this.renderHeaderPicker(kind);
      };
      elements.input.onkeydown = (event) => this.handleHeaderPickerKeydown(kind, event);
    }
  }

  updateHeaderAddMenu() {
    const button = this.$("header-add-worktree");
    if (!button) return;
    const rootWorktree = this.worktrees.find((worktree) => worktree.is_root);
    const gitAvailable = !!this.projectSlug && !this.vscodeMode && !!rootWorktree && rootWorktree.git_repository !== false;
    button.disabled = !gitAvailable;
    button.title = gitAvailable ? "Create a worktree" : "Select a Git project to create a worktree";
    const groupButton = this.$("header-add-group");
    if (groupButton) {
      groupButton.disabled = !this.projectSlug || this.vscodeMode;
      groupButton.title = groupButton.disabled ? "Select a project to create a terminal group" : "Create a terminal group";
    }
    const importButton = this.$("header-import-session");
    if (importButton) {
      importButton.disabled = !this.projectSlug || this.vscodeMode;
      importButton.title = importButton.disabled ? "Select a project to import a session" : "Import a TermDeck session archive";
    }
    const exportProjectButton = this.$("header-export-project");
    if (exportProjectButton) {
      exportProjectButton.disabled = !this.projectSlug || this.vscodeMode;
      exportProjectButton.title = exportProjectButton.disabled ? "Select a project to export sessions" :
        "Export all TermDeck sessions and layout for this project";
    }
    this.updateHeaderAddShortcutLabels();
  }

  updateHeaderAddShortcutLabels() {
    const actions = [["header-add-project", "new-project"], ["header-add-worktree", "new-worktree"],
      ["header-add-terminal", "new-terminal"]];
    for (const [id, actionId] of actions) {
      const shortcut = this.$(id)?.querySelector(".header-add-shortcut");
      if (shortcut) shortcut.textContent = this.touchMobileLayoutEnabled() ? "" : this.bindingToDisplay(this.bindingFor(actionId));
    }
  }

  closeHeaderAddMenu() {
    this.$("header-add-menu")?.classList.add("hidden");
  }

  positionHeaderAddMenu() {
    const menu = this.$("header-add-menu");
    const button = this.$("project-add-btn");
    const header = this.$("sidebar-header");
    if (!menu || !button || !header) return;
    const buttonBounds = button.getBoundingClientRect();
    const headerBounds = header.getBoundingClientRect();
    menu.style.left = `${buttonBounds.left - headerBounds.left}px`;
    menu.style.top = `${buttonBounds.bottom - headerBounds.top + 4}px`;
  }

  toggleHeaderAddMenu() {
    const menu = this.$("header-add-menu");
    if (!menu) return;
    menu.classList.toggle("hidden");
    if (!menu.classList.contains("hidden")) {
      this.updateHeaderAddMenu();
      this.positionHeaderAddMenu();
    }
  }

  runHeaderAddAction(action) {
    this.closeHeaderAddMenu();
    if (action === "project") void this.addProjectFromHeader();
    else if (action === "worktree") this.openWorktreeModal();
    else if (action === "terminal") this.openModal(null, null, "", { topLevel: true });
    else if (action === "group") this.createTerminalGroup();
    else if (action === "import-session") this.chooseSessionArchive();
    else if (action === "export-project") void this.exportProjectArchive();
  }

  openWorktreeModal() {
    this.closeHeaderAddMenu();
    if (!this.projectSlug || this.vscodeMode) return;
    const project = this.projects.find((candidate) => candidate.name === this.projectSlug);
    if (!project) return;
    const rootWorktree = this.worktrees.find((worktree) => worktree.is_root);
    if (rootWorktree && rootWorktree.git_repository === false) {
      void uiAlert(`Project "${project.name}" is not a Git repository. Select the repository folder containing .git first.`);
      return;
    }
    this.$("worktree-modal-project").textContent = `${project.name} · ${this.compactProjectPath(project.root)}`;
    this.$("worktree-name").value = "";
    this.$("worktree-branch").value = "";
    this.$("worktree-location").value = "";
    this.worktreeBranches = [];
    this.worktreeCurrentBranch = "";
    this.worktreeLocationParent = "";
    this.worktreeLocationEdited = false;
    this.closeWorktreeBranchList();
    this.clearWorktreeModalError();
    this.hideWorktreeProgress();
    this.updateWorktreeCreateState();
    this.$("worktree-modal-backdrop").classList.remove("hidden");
    void this.loadWorktreeDialogOptions(rootWorktree?.branch || "");
    requestAnimationFrame(() => this.$("worktree-name").focus());
  }

  // Fills the dialog from the repository itself: every local branch to base the worktree on, and
  // the folder TermDeck would use, shown so it can be edited rather than left implicit.
  async loadWorktreeDialogOptions(preferredBranch = "") {
    if (!this.projectSlug) return;
    try {
      const response = await fetch(`/api/worktrees/branches?project=${encodeURIComponent(this.projectSlug)}`);
      if (!response.ok) return;
      const payload = await response.json();
      this.worktreeBranches = Array.isArray(payload.branches) ? payload.branches : [];
      this.worktreeCurrentBranch = payload.current || "";
      const selected = [preferredBranch, payload.current].find((branch) => this.worktreeBranches.includes(branch));
      if (selected) this.$("worktree-base-ref").value = selected;
      this.worktreeLocationParent = this.settings.worktree_roots?.[this.projectSlug] || payload.default_location || "";
      this.syncWorktreeLocation();
      this.updateWorktreeCreateState();
    } catch (error) {
      return;
    }
  }

  // Mirrors the server's folder rule so the field shows the path that will actually be created.
  worktreeFolderSlug(value) {
    return String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-._]+|[-._]+$/g, "").slice(0, 48);
  }

  // The folder field is the exact checkout path, so it tracks the name until the person edits it.
  syncWorktreeLocation() {
    if (this.worktreeLocationEdited || !this.worktreeLocationParent) return;
    const title = this.$("worktree-name").value.trim() || this.$("worktree-branch").value.trim() ||
      this.$("worktree-base-ref").value.trim();
    this.$("worktree-location").value = `${this.worktreeLocationParent}/${this.worktreeFolderSlug(title) || "worktree"}`;
    this.updateWorktreeCreateState();
  }

  // Only what has been typed narrows the list. Opening it filters by nothing, or the branch already
  // in the field would hide every other branch exactly when someone wants to browse them.
  matchingWorktreeBranches() {
    const typed = this.worktreeBranchFilterActive ? this.$("worktree-base-ref").value.trim().toLowerCase() : "";
    if (!typed) return this.worktreeBranches;
    const prefix = this.worktreeBranches.filter((branch) => branch.toLowerCase().startsWith(typed));
    const rest = this.worktreeBranches.filter((branch) => !branch.toLowerCase().startsWith(typed) &&
      branch.toLowerCase().includes(typed));
    return [...prefix, ...rest];
  }

  renderWorktreeBranchList() {
    const list = this.$("worktree-base-ref-list");
    const matches = this.matchingWorktreeBranches();
    list.textContent = "";
    if (!matches.length) {
      const empty = document.createElement("div");
      empty.className = "worktree-branch-empty";
      empty.textContent = "no matching branch";
      list.appendChild(empty);
      this.worktreeBranchActiveIndex = -1;
      return;
    }
    if (this.worktreeBranchActiveIndex >= matches.length) this.worktreeBranchActiveIndex = matches.length - 1;
    for (const [index, branch] of matches.entries()) {
      const option = document.createElement("div");
      option.className = `worktree-branch-option${index === this.worktreeBranchActiveIndex ? " active" : ""}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === this.worktreeBranchActiveIndex));
      option.textContent = branch;
      if (branch === this.worktreeCurrentBranch) {
        const marker = document.createElement("span");
        marker.className = "worktree-branch-current";
        marker.textContent = "current";
        option.appendChild(marker);
      }
      // mousedown, not click: the input's blur would close the list before a click landed.
      option.onmousedown = (event) => {
        event.preventDefault();
        this.selectWorktreeBranch(branch);
      };
      list.appendChild(option);
    }
    const active = list.querySelector(".worktree-branch-option.active");
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  openWorktreeBranchList({ filtered = false } = {}) {
    this.worktreeBranchFilterActive = filtered;
    this.renderWorktreeBranchList();
    this.$("worktree-base-ref-list").classList.remove("hidden");
    this.$("worktree-base-ref").setAttribute("aria-expanded", "true");
  }

  closeWorktreeBranchList() {
    this.worktreeBranchActiveIndex = -1;
    this.$("worktree-base-ref-list").classList.add("hidden");
    this.$("worktree-base-ref").setAttribute("aria-expanded", "false");
  }

  worktreeBranchListOpen() {
    return !this.$("worktree-base-ref-list").classList.contains("hidden");
  }

  selectWorktreeBranch(branch) {
    this.$("worktree-base-ref").value = branch;
    this.closeWorktreeBranchList();
    this.syncWorktreeLocation();
    this.updateWorktreeCreateState();
  }

  // Runs before the dialog-wide Escape/Enter handler on document, so a key the list uses never
  // reaches it: Escape would close the whole dialog and Enter would submit it.
  handleWorktreeBranchKeydown(event) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (!this.worktreeBranchListOpen()) {
        this.worktreeBranchActiveIndex = 0;
        this.openWorktreeBranchList();
        return;
      }
      const total = this.matchingWorktreeBranches().length;
      if (!total) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.worktreeBranchActiveIndex = (this.worktreeBranchActiveIndex + step + total) % total;
      this.renderWorktreeBranchList();
      return;
    }
    if (!this.worktreeBranchListOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.closeWorktreeBranchList();
      return;
    }
    if (event.key === "Enter" && this.worktreeBranchActiveIndex >= 0) {
      const branch = this.matchingWorktreeBranches()[this.worktreeBranchActiveIndex];
      if (!branch) return;
      event.preventDefault();
      event.stopPropagation();
      this.selectWorktreeBranch(branch);
      return;
    }
    if (event.key === "Tab") this.closeWorktreeBranchList();
  }

  async browseWorktreeLocation() {
    const button = this.$("worktree-location-browse");
    button.disabled = true;
    try {
      const response = await fetch("/api/worktrees/pick-folder", { method: "POST" });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 501) {
        // Only macOS has a native chooser; elsewhere the path field is the whole interface.
        button.classList.add("hidden");
        return;
      }
      if (!response.ok) {
        void uiAlert(payload.detail || "failed to choose a folder");
        return;
      }
      if (!payload.cancelled && payload.location) {
        this.worktreeLocationParent = payload.location;
        this.worktreeLocationEdited = false;
        this.syncWorktreeLocation();
      }
    } finally {
      button.disabled = false;
    }
  }

  closeWorktreeModal() {
    this.$("worktree-modal-backdrop").classList.add("hidden");
  }

  // Blue once the dialog has what it needs: a branch to start from and somewhere to put the worktree.
  // The button stays clickable either way, so a bad value still reports itself in the dialog.
  updateWorktreeCreateState() {
    const ready = !!this.$("worktree-base-ref").value.trim() && !!this.$("worktree-location").value.trim();
    this.$("worktree-modal-create").classList.toggle("modal-primary", ready);
  }

  clearWorktreeModalError() {
    this.hideWorktreeProgress();
    this.$("worktree-modal-error").classList.add("hidden");
    this.$("worktree-modal-open-existing").classList.add("hidden");
    this.worktreeConflictSegment = "";
  }

  // Failures stay inside the dialog so the fields keep their values and can be corrected. A folder
  // that is already a worktree of this repository is offered directly rather than just reported.
  showWorktreeModalError(detail) {
    const structured = detail && typeof detail === "object" ? detail : null;
    const message = structured ? structured.message : detail;
    if (structured?.commands?.length) this.showWorktreeProgress(structured.commands, "failed");
    else this.hideWorktreeProgress();
    this.$("worktree-modal-error-text").textContent = message || "worktree creation failed";
    this.$("worktree-modal-error").classList.remove("hidden");
    // The URL takes the same segment the create flow uses, not the internal id.
    this.worktreeConflictSegment = structured?.worktree_id
      ? structured.worktree_name || structured.worktree_branch || structured.worktree_id : "";
    const open = this.$("worktree-modal-open-existing");
    open.classList.toggle("hidden", !this.worktreeConflictSegment);
    if (this.worktreeConflictSegment) {
      this.$("worktree-modal-error-text").textContent = `${message} — already a worktree on ${this.worktreeConflictSegment}.`;
    }
  }

  openConflictingWorktree() {
    if (!this.worktreeConflictSegment) return;
    const target = `/p/${encodeURIComponent(this.projectSlug)}/${encodeURIComponent(this.worktreeConflictSegment)}`;
    this.closeWorktreeModal();
    location.href = target;
  }

  async createProjectWorktree() {
    const name = this.$("worktree-name").value.trim();
    const baseRef = this.$("worktree-base-ref").value.trim();
    const branch = this.$("worktree-branch").value.trim();
    // Not named `location`: this function reads location.href below, and a local would shadow it.
    const folder = this.$("worktree-location").value.trim();
    if (this.worktreeCreateInFlight) return;
    this.worktreeCreateInFlight = true;
    this.clearWorktreeModalError();
    // `git worktree add` copies a whole checkout, which is slow enough to look frozen. The commands
    // shown while it runs are the ones the request will run; the reply replaces them with what ran.
    this.showWorktreeProgress([this.plannedWorktreeCommand(baseRef, branch, folder)]);
    try {
      const response = await fetch("/api/worktrees", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: this.projectSlug, name, branch, base_ref: baseRef, location: folder }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        this.showWorktreeModalError(payload.detail);
        return;
      }
      this.rememberWorktreeRoot(payload.path || folder);
      this.closeWorktreeModal();
      await this.loadWorktrees();
      const worktreeSegment = payload.name || payload.branch || payload.id;
      const url = new URL(`/p/${encodeURIComponent(this.projectSlug)}/${encodeURIComponent(worktreeSegment)}`, location.href);
      this.showWorktreeResult("Worktree created", `${payload.name || payload.branch} · ${payload.branch || "new branch"}`,
        url, payload.path || "");
    } catch (error) {
      this.showWorktreeModalError(error.message || "worktree creation failed");
    } finally {
      this.worktreeCreateInFlight = false;
      this.$("worktree-modal-create").disabled = false;
    }
  }

  // What the server is about to run, so the panel says something specific from the first frame.
  plannedWorktreeCommand(baseRef, branch, folder) {
    const quote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
    const parts = ["git", "worktree", "add"];
    if (branch) parts.push("-b", quote(branch));
    parts.push(quote(folder), quote(baseRef));
    return parts.join(" ");
  }

  showWorktreeProgress(commands, state = "running") {
    const panel = this.$("worktree-modal-progress");
    const list = this.$("worktree-modal-progress-commands");
    this.$("worktree-modal-progress-label").textContent =
      state === "failed" ? "Could not create the worktree" : "Creating worktree…";
    panel.classList.toggle("failed", state === "failed");
    list.textContent = "";
    for (const command of commands) {
      const row = document.createElement("div");
      row.className = `worktree-command${state === "running" ? "" : ` ${state}`}`;
      row.textContent = command;
      list.appendChild(row);
    }
    panel.classList.remove("hidden");
    this.$("worktree-modal-create").disabled = state === "running";
  }

  hideWorktreeProgress() {
    this.$("worktree-modal-progress").classList.add("hidden");
    this.$("worktree-modal-progress-commands").textContent = "";
  }

  // The folder a project's worktrees live in is remembered, so renaming the root once is enough.
  rememberWorktreeRoot(createdPath) {
    const parent = String(createdPath || "").replace(/\/+$/, "").split("/").slice(0, -1).join("/");
    if (!parent || !this.projectSlug) return;
    const roots = { ...(this.settings.worktree_roots || {}) };
    if (roots[this.projectSlug] === parent) return;
    roots[this.projectSlug] = parent;
    this.settings.worktree_roots = roots;
    this.saveSettings();
  }

  // Shared by "Worktree created" and "Project added": both offer the same address, so both need the
  // in-page link and the new-tab link pointed at it. Setting one and not the other left the button
  // aimed wherever the dialog last was.
  showWorktreeResult(title, name, url, path) {
    this.$("worktree-result-title").textContent = title;
    this.$("worktree-result-name").textContent = name;
    const link = this.$("worktree-result-link");
    link.href = url.href;
    link.textContent = url.href;
    link.title = url.href;
    const openTab = this.$("worktree-result-open-tab");
    openTab.href = url.href;
    openTab.title = `Open ${url.href} in a new tab`;
    this.$("worktree-result-hint").textContent = "Click the address to open it here, or use the button below for a new tab.";
    this.$("worktree-result-path").textContent = path;
    this.$("worktree-result-backdrop").classList.remove("hidden");
    requestAnimationFrame(() => link.focus());
  }

  closeWorktreeResult() {
    this.$("worktree-result-backdrop").classList.add("hidden");
  }

  async deleteSelectedWorktree() {
    const selected = this.worktrees.find((worktree) => worktree.id === this.worktreeId);
    if (!selected || selected.is_root) return;
    if (!await uiConfirm(`Remove worktree "${selected.name}"? Terminals in it must be closed first.`)) return;
    const moveToTrash = await uiConfirm("Move the worktree folder to the macOS Trash? Cancel keeps the files but detaches the worktree.");
    const response = await fetch(`/api/worktrees/${encodeURIComponent(selected.id)}`, {
      method: "DELETE", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: this.projectSlug, move_to_trash: moveToTrash }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      void uiAlert(payload.detail || "worktree deletion failed");
      return;
    }
    this.worktreeId = "root";
    localStorage.setItem(`termdeck.${this.projectSlug}.worktree_id`, "root");
    await this.loadWorktrees();
    await this.switchWorktree("root");
  }

  projectRoot() {
    const p = this.projects.find((x) => x.name === this.projectSlug);
    return p ? p.root : null;
  }

  // The directory the file views belong in: the terminal being looked at when it sits inside the
  // project being looked at, and the project's own root otherwise. A terminal can run in a directory
  // belonging to another project -- moved here, or started there -- and following it showed that
  // project's files under this project's name.
  activeFileRoot() {
    const root = this.worktreeRoot() || "~";
    const cwd = this.session(this.activeId)?.cwd || "";
    if (!cwd) return root;
    const inside = this.normalizedFileSystemPath(cwd);
    const within = this.normalizedFileSystemPath(root);
    return within && (inside === within || inside.startsWith(`${within}/`)) ? cwd : root;
  }

  worktreeRoot() {
    const selectedId = this.worktreeId === ALL_WORKTREES_ID ? this.interactionWorktreeId : (this.worktreeId || "root");
    const selected = this.worktrees.find((worktree) => worktree.id === selectedId && worktree.available);
    return selected?.path || this.projectRoot();
  }

  fileDeckProjectForRoot(root) {
    const normalized = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return this.projects
      .filter((project) => {
        const projectRoot = String(project.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
        return normalized === projectRoot || normalized.startsWith(projectRoot + "/");
      })
      .sort((left, right) => String(right.root || "").length - String(left.root || "").length)[0] || null;
  }

  openFileDeckInNewTab(root, relativePath = "") {
    this.openFileDeckViewInNewTab(root, "tree", relativePath);
  }

  async openFileExternally(root, path) {
    const response = await fetch("/api/files/open-external", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ root, path }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      this.$("status-name").textContent = payload.detail || "unable to open file externally";
      return false;
    }
    this.$("status-name").textContent = `opened ${path.split("/").pop() || path} externally`;
    return true;
  }

  containingDirectoryPath(path) {
    const normalized = String(path || "").replace(/\\/g, "/");
    const separator = normalized.lastIndexOf("/");
    return separator < 0 ? "" : normalized.slice(0, separator);
  }

  async openFolderExternally(root, path, label = "folder") {
    const response = await fetch("/api/files/open-external", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ root, path }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      this.$("status-name").textContent = payload.detail || `unable to open ${label} externally`;
      return false;
    }
    this.$("status-name").textContent = `opened ${label} externally`;
    return true;
  }

  addOpenFileExternallyContextItem(menu, root, path) {
    this.addContextItem(menu, "Open externally", () => { void this.openFileExternally(root, path); }, "link-external");
    this.addContextItem(menu, "Open containing folder externally",
      () => { void this.openFolderExternally(root, this.containingDirectoryPath(path), "containing folder"); }, "folder-opened");
  }

  addOpenFolderExternallyContextItem(menu, root, path) {
    this.addContextItem(menu, "Open folder externally", () => { void this.openFolderExternally(root, path); }, "folder-opened");
  }

  projectRelativeFilePath(project, root, relativePath) {
    const projectRoot = String(project.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const currentRoot = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const nestedRoot = currentRoot === projectRoot ? "" :
      currentRoot.startsWith(`${projectRoot}/`) ? currentRoot.slice(projectRoot.length + 1) : "";
    return [nestedRoot, String(relativePath || "").replace(/^\/+/, "")].filter(Boolean).join("/");
  }

  openFileDeckViewInNewTab(root, view, relativePath = "", searchQuery = "") {
    const project = this.fileDeckProjectForRoot(root) || this.projects.find((candidate) => candidate.name === this.projectSlug);
    if (!project) return;
    const params = new URLSearchParams();
    params.set("view", view === "tree" ? "project" : view);
    const selectedWorktreeId = this.worktreeId && this.worktreeId !== ALL_WORKTREES_ID && root === this.worktreeRoot()
      ? this.worktreeId : "root";
    // Git included: it is the same files route with ?view=git, which params already carries.
    const basePath = project.name === this.projectSlug
      ? this.encodedFileModeWorktreePath(project.name, selectedWorktreeId)
      : `/f/${encodeURIComponent(project.name)}/${encodeURIComponent(selectedWorktreeId)}`;
    let navigationPath = "";
    if (relativePath) {
      const fileRoot = this.worktreeId && this.worktreeId !== "root" && this.worktreeId !== ALL_WORKTREES_ID && root === this.worktreeRoot() ? root : project.root;
      const filePath = fileRoot === root ? relativePath : this.projectRelativeFilePath(project, root, relativePath);
      if (fileRoot === root) navigationPath = this.encodedRelativeFilePath(filePath);
      else params.set("f", `${fileRoot}|${filePath}`);
    }
    if (searchQuery) params.set("q", searchQuery);
    const query = params.toString() ? `?${params}` : "";
    window.open(`${basePath}${navigationPath ? `/${navigationPath}` : ""}${query}`, "_blank", "noopener,noreferrer");
  }

  openFileDeckView(view) {
    const project = this.fileDeckProjectForRoot(this.worktreeRoot() || this.sessions.find((session) => session.session_id === this.activeId)?.cwd) ||
      this.projects.find((candidate) => candidate.name === this.projectSlug);
    if (!project) return;
    this.setSideView(view === "tree" ? "project" : view, false);
  }

  openTerminalInNewTab(session) {
    const project = this.projects.find((candidate) => candidate.name === session.project) ||
      this.fileDeckProjectForRoot(session.cwd);
    if (!project) return;
    const worktreeSegment = project.name === this.projectSlug
      ? this.worktreeUrlSegment(session.worktree_id || "root")
      : String(session.worktree_branch || session.worktree_id || "root");
    const sessionName = this.titlePresentation(session).text.trim();
    const fragment = sessionName ? `#${encodeURIComponent(sessionName)}` : "";
    window.open(`/p/${encodeURIComponent(project.name)}/${encodeURIComponent(worktreeSegment)}/${encodeURIComponent(session.session_id)}${fragment}`,
      "_blank", "noopener,noreferrer");
  }

  handleFileDeckAuxClick(event, root, relativePath = "") {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    this.openFileDeckInNewTab(root, relativePath);
  }

  handleNavigationAuxClick(event, view) {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    this.openNavigationViewInNewTab(view);
  }

  handleNavigationContextMenu(event, view) {
    event.preventDefault();
    event.stopPropagation();
    this.openNavigationViewInNewTab(view);
  }

  openNavigationViewInNewTab(view) {
    if (view === "terminals") {
      const session = this.session(this.activeId);
      if (session) this.openTerminalInNewTab(session);
      return;
    }
    const entry = this.activeFileKey !== null ? this.openFiles.get(this.activeFileKey) : null;
    const root = entry?.root || this.treeRoot || this.projectRoot();
    if (!root) return;
    if (view === "project" && entry) this.openFileDeckViewInNewTab(root, "tree", entry.path);
    else this.openFileDeckViewInNewTab(root, view === "project" ? "tree" : view,
      "", view === "search" ? this.$("search-query").value.trim() : "");
  }

  compactProjectPath(root) {
    return String(root || "").replace(/^\/Users\/[^/]+/, "~");
  }

  projectForCwd(cwd) {
    const normalized = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return this.projects
      .filter((project) => {
        const root = String(project.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
        return normalized === root || normalized.startsWith(root + "/");
      })
      .sort((a, b) => String(b.root || "").length - String(a.root || "").length)[0] || null;
  }

  async chooseProjectFolder() {
    if (this.vscodeMode) return;
    const button = this.$("project-add-btn");
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try {
      const res = await fetch("/api/projects/pick-folder", { method: "POST" });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        void uiAlert(payload.detail || "failed to choose project folder");
        return;
      }
      if (payload.cancelled) return;
      const project = payload.project;
      if (!project?.name) {
        void uiAlert("native folder selection returned no project");
        return;
      }
      await this.loadProjects();
      const url = new URL(`/p/${encodeURIComponent(project.name)}`, location.href);
      this.showWorktreeResult("Project added", project.name, url, project.root || "");
    } catch (error) {
      void uiAlert(error.message || "failed to choose project folder");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async init() {
    this.initFontSampleEditor();
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      const fontSampleEditorOpen = !this.$("font-samples-backdrop").classList.contains("hidden");
      if (!fontSampleEditorOpen) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.closeFontSampleEditor();
    }, true);
    window.addEventListener("message", this.handleHostMessageBound, false);
    window.addEventListener("pagehide", () => {
      this.disconnectRecentFilesWatch();
      this.flushPendingSettingsSave();
      this.flushPendingFileSavesOnPageExit();
      this.flushPendingSearchHistoryRecord();
      this.flushNotebookOnPageExit();
      this.saveActiveFileViewState();
    });
    window.addEventListener("beforeunload", () => {
      this.flushPendingSettingsSave();
      this.flushPendingFileSavesOnPageExit();
      this.saveActiveFileViewState();
      this.flushPendingSearchHistoryRecord();
      // The note is saved on a timer while it is typed into; a page closed inside that window took
      // the last thing written with it.
      this.flushNotebookOnPageExit();
    });
    document.body.classList.toggle("termdeck-page-hidden", document.hidden);
    // Sibling tabs read this stamp to learn which session is being watched here, so they do not
    // post a banner for the one session already in front of the user.
    this.markWatchedSession();
    window.addEventListener("focus", () => {
      this.markWatchedSession();
      this.markActiveSessionRead();
    });
    document.addEventListener("visibilitychange", () => {
      document.body.classList.toggle("termdeck-page-hidden", document.hidden);
      this.markWatchedSession();
      this.markActiveSessionRead();
      if (document.visibilityState === "hidden") {
        this.disconnectRecentFilesWatch();
        this.flushPendingSettingsSave();
        this.flushPendingFileSavesOnPageExit();
        this.flushPendingSearchHistoryRecord();
        this.flushNotebookOnPageExit();
        } else {
        this.updateRecentFilesWatch();
        void this.refreshCurrentProjectState();
        if (!this.sectionCollapsed("recent_files_collapsed")) void this.refreshRecentFiles(true);
      }
    });
    this.initializeMobileSidebar();
    await Promise.all([this.loadAgentSpecs(), this.loadSettings(), this.loadAccessMode()]);
    if (this.settings.notify_attention !== false || this.settings.notify_agent_idle !== false) {
      // Chrome ignores a permission request that arrives without a user gesture, so a
      // page-load request leaves the permission stuck at "default" forever. Ask again on
      // the first real gesture, where the prompt is actually allowed to appear.
      const requestOnFirstGesture = () => {
        this.maybeRequestNotificationPermission();
        window.removeEventListener("pointerdown", requestOnFirstGesture, true);
        window.removeEventListener("keydown", requestOnFirstGesture, true);
      };
      window.addEventListener("pointerdown", requestOnFirstGesture, true);
      window.addEventListener("keydown", requestOnFirstGesture, true);
    }
    this.loadSearchHistory();
    await this.loadProjects();
    this.initializeEventlyDemoPresentation();
    this.applyVscodeModeLayout();
    if (!this.vscodeMode) {
      this.restoreOpenFiles();
      this.initMonaco();
      this.loadIconMap();
    }
    this.$("settings-gear").onclick = (e) => {
      const pop = this.$("settings-popover");
      if (pop.classList.contains("hidden")) this.openSettingsPopover(e.currentTarget);
      else pop.classList.add("hidden");
    };
    this.$("terminal-debug-toggle").onclick = () => this.toggleTerminalDebugPreview();
    // Null-safe: #file-view-close is not in index.html yet. This runs during setup, so the throw
    // aborted the rest of this initialisation rather than just failing one button.
    const fileViewClose = this.$("file-view-close");
    if (fileViewClose) fileViewClose.onclick = () => this.navigateBackFromActiveFile();
    this.$("file-history-toggle").onclick = () => this.toggleFileHistory();
    this.$("root-file-history-toggle").onclick = () => this.openRootFileHistory();
    this.$("file-history-toggle").oncontextmenu = (event) => this.openActiveFileHistoryMenu(event);
    this.$("git-review-close").onclick = () => this.closeGitReview();
    this.$("git-review-open-file").onclick = () => this.openFocusedGitWorkingFile();
    this.$("git-review-previous").onclick = () => this.navigateGitReviewDiff(-1);
    this.$("git-review-next").onclick = () => this.navigateGitReviewDiff(1);
    this.$("git-review-layout").onclick = () => this.toggleGitReviewLayout();
    for (const button of this.$("git-review-conflict-sources").querySelectorAll("button[data-source]")) {
      button.onclick = () => this.selectGitConflictSource(button.dataset.source);
    }
    this.$("git-review-conflict-stage").onclick = () => this.stageGitConflictResultAndOpenNext();
    this.$("file-history-close").onclick = () => this.hideFileHistorySidebar();
    for (const button of this.$("file-history-filters").querySelectorAll("button[data-mode]")) {
      button.onclick = () => this.setFileHistoryMode(button.dataset.mode);
    }
    this.$("file-history-diff-previous").onclick = () => this.navigateFileHistoryDiff(-1);
    this.$("file-history-diff-next").onclick = () => this.navigateFileHistoryDiff(1);
    this.initNotebook();
    this.initHistoryFilters();
    this.initSelectionActions();
    this.initIdeFeatures();
    this.initHeaderPickers();
    for (const view of ["terminals", "project", "search", "git"]) {
      this.$("view-" + view).onclick = () => this.handleFileModeNavigationClick(view);
      this.$("view-" + view).onauxclick = (event) => this.handleNavigationAuxClick(event, view);
      if (view !== "terminals") {
        this.$("view-" + view).oncontextmenu = (event) => this.handleNavigationContextMenu(event, view);
      }
    }
    const replaceToggle = this.$("replace-toggle");
    replaceToggle.onclick = () => {
      const bar = this.$("replace-bar");
      bar.classList.toggle("hidden");
      replaceToggle.classList.toggle("on", !bar.classList.contains("hidden"));
    };
    this.$("view-terminals").classList.add("on");
    this.$("vscode-refresh-btn").onclick = () => this.requestVscodeRefresh(false);
    this.$("project-add-btn").onclick = (event) => {
      event.stopPropagation();
      this.toggleHeaderAddMenu();
    };
    this.$("project-terminal-search-btn").onclick = (event) => {
      event.stopPropagation();
      if (this.sideView !== "terminals") this.setSideView("terminals", false);
      if (this.terminalSearchEditorOpen) this.closeTerminalSearchEditor();
      else this.openTerminalSearchEditor();
    };
    this.$("header-add-project").onclick = () => this.runHeaderAddAction("project");
    this.$("header-add-worktree").onclick = () => this.runHeaderAddAction("worktree");
    this.$("header-add-terminal").onclick = () => this.runHeaderAddAction("terminal");
    this.$("header-add-group").onclick = () => this.runHeaderAddAction("group");
    this.$("header-import-session").onclick = () => this.runHeaderAddAction("import-session");
    this.$("header-export-project").onclick = () => this.runHeaderAddAction("export-project");
    this.$("session-import-input").onchange = (event) => {
      const file = event.target.files?.[0];
      if (file) void this.importSessionArchive(file);
    };
    this.updateHeaderAddMenu();
    const queryInput = this.$("search-query");
    queryInput.autocomplete = "off";
    queryInput.autocapitalize = "off";
    queryInput.autocorrect = "off";
    queryInput.addEventListener("keydown", (e) => {
      if (this.handleFileSearchNavigation(e, "content")) return;
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(this.searchDebounce);
        if (!this.activateFileSearchSelection("content")) this.runSearch();
      }
      if (e.key === "Escape") {
        e.preventDefault();
        queryInput.value = "";
        this.setExplorerMode("tree");
      }
    });
    queryInput.addEventListener("input", () => this.debouncedSearch());
    this.syncFileGlobInputs();
    const searchFileGlobInput = this.$("search-file-glob");
    searchFileGlobInput.oninput = this.handleSearchFileGlobInput.bind(this);
    searchFileGlobInput.onkeydown = this.handleSearchFileGlobKeydown.bind(this);
    this.$("file-type-filter-button").onclick = (event) => this.toggleFileTypeFilterMenu(event.currentTarget);
    this.$("search-file-type-filter-button").onclick = (event) => this.toggleFileTypeFilterMenu(event.currentTarget);
    const wordBtn = this.$("search-word-toggle"), caseBtn = this.$("search-case-toggle"), regexBtn = this.$("search-regex-toggle");
    wordBtn.onclick = () => { this.searchWord = !this.searchWord; wordBtn.classList.toggle("on", this.searchWord); };
    caseBtn.onclick = () => { this.searchCase = !this.searchCase; caseBtn.classList.toggle("on", this.searchCase); };
    regexBtn.onclick = () => { this.searchRegex = !this.searchRegex; regexBtn.classList.toggle("on", this.searchRegex); };
    const nameInput = this.$("search-name");
    nameInput.autocomplete = "off";
    nameInput.autocapitalize = "off";
    nameInput.autocorrect = "off";
    const nameCaseBtn = this.$("name-case-toggle");
    nameCaseBtn.onclick = () => {
      this.nameSearchCase = !this.nameSearchCase;
      nameCaseBtn.classList.toggle("on", this.nameSearchCase);
      if (nameInput.value.trim()) void this.runNameSearch();
    };
    nameInput.addEventListener("keydown", (e) => {
      if (this.handleFileSearchNavigation(e, "name")) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (!this.activateFileSearchSelection("name")) this.runNameSearch();
      }
      if (e.key === "Escape") {
        // Only the search: let through, the deck's own Esc would also close the file just opened.
        e.preventDefault();
        e.stopPropagation();
        this.clearFileNameSearch();
      }
    });
    nameInput.addEventListener("input", () => this.debouncedNameSearch());
    this.$("search-name-clear").onclick = () => this.clearFileNameSearch();
    this.$("search-history-btn").onclick = (event) => this.toggleSearchHistory(event.currentTarget);
    this.$("name-search-history-btn").onclick = (event) => this.toggleSearchHistory(event.currentTarget);
    this.$("replace-all-btn").onclick = () => this.replaceAll();
    const mtimeBtn = this.$("mtime-toggle");
    mtimeBtn.classList.toggle("on", !this.settings.show_mtime);
    mtimeBtn.title = this.settings.show_mtime ? "Hide last-modified times" : "Show last-modified times";
    mtimeBtn.setAttribute("aria-label", mtimeBtn.title);
    mtimeBtn.onclick = () => {
      this.settings.show_mtime = !this.settings.show_mtime;
      mtimeBtn.classList.toggle("on", !this.settings.show_mtime);
      mtimeBtn.title = this.settings.show_mtime ? "Hide last-modified times" : "Show last-modified times";
      mtimeBtn.setAttribute("aria-label", mtimeBtn.title);
      this.saveSettings();
      this.rerenderTree();
    };
    const treeSortBtn = this.$("tree-sort-toggle");
    treeSortBtn.onclick = () => {
      this.settings.file_tree_sort = this.settings.file_tree_sort === "mtime" ? "name" : "mtime";
      this.updateTreeSortButton();
      this.saveSettings();
      if (this.sideView === "project" && this.$("search-name").value.trim()) void this.runNameSearch();
      else if (this.sideView === "search" && this.$("search-query").value.trim()) void this.runSearch(null, true);
      else this.rerenderTree();
    };
    this.updateTreeSortButton();
    const hideBtn = this.$("hide-excluded-toggle");
    hideBtn.classList.toggle("on", !this.settings.hide_excluded);
    hideBtn.title = this.settings.hide_excluded ? "Show excluded folders" : "Hide excluded folders";
    hideBtn.setAttribute("aria-label", hideBtn.title);
    hideBtn.onclick = () => {
      this.settings.hide_excluded = !this.settings.hide_excluded;
      hideBtn.classList.toggle("on", !this.settings.hide_excluded);
      hideBtn.title = this.settings.hide_excluded ? "Show excluded folders" : "Hide excluded folders";
      hideBtn.setAttribute("aria-label", hideBtn.title);
      this.saveSettings();
      this.rerenderTree();
    };
    this.updateHideDotButton();
    this.$("git-refresh").onclick = () => void this.loadGitSidePanel();
    this.$("files-tree").addEventListener("contextmenu", (e) => {
      const row = e.target.closest(".tree-row");
      if (row && row.dataset.rel) this.openTreeContextMenu(e, row);
    });
    this.initResizer("sidebar-resizer", "sidebar_width", false, 236, 520);
    this.initSideSplit();
    if (!this.vscodeMode) {
      this.updateRecentFilesWatch();
      this.terminalAgeRefreshTimer = window.setInterval(() => {
        this.updateSessionAgeStyles();
        this.updateActiveTerminalAge();
      }, TERMINAL_AGE_REFRESH_MS);
    }
    this.$("session-list").addEventListener("scroll", () => this.hideTerminalSearchHoverPopup(), { passive: true });
    setInterval(() => this.pollStats(), STATS_POLL_MS);
    this.pollStats();
    document.addEventListener("mousedown", (e) => {
      // A dialog belongs to whatever opened it, so answering one is not a click outside that thing:
      // confirming "Move note to Trash" used to close Quick Notes along with the note's tab.
      if (e.target.closest?.("#font-samples-backdrop, .td-modal-backdrop")) return;
      for (const id of ["settings-popover", "context-menu"]) {
        const pop = this.$(id);
        if (pop.classList.contains("hidden") || pop.contains(e.target)) continue;
        // The stats readout toggles its own menu on click. Auto-hiding here would let the click
        // that follows reopen it, so a second click could never close it.
        if (id === "context-menu" && this.statsMaintenanceMenuOpen() && e.target.closest?.("#bottombar-stats")) continue;
        if (id === "settings-popover" && e.target.closest?.("#settings-gear")) continue;
        pop.classList.add("hidden");
        if (id === "context-menu") this.contextMenuTarget = null;
      }
      const headerAddMenu = this.$("header-add-menu");
      if (headerAddMenu && !headerAddMenu.classList.contains("hidden") && !headerAddMenu.contains(e.target) &&
          !this.$("project-add-btn")?.contains(e.target)) this.closeHeaderAddMenu();
      if (!e.target.closest?.(".header-picker-field")) this.closeHeaderPickers();
      const promptHistory = this.$("history-prompt-history");
      const promptHistoryButton = this.$("history-prompt-history-btn");
      if (promptHistory && !promptHistory.classList.contains("hidden") &&
          !promptHistory.contains(e.target) && !promptHistoryButton?.contains(e.target)) this.closePromptHistory();
      const sendMenu = this.$("history-send-menu");
      if (sendMenu && !sendMenu.classList.contains("hidden") && !e.target.closest?.("#history-send-split")) {
        this.closeHistorySendMenu();
      }
      const slashMenu = this.$("history-slash-menu");
      if (slashMenu && !slashMenu.classList.contains("hidden") && !e.target.closest?.("#history-prompt-wrap")) {
        this.closeHistorySlashMenu();
      }
      const selectionActions = this.$("selection-actions");
      if (selectionActions && !selectionActions.classList.contains("hidden") && !selectionActions.contains(e.target)) {
        this.hideSelectionActions();
      }
      const searchHistoryMenu = this.$("search-history-menu");
      if (searchHistoryMenu && !searchHistoryMenu.classList.contains("hidden") &&
          !searchHistoryMenu.contains(e.target) && !e.target.closest("#search-history-btn, #name-search-history-btn")) {
        this.closeSearchHistory();
      }
      const fileTypeMenu = this.$("file-type-filter-menu");
      if (fileTypeMenu && !fileTypeMenu.classList.contains("hidden") && !fileTypeMenu.contains(e.target) &&
          !e.target.closest("#file-type-filter-button, #search-file-type-filter-button, #recent-file-type-filter-button")) {
        this.closeFileTypeFilterMenu();
      }
      // The drawer sits over the terminal it describes, so a click anywhere else is someone going back
      // to work. Closing saves what is in it, the same as the close button does -- the text is
      // autosaved as it is typed, and this is not the place to make an exception to that.
      const descriptionDrawer = this.$("session-description-drawer");
      if (descriptionDrawer && !descriptionDrawer.classList.contains("hidden") &&
          !descriptionDrawer.contains(e.target) && !this.$("session-description-toggle")?.contains(e.target)) {
        this.closeSessionDescriptionEditor();
      }
      const notebookPanel = this.$("notebook-panel");
      const onAToggle = this.notebookToggleElements().some((toggle) => toggle.contains(e.target));
      if (this.settings.notebook_open && notebookPanel && !notebookPanel.contains(e.target) && !onAToggle) {
        this.setNotebookOpen(false, { focus: false });
      }
    });
    this.$("history-search-close").onclick = () => this.closeHistorySearchContext();
    this.$("history-search-open").onclick = () => this.openHistorySearchSession();
    this.$("history-search-backdrop").onclick = (event) => {
      if (event.target === this.$("history-search-backdrop")) this.closeHistorySearchContext();
    };
    this.$("modal-cancel").onclick = () => this.closeModal();
    this.$("modal").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.createSession();
    });
    this.$("restart-modal-cancel").onclick = () => this.closeRestartDialog();
    this.$("restart-modal").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.confirmRestartDialog();
    });
    this.$("restart-modal-backdrop").onclick = (event) => {
      if (event.target === this.$("restart-modal-backdrop")) this.closeRestartDialog();
    };
    this.$("modal-model").onchange = () => {
      this.clearModalError();
      this.updateModalModelField();
      this.updateModalPermissions();
      void this.refreshModalAgentSessions();
    };
    // Which sessions can be resumed depends on the directory as much as the agent: an agent keeps a
    // conversation under the folder it ran in.
    this.$("modal-cwd").addEventListener("change", () => void this.refreshModalAgentSessions());
    this.$("worktree-modal-cancel").onclick = () => this.closeWorktreeModal();
    this.$("worktree-modal-create").onclick = () => void this.createProjectWorktree();
    this.$("worktree-location-browse").onclick = () => void this.browseWorktreeLocation();
    this.$("worktree-modal-open-existing").onclick = () => this.openConflictingWorktree();
    this.$("worktree-name").oninput = () => this.syncWorktreeLocation();
    this.$("worktree-branch").oninput = () => this.syncWorktreeLocation();
    // Once the path is hand-edited it stops following the name; nothing should overwrite a typed path.
    this.$("worktree-location").oninput = () => {
      this.worktreeLocationEdited = true;
      this.updateWorktreeCreateState();
    };
    const baseRef = this.$("worktree-base-ref");
    baseRef.oninput = () => {
      this.worktreeBranchActiveIndex = 0;
      this.openWorktreeBranchList({ filtered: true });
      this.syncWorktreeLocation();
      this.updateWorktreeCreateState();
    };
    baseRef.onkeydown = (event) => this.handleWorktreeBranchKeydown(event);
    baseRef.onfocus = () => this.openWorktreeBranchList();
    baseRef.onblur = () => this.closeWorktreeBranchList();
    this.$("worktree-base-ref-toggle").onclick = () => {
      if (this.worktreeBranchListOpen()) return this.closeWorktreeBranchList();
      baseRef.focus();
      baseRef.select();
    };
    this.$("worktree-modal-backdrop").addEventListener("mousedown", (event) => {
      if (event.target === this.$("worktree-modal-backdrop")) this.closeWorktreeModal();
    });
    this.$("worktree-result-close").onclick = () => this.closeWorktreeResult();
    this.$("worktree-result-backdrop").addEventListener("mousedown", (event) => {
      if (event.target === this.$("worktree-result-backdrop")) this.closeWorktreeResult();
    });
    for (const id of ["history-btn", "vscode-history-btn"]) {
      const button = this.$(id);
      if (button) {
        button.onmousedown = (event) => event.preventDefault();
        button.onclick = () => {
          void this.toggleHistory().finally(() => this.refocusActiveInputAfterToolbarAction());
        };
      }
    }
    this.$("terminal-history-more").onclick = () => {
      this.setHistoryMode(true);
      this.refocusActiveInputAfterToolbarAction();
    };
    this.updateShortcutTitles();
    this.$("history-edits-toggle").onclick = () => this.toggleHistoryEdits();
    this.$("history-scroll-bottom").onmousedown = (event) => event.preventDefault();
    this.$("history-scroll-bottom").onclick = () => {
      this.scrollHistoryToBottom();
      this.refocusActiveInputAfterToolbarAction();
    };
    this.$("history-body").addEventListener("scroll", () => {
      this.rememberHistoryReaderPosition();
      this.loadOlderHistoryWhenNearTop();
    }, { passive: true });
    this.$("history-body").addEventListener("touchend", () => this.loadOlderHistoryWhenNearTop(), { passive: true });
    this.$("history-body").addEventListener("click", (event) => this.handleHistoryFileLink(event));
    for (const id of ["terminal-resync-btn", "vscode-terminal-resync-btn"]) {
      const button = this.$(id);
      if (button) {
        button.onmousedown = (event) => event.preventDefault();
        button.onclick = () => {
          if (this.historyOpen) this.refreshActiveTranscript();
          else this.resyncActiveTerminal();
          this.refocusActiveInputAfterToolbarAction();
        };
      }
    }
    this.$("editor-wrap-toggle").onclick = () => {
      this.settings.editor_no_wrap = !this.settings.editor_no_wrap;
      this.applySettings({ fitTerminals: false });
      this.saveSettings();
    };
    this.$("terminal-find-input").addEventListener("input", () => this.updateTerminalFindMatches());
    this.$("terminal-find-input").addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.closeTerminalFind();
      } else if (event.key === "Enter") {
        event.preventDefault();
        this.moveTerminalFindMatch(event.shiftKey ? -1 : 1);
      }
    });
    this.$("terminal-find-previous").onclick = () => this.moveTerminalFindMatch(-1);
    this.$("terminal-find-next").onclick = () => this.moveTerminalFindMatch(1);
    this.$("terminal-find-close").onclick = () => this.closeTerminalFind();
    const stats = this.$("bottombar-stats");
    stats.onclick = (event) => this.toggleStatsMaintenanceMenu(event.currentTarget);
    stats.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      this.toggleStatsMaintenanceMenu(event.currentTarget);
    };
    this.$("history-send").onclick = () => {
      this.closeHistorySendMenu();
      this.handleHistorySendButton();
    };
    this.$("history-send-menu-toggle").onclick = (event) => {
      event.stopPropagation();
      this.toggleHistorySendMenu();
    };
    this.$("history-queue").onclick = () => {
      this.closeHistorySendMenu();
      this.sendHistoryPrompt({ queue: true });
    };
    this.$("history-stop").onclick = () => {
      this.closeHistorySendMenu();
      this.interruptHistoryPrompt();
    };
    this.$("history-escape").onclick = () => {
      this.closeHistorySendMenu();
      void this.sendHistoryEscape();
    };
    this.$("history-queued-toggle").onclick = () => this.toggleHistoryQueueCollapsed();
    this.$("history-prompt-history-btn").onclick = () => this.togglePromptHistory();
    this.updateHistoryPromptHelpText();
    this.$("history-prompt").addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (this.historySlashMenuOpen()) {
          this.closeHistorySlashMenu();
          return;
        }
        if (!this.$("history-send-menu").classList.contains("hidden")) {
          this.closeHistorySendMenu();
          return;
        }
        if (this.touchMobileLayoutEnabled()) return;
        this.interruptHistoryPrompt();
        return;
      }
      if (this.historySlashMenuOpen() && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        e.stopPropagation();
        this.moveHistorySlashMenuSelection(e.key === "ArrowUp" ? -1 : 1);
        return;
      }
      if (this.historySlashMenuOpen() && (e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        e.stopPropagation();
        const prompt = this.$("history-prompt");
        if (e.key === "Enter" && !e.isComposing &&
            this.historySlashCommandForText(prompt.value, this.activeId)) {
          this.sendHistoryPrompt();
          return;
        }
        this.selectHistorySlashCommand(this.historySlashMenuIndex);
        return;
      }
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.metaKey && !e.ctrlKey && !e.altKey &&
          !this.$("history-prompt").value && this.sessionInteractionState(this.activeId, false)?.promptQueue?.length) {
        e.preventDefault();
        e.stopPropagation();
        const view = this.sessionInteractionState(this.activeId, false);
        const queueLength = view.promptQueue.length;
        view.promptQueueCollapsed = false;
        const current = Number.isInteger(view.promptQueueEditIndex) ? view.promptQueueEditIndex :
          (e.key === "ArrowUp" ? queueLength - 1 : 0);
        view.promptQueueEditIndex = Math.max(0, Math.min(queueLength - 1,
          Number.isInteger(view.promptQueueEditIndex) ? current + (e.key === "ArrowUp" ? -1 : 1) : current));
        this.renderHistoryQueue(view);
        requestAnimationFrame(() => {
          const editor = this.$("history-queued-items")?.querySelector(
            `[data-queue-index="${view.promptQueueEditIndex}"] .history-queued-editor`);
          if (editor) {
            editor.focus();
            editor.select();
          }
        });
        return;
      }
      if (e.key !== "Enter" || e.isComposing) return;
      // Shift+Enter is a new line here as it is in the terminal, where it is what every agent's composer
      // takes for one -- sending on it meant the same keys did opposite things a toggle apart. Sending
      // is the primary modifier instead, and queueing that with Shift.
      const primary = e.metaKey || e.ctrlKey;
      const submitPrompt = primary && !e.shiftKey && !e.altKey;
      const queuePrompt = primary && e.shiftKey && !e.altKey;
      if (!submitPrompt && !queuePrompt) return;
      e.preventDefault();
      e.stopPropagation();
      this.sendHistoryPrompt({ queue: queuePrompt });
    }, true);
    const historyPrompt = this.$("history-prompt");
    historyPrompt.addEventListener("paste", (event) => {
      const files = this.historyImageFilesFromDataTransfer(event.clipboardData);
      if (!files.length) {
        // The default paste goes ahead (it inserts whatever text there is); an image on a phone's
        // clipboard arrives only through the asynchronous clipboard, so that is asked as well.
        if (this.touchMobileLayoutEnabled()) {
          void this.pasteClipboardImagesIntoHistory(this.sessionInteractionState(this.activeId));
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void this.insertHistoryAttachmentFiles(this.sessionInteractionState(this.activeId), files);
    });
    historyPrompt.addEventListener("dragover", (event) => {
      const sessionId = this.sessionIdFromDragDataTransfer(event.dataTransfer);
      if (sessionId) {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
        historyPrompt.classList.add("session-drop-target");
        return;
      }
      const files = this.historyImageFilesFromDataTransfer(event.dataTransfer);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      historyPrompt.classList.add("image-drop-target");
    });
    historyPrompt.addEventListener("dragleave", () => historyPrompt.classList.remove("image-drop-target", "session-drop-target"));
    historyPrompt.addEventListener("drop", (event) => {
      const sessionId = this.sessionIdFromDragDataTransfer(event.dataTransfer);
      if (sessionId) {
        event.preventDefault();
        event.stopPropagation();
        historyPrompt.classList.remove("image-drop-target", "session-drop-target");
        this.insertSessionIdIntoHistoryPrompt(sessionId);
        return;
      }
      const files = this.historyImageFilesFromDataTransfer(event.dataTransfer);
      historyPrompt.classList.remove("image-drop-target", "session-drop-target");
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      void this.insertHistoryAttachmentFiles(this.sessionInteractionState(this.activeId), files);
    });
    historyPrompt.addEventListener("input", () => {
      const view = this.sessionInteractionState(this.activeId, false);
      if (!view) return;
      this.persistMarkdownPromptDraft(view, this.$("history-prompt").value);
      this.resizeHistoryPrompt();
      this.updateHistorySendMenu();
      this.updateHistorySlashMenu();
    });
    const historyArea = this.$("history-area");
    historyArea.addEventListener("dragover", (event) => {
      const sessionId = this.sessionIdFromDragDataTransfer(event.dataTransfer);
      if (!sessionId) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      historyArea.classList.add("session-drop-target");
    });
    historyArea.addEventListener("dragleave", (event) => {
      if (event.target === historyArea) historyArea.classList.remove("session-drop-target");
    });
    historyArea.addEventListener("drop", (event) => {
      const sessionId = this.sessionIdFromDragDataTransfer(event.dataTransfer);
      if (!sessionId) return;
      event.preventDefault();
      event.stopPropagation();
      historyArea.classList.remove("session-drop-target");
      this.insertSessionIdIntoHistoryPrompt(sessionId);
    });
    this.$("attach-btn").onclick = () => this.historyOpen ? this.attachToHistory() : this.attachToActive();
    this.$("session-description-toggle").onclick = () => this.toggleSessionDescriptionEditor();
    this.$("session-description-close").onclick = () => this.closeSessionDescriptionEditor();
    this.$("session-description-input").addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.closeSessionDescriptionEditor();
    });
    this.$("session-description-input").addEventListener("input", () => this.scheduleSessionDescriptionSave());
    this.$("session-description-resizer").onpointerdown = (event) => this.startSessionDescriptionResize(event);
    this.$("reveal-session-btn").onclick = () => {
      if (this.activeFileKey !== null) void this.revealActiveFile();
      else this.revealAndFocusActiveTerminalInSidebar();
    };
    this.$("attention-bell-btn").onclick = () => this.openNextAttentionSession();
    for (const id of ["scroll-bottom-btn", "vscode-scroll-bottom-btn"]) {
      const button = this.$(id);
      if (button) {
        button.onmousedown = (event) => event.preventDefault();
        button.onclick = () => {
          this.scrollActiveToBottom();
          this.refocusActiveInputAfterToolbarAction();
        };
      }
    }
    this.$("keys-btn").onclick = () => this.openKeybindings();
    this.$("keys-done").onclick = () => this.$("keys-backdrop").classList.add("hidden");
    this.$("keys-reset").onclick = () => this.resetKeybindings();
    this.$("keys-search").addEventListener("input", () => this.renderKeybindingsList());
    this.$("keys-backdrop").addEventListener("mousedown", (e) => { if (e.target.id === "keys-backdrop") this.$("keys-backdrop").classList.add("hidden"); });
    this.$("terminal-process-report-close").onclick = () => this.closeTerminalProcessReport();
    this.$("terminal-process-report-backdrop").addEventListener("mousedown", (e) => {
      if (e.target.id === "terminal-process-report-backdrop") this.closeTerminalProcessReport();
    });
    this.$("modal-backdrop").addEventListener("mousedown", (e) => {
      if (e.target.id === "modal-backdrop") this.closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (this.isDesktopTerminalSelectInputEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.selectActiveTerminalInputText();
        return;
      }
      if (!this.isDesktopTerminalSelectAllEvent(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.selectActiveTerminalText();
    }, true);
    document.addEventListener("keydown", (e) => this.handleCodexCommandTranscriptShortcut(e), true);
    // Every per-element dragleave/drop/dragend only runs when the drag ends on that same element, so a
    // drag released anywhere else — empty sidebar, outside the window, Escape — strands its indicator.
    // Bubble phase, never capture: the drop handlers read .drop-after off the target to decide placement,
    // so this has to run after them.
    for (const endEvent of ["dragend", "drop"]) {
      document.addEventListener(endEvent, () => this.clearDragLandingIndicator(true));
    }
    // Cmd+B is a browser bookmark/sidebar shortcut on macOS. Capture the
    // configured TermDeck bindings before the browser gets a chance to act.
    window.addEventListener("keydown", (e) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== "b") return;
      if (!this.$("keys-backdrop").classList.contains("hidden") ||
          !this.$("modal-backdrop").classList.contains("hidden")) return;
      const actionId = this.bindingMap()[this.eventToBinding(e)];
      if (actionId !== "new-terminal" && actionId !== "fork-terminal") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.runAction(actionId);
    }, true);
    window.addEventListener("keydown", (e) => {
      if (!this.isRecentTerminalsShortcut(e) || !this.$("keys-backdrop").classList.contains("hidden") ||
          !this.$("modal-backdrop").classList.contains("hidden")) return;
      const actionId = this.bindingMap()[this.eventToBinding(e)];
      if (actionId !== "recent-terminals") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.runAction(actionId);
    }, true);
    window.addEventListener("keydown", (e) => {
      if (this.vscodeMode || !this.$("keys-backdrop").classList.contains("hidden") ||
          !this.$("modal-backdrop").classList.contains("hidden")) return;
      const actionId = this.bindingMap()[this.eventToBinding(e)];
      if (actionId !== "open-file-search") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.runAction(actionId);
    }, true);
    window.addEventListener("keydown", (e) => {
      if (!this.$("keys-backdrop").classList.contains("hidden") ||
          !this.$("modal-backdrop").classList.contains("hidden") || !this.fileHistoryActiveComparison?.isDiff) return;
      const actionId = this.bindingMap()[this.eventToBinding(e)];
      if (!FILE_HISTORY_SHORTCUT_ACTIONS.has(actionId)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.runAction(actionId);
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.$("settings-popover").classList.contains("hidden")) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.$("settings-popover").classList.add("hidden");
        this.$("settings-gear")?.focus();
        return;
      }
      if (!this.$("keys-backdrop").classList.contains("hidden")) {
        if (e.key === "Escape") this.$("keys-backdrop").classList.add("hidden");
        return;
      }
      // Null-safe because #worktree-review-backdrop is not in index.html yet: without this the throw
      // lands on EVERY keydown and kills every global shortcut below. Compared against false rather than
      // negated -- `!undefined` would be true and swallow all keys when the element is absent.
      if (this.$("worktree-review-backdrop")?.classList.contains("hidden") === false) {
        if (e.key === "Escape") {
          e.preventDefault();
          this.closeWorktreeReview();
        }
        return;
      }
      if (e.key === "Escape" && !this.$("header-add-menu").classList.contains("hidden")) {
        e.preventDefault();
        this.closeHeaderAddMenu();
        return;
      }
      if (e.key === "Escape" && ["project", "worktree"].some((kind) =>
        !this.headerPickerElements(kind).menu.classList.contains("hidden"))) {
        e.preventDefault();
        this.closeHeaderPickers();
        return;
      }
      const worktreeResultOpen = !this.$("worktree-result-backdrop").classList.contains("hidden");
      if (worktreeResultOpen) {
        if (e.key === "Escape") this.closeWorktreeResult();
        return;
      }
      const worktreeModalOpen = !this.$("worktree-modal-backdrop").classList.contains("hidden");
      if (worktreeModalOpen) {
        if (e.key === "Escape") this.closeWorktreeModal();
        if (e.key === "Enter") void this.createProjectWorktree();
        return;
      }
      const modalOpen = !this.$("modal-backdrop").classList.contains("hidden");
      if (modalOpen) {
        if (e.key === "Escape") this.closeModal();
        return;
      }
      if (e.key === "Escape" && !this.$("context-menu").classList.contains("hidden")) {
        e.preventDefault();
        e.stopPropagation();
        this.closeContextMenu();
        return;
      }
      if (!this.vscodeMode && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f" &&
          this.activeFileKey === null && !this.historyOpen && e.target.closest?.(".xterm")) {
        e.preventDefault();
        e.stopPropagation();
        this.openTerminalFind();
        return;
      }
      if (this.tryAppShortcut(e)) return;
      if (e.key === "Escape" && this.activeFileKey !== null && !e.target.closest?.("#notebook-panel")) {
        e.preventDefault();
        e.stopPropagation();
        this.navigateBackFromActiveFile();
        return;
      }
      if (this.isTypingTarget(e)) return;
      const treeVisible = !this.$("files-section").classList.contains("hidden") &&
        !this.$("files-tree").classList.contains("hidden");
      const selectedRel = this.selectedTreeRow?.dataset?.rel;
      if (treeVisible && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter"].includes(e.key) &&
          !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        this.treeKeyNav(e.key);
        return;
      }
      if (treeVisible && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        const nameInput = this.$("search-name");
        nameInput.value += e.key;
        nameInput.focus();
        return;
      }
      if (!selectedRel) return;
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === "Backspace") {
        e.preventDefault();
        this.deleteTreePath(selectedRel);
        return;
      }
      if (!e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "r") { e.preventDefault(); this.renameTreePath(selectedRel); }
      else if (key === "m") { e.preventDefault(); this.moveTreePath(selectedRel); }
    });
    window.addEventListener("popstate", (e) => this.applyBrowserNavigationState(e.state));
    const startupNav = this.initialNav && this.initialNav.kind !== "file" ? this.initialNav : { kind: "init" };
    this.lastValidNavState = startupNav;
    this.lastNavJson = JSON.stringify(startupNav);
    history.replaceState(startupNav, "", this.navUrl(startupNav));
    const scheduleLayoutFit = () => {
      this.scheduleTerminalLayoutFit();
    };
    new ResizeObserver(scheduleLayoutFit).observe(this.$("terminal-area"));
    new ResizeObserver(scheduleLayoutFit).observe(this.$("main"));
    // Both, because which one the keyboard fires depends on the browser: iOS shrinks only the visual
    // viewport, while Android honours interactive-widget=resizes-content and shrinks the layout
    // viewport, firing window resize. Whichever arrives, the transcript keeps its end in view.
    window.addEventListener("resize", () => {
      // historyReaderAtBottom, not a fresh measurement: this event arrives after the layout viewport
      // has already shrunk, so measuring here would read the transcript as scrolled away from the end
      // and never pin it -- the very state being corrected.
      const wasAtBottom = this.historyReaderAtBottom;
      this.positionHistoryComposerControls();
      this.updateHistoryPromptHelpText();
      scheduleLayoutFit();
      if (this.touchMobileLayoutEnabled()) {
        this.keepHistoryPinnedToBottom(wasAtBottom);
        this.resetMainScrollAfterKeyboard();
      }
    });
    this.syncMobileVisualViewport();
    window.visualViewport?.addEventListener("resize", this.mobileViewportResizeHandler);
    window.addEventListener("orientationchange", this.mobileOrientationChangeHandler);
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) scheduleLayoutFit();
    });
    this.installTerminalSizeDebugOverlay();
    this.initializeMobileConnectionWarning();
    void this.initializeRemoteIdleMode();
    setTimeout(() => void this.checkForUpdates(), 1200);
    setInterval(() => void this.checkForUpdates(), UPDATE_CHECK_INTERVAL_MS);
    setTimeout(() => void this.checkRemoteSignIn(), 1500);
    setInterval(() => void this.checkRemoteSignIn(), REMOTE_SIGNIN_CHECK_INTERVAL_MS);
    this.refresh().finally(() => this.connectStatusStream());
    setInterval(() => this.refresh(), SESSION_LIST_REFRESH_MS);
  }

  async loadAccessMode() {
    const response = await fetch("/api/access/status");
    if (!response.ok) throw new Error(`access status failed (${response.status})`);
    const access = await response.json();
    this.readOnlyMode = access.read_only === true;
    document.body.classList.toggle("termdeck-read-only", this.readOnlyMode);
    const badge = this.$("access-mode-badge");
    badge.classList.toggle("hidden", !this.readOnlyMode);
    this.$("history-prompt").readOnly = this.readOnlyMode;
  }

  navUrl(state) {
    const params = new URLSearchParams();
    if (this.projectSlug === "evently-demo" && new URLSearchParams(location.search).get("demo") === "evently") {
      params.set("demo", "evently");
    }
    // One route for every files surface. Git is a side panel and a diff is something shown in the same
    // tabbed workspace, so both ride in the query (?view=git, git_path=...) rather than owning a route of
    // their own. /g/ read its path segment as part of the Git route, which meant an open file addressed
    // there lost its path on reload and came back on whatever the panel had selected; and once the URL
    // was on /g/, every later switch to files or search inherited it. Addresses of that shape still load
    // -- the server keeps the routes and the boot parser reads them as ?view=git.
    const panelView = state.kind === "git-diff" ? "git"
      : FILES_SIDE_PANEL_TABS.includes(state.view) ? state.view : "";
    const fileModeNavigation = state.kind !== "term" &&
      (FILE_ROUTE_NAV_KINDS.includes(state.kind) || state.kind === "files" || state.kind === "git-diff" ||
       !!panelView || location.pathname.startsWith("/f/") || location.pathname.startsWith("/g/"));
    const basePath = fileModeNavigation ? this.encodedFileModeWorktreePath() : this.encodedProjectWorktreePath();
    let navigationPath = "";
    let fragment = "";
    if (state.kind === "term") {
      navigationPath = encodeURIComponent(state.id);
      const session = this.session(state.id);
      // The stable name, not the presented one. A working agent animates a spinner glyph into its title,
      // and titlePresentation only strips one leading glyph while codex writes two ("⠇ ⠙ name"), so the
      // fragment changed on every spinner frame. That defeats the identical-state guard in pushNav and
      // turns navigation into a history write several times a second. Chrome absorbs it; WebKit enforces
      // a limit of 100 history writes per 10 seconds and THROWS, which aborts whatever called it --
      // measured in Safari as the terminal not scrolling at all.
      const sessionName = session
        ? this.stripTitleStatusPrefixes(this.titlePresentation(session).text).trim() : "";
      if (sessionName) fragment = `#${encodeURIComponent(sessionName)}`;
    } else if (state.kind === "file" || state.kind === "open-file") {
      navigationPath = this.relativeNavigationPathForFileKey(state.key);
      if (!navigationPath && state.key) params.set("f", state.key);
    } else if (state.kind === "file-history") {
      navigationPath = this.relativeNavigationPathForFileKey(state.key);
      if (!navigationPath && state.key) params.set("f", state.key);
      params.set("history", state.mode || "all");
      if (state.selection?.length) params.set("history_selection", state.selection.join(","));
    } else if (state.kind === "file-history-path") {
      navigationPath = this.encodedRelativeFilePath(state.selector);
      params.set("history", state.mode || "all");
      if (state.selection?.length) params.set("history_selection", state.selection.join(","));
    } else if (state.kind === "git-diff") {
      params.set("git_path", state.path);
      params.set("git_scope", state.scope || "working");
      if (state.revision) params.set("git_revision", state.revision);
      if (state.previous_path) params.set("git_previous_path", state.previous_path);
      if (state.base) params.set("git_base", state.base);
      if (state.target) params.set("git_target", state.target);
    } else if (state.kind === "path") {
      navigationPath = this.encodedRelativeFilePath(state.selector);
    } else if (state.kind === "files") {
      if (state.q) params.set("q", state.q);
    } else if (state.kind === "search") {
      params.set("q", state.q);
      if (state.glob) params.set("glob", state.glob);
      if (state.word) params.set("w", "1");
      if (state.case_sensitive) params.set("c", "1");
      if (state.regex) params.set("re", "1");
    }
    // The all-projects root has no project route to extend: "/" + "/<segment>" forms a
    // protocol-relative URL whose HOST is the segment, and pushState throws on it -- aborting
    // boot when the startup state restores a terminal, and aborting activate() at the root
    // view. A bare "/<segment>" is not a served route either, so the root keeps its path:
    // files fall back to the ?f= param and a terminal keeps its name in the fragment.
    if (basePath === "/" && navigationPath) {
      if (state.key) params.set("f", state.key);
      navigationPath = "";
    }
    // /f/ means the project panel unless the query says otherwise, so only the other two need saying.
    if (panelView && panelView !== "project") params.set("view", panelView);
    const qs = params.toString();
    return `${basePath}${navigationPath ? `/${navigationPath}` : ""}${qs ? `?${qs}` : ""}${fragment}`;
  }

  pushNav(state) {
    if (this.applyingHistory) return;
    const json = JSON.stringify(state);
    if (json === this.lastNavJson) return;
    this.lastNavJson = json;
    this.lastNavUrl = this.navUrl(state);
    this.lastValidNavState = state;
    history.pushState(state, "", this.lastNavUrl);
    this.rememberDeckAddress(this.lastNavUrl);
  }

  rememberDeckAddress(url) {
    if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return;
    try {
      localStorage.setItem(LAST_ADDRESS_KEY, url);
    } catch (_error) {
      // a private window or blocked storage just loses the memory, not the deck
    }
  }

  replaceNav(state) {
    const json = JSON.stringify(state);
    // Skip a write that changes nothing, the way pushNav already does. This computed the same key but
    // never consulted it, so sitting still on one terminal rewrote the identical URL about once a second
    // -- measured at 15 writes in 15s. Harmless in isolation, but history writes are a rate-limited
    // resource in WebKit, and spending them on no-ops is what leaves no headroom for real navigation.
    const url = this.navUrl(state);
    if (json === this.lastNavJson && url === this.lastNavUrl) return;
    this.lastNavJson = json;
    this.lastNavUrl = url;
    this.lastValidNavState = state;
    history.replaceState(state, "", url);
    this.rememberDeckAddress(url);
  }

  parseNavState(rawState) {
    if (!rawState) return null;
    if (typeof rawState === "object" && !Array.isArray(rawState)) return rawState;
    if (typeof rawState !== "string") return null;
    try {
      const parsed = JSON.parse(rawState);
      return typeof parsed === "object" && parsed && !Array.isArray(parsed) ? parsed : null;
    } catch (_error) {
      return null;
    }
  }

  applyBrowserNavigationState(state) {
    const projectMatch = location.pathname.match(/^\/[pfg]\/[^/]+\/([^/]+)/);
    const targetWorktreeUrlSegment = projectMatch?.[1] ? decodeURIComponent(projectMatch[1]) : "";
    const targetWorktree = this.worktreeForUrlSegment(targetWorktreeUrlSegment);
    if (targetWorktreeUrlSegment && !targetWorktree) throw new Error(`unknown or ambiguous worktree URL segment: ${targetWorktreeUrlSegment}`);
    if (targetWorktree && targetWorktree.id !== this.stateWorktreeId()) {
      location.reload();
      return;
    }
    const navigationState = this.parseNavState(state);
    if (!navigationState) return;
    this.lastNavJson = JSON.stringify(navigationState);
    this.lastNavUrl = `${location.pathname}${location.search}${location.hash}`;
    this.applyNavState(navigationState);
  }

  applyNavState(state) {
    if (!state || state.kind === "init") return;
    if (this.fileHistoryOpen && !["file-history", "file-history-path"].includes(state.kind)) {
      this.deactivateFileHistoryTab();
    }
    if (state.kind === "path") {
      const selector = String(state.selector || "");
      if (!selector) return;
      if (this.session(selector)) {
        this.setSideView("terminals", false);
        this.replaceNav({ kind: "term", id: selector });
        this.activate(selector, { history: false, reveal: true });
      } else {
        const root = this.worktreeRoot();
        if (root) {
          const view = FILES_SIDE_PANEL_TABS.includes(state.view) ? state.view : this.lastFilesSidePanelTab;
          this.setSideView(FILES_SIDE_PANEL_TABS.includes(view) ? view : "project", false);
          this.replaceNav({ kind: "file", key: `${root}|${selector}`, view });
          void this.openFile(root, selector, null, null, { pinned: true, history: false, view });
        }
      }
      return;
    }
    if (state.kind === "file-history-path") {
      const root = this.worktreeRoot();
      if (root && state.selector) {
        const view = FILES_SIDE_PANEL_TABS.includes(state.view) ? state.view : this.lastFilesSidePanelTab;
        this.setSideView(FILES_SIDE_PANEL_TABS.includes(view) ? view : "project", false);
        void this.openFileHistoryForPath(root, state.selector, state.mode || "all",
          { history: false, selection: state.selection || [], view });
      }
      return;
    }
    if (state.kind === "file-history") {
      const separator = String(state.key || "").indexOf("|");
      if (separator <= 0) return;
      const root = state.key.slice(0, separator);
      const path = state.key.slice(separator + 1);
      const view = FILES_SIDE_PANEL_TABS.includes(state.view) ? state.view : this.lastFilesSidePanelTab;
      this.setSideView(FILES_SIDE_PANEL_TABS.includes(view) ? view : "project", false);
      void this.openFileHistoryForPath(root, path, state.mode || "all", { history: false, selection: state.selection || [], view });
      return;
    }
    if (state.kind === "git-diff") {
      const root = this.worktreeRoot();
      if (!root || !state.path) return;
      this.setSideView("git", false);
      this.gitExpandedCommitId = state.revision ? state.revision.slice(0, 7) : "";
      void this.openGitReviewDiff(root, state.path, state.scope || "working", false,
        { revision: state.revision || "", previousPath: state.previous_path || "", base: state.base || "",
          target: state.target || "", history: false });
      return;
    }
    if (state.kind === "open-file") {
      const separator = String(state.key || "").indexOf("|");
      if (separator <= 0) return;
      const root = String(state.key).slice(0, separator);
      const path = String(state.key).slice(separator + 1);
      this.setSideView(["project", "search", "git"].includes(state.view) ? state.view : "project", false);
      void this.openFile(root, path, null, null, { pinned: true, history: false });
      return;
    }
    if (state.kind === "files") {
      const view = ["project", "search", "git"].includes(state.view) ? state.view : "project";
      if (view === "git" && this.gitReviewOpen) this.closeGitReview(false);
      this.setSideView(view, false);
      if (view === "search" && state.q) {
        this.$("search-query").value = state.q;
        void this.runSearch(state.q, true);
      }
      if (view === "git" && this.activeFileKey === null && this.openFiles.size) {
        const key = [...this.openFiles.keys()].at(-1);
        void this.activateFile(key, null, { history: false });
      } else if (location.pathname.startsWith("/f/") && this.openFiles.size) {
        const key = [...this.openFiles.keys()].at(-1);
        this.replaceNav({ kind: "file", key, view });
        void this.activateFile(key, null, { history: false, view });
      }
      return;
    }
    if (state.kind === "file" && !this.openFiles.has(state.key)) {
      const returnId = String(state.return_to || "");
      const fallback = returnId && this.session(returnId)
        ? { kind: "term", id: returnId }
        : (this.lastValidNavState && this.lastValidNavState.kind !== "init"
          ? this.lastValidNavState
          : (this.activeId ? { kind: "term", id: this.activeId } : { kind: "init" }));
      this.replaceNav(fallback);
      return;
    }
    this.applyingHistory = true;
    this.lastNavJson = JSON.stringify(state);
    this.lastValidNavState = state;
    try {
      if (state.kind === "term" && this.session(state.id)) {
        if (state.history_scroll && typeof state.history_scroll === "object") {
          this.historyScrollBySession.set(state.id, state.history_scroll);
        }
        this.setSideView("terminals", false);
        this.activate(state.id, { history: false, reveal: true });
      } else if (state.kind === "file" && this.openFiles.has(state.key)) {
        const view = FILES_SIDE_PANEL_TABS.includes(state.view) ? state.view : this.lastFilesSidePanelTab;
        this.setSideView(FILES_SIDE_PANEL_TABS.includes(view) ? view : "project", false);
        this.activateFile(state.key, null, { history: false, view });
      } else if (state.kind === "search") {
        this.searchWord = !!state.word;
        this.searchCase = !!state.case_sensitive;
        this.searchRegex = !!state.regex;
        this.$("search-word-toggle").classList.toggle("on", this.searchWord);
        this.$("search-case-toggle").classList.toggle("on", this.searchCase);
        this.$("search-regex-toggle").classList.toggle("on", this.searchRegex);
        this.setFileGlobForMode("search", state.glob || "");
        if (this.sideView !== "search") {
          this.sideView = "terminals";
          this.setSideView("search");
        }
        this.runSearch(state.q, true);
      }
    } finally {
      this.applyingHistory = false;
    }
  }

  isTypingTarget(e) {
    const target = e.target;
    return target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
      (target.closest && (target.closest(".xterm") || target.closest("#monaco-host") || target.closest("#notebook-editor-host")));
  }

  async loadIconMap() {
    try {
      const res = await fetch(MATERIAL_ICONS_MAP_URL);
      this.iconMap = await res.json();
    } catch (err) {
      this.iconMap = null;
    }
  }

  fileIconUrl(fileName) {
    let icon = "file";
    if (this.iconMap) {
      const lower = fileName.toLowerCase();
      icon = this.iconMap.fileNames[lower] || null;
      if (!icon) {
        const parts = lower.split(".");
        for (let i = 1; i < parts.length && !icon; i++) icon = this.iconMap.fileExtensions[parts.slice(i).join(".")] || null;
      }
      icon = icon || this.iconMap.file || "file";
    }
    return `${MATERIAL_ICONS_BASE}${icon}.svg`;
  }

  fileTypeIconEl(fileName, cssClass) {
    const img = document.createElement("img");
    img.className = cssClass;
    img.src = this.fileIconUrl(fileName);
    img.onerror = () => { img.src = MATERIAL_ICONS_BASE + "file.svg"; img.onerror = null; };
    return img;
  }

  // A restarted server has reread everything from disk, and what this page holds came from the one
  // that is gone: the settings, the projects and their worktrees, the state of the panel beside the
  // terminals. Refreshing the terminals alone left the rest of the deck showing the old server's
  // answers until the page was loaded again by hand.
  async reloadDeckAfterRestart() {
    await Promise.all([this.loadSettings(), this.loadAgentSpecs()]);
    this.applySettings();
    await this.loadProjects();
    if (this.projectSlug) await this.loadWorktrees();
    await this.refresh();
    await this.refreshCurrentProjectState();
    this.renderTopbar();
    this.renderList();
  }

  adoptSessionDraftFromList(view, s) {
    // The list is polled, so it can be older than a broadcast already adopted here; only a list
    // newer than the copy held may move the text, or a stale refresh wipes newer typing back.
    const listRevision = Number(s.draft_revision);
    if (!Number.isInteger(listRevision) || listRevision <= (view.promptDraftRevision || 0)) return false;
    if (view.promptDraft === (s.draft || "")) return false;
    view.promptDraft = s.draft || "";
    this.updateSessionDraftPen(s.session_id);
    if (s.session_id === this.activeId && this.historyOpen) this.showPromptDraft(view);
    return true;
  }

  async refresh() {
    if (!this.initialLoadComplete) this.showInitialLoadingState();
    let sessions, closed;
    try {
      const [sessionsRes, closedRes] = await Promise.all(
        [fetch("/api/sessions" + this.projectQuery()), fetch("/api/closed" + this.projectQuery())]);
      if (this.remoteLoginRequired(sessionsRes)) return;
      sessions = await sessionsRes.json();
      closed = await closedRes.json();
    } catch (err) {
      if (!this.initialLoadComplete) this.showInitialLoadFailure();
      return;
    }
    const previousSessionListSignature = this.sessionListSignature;
    this.sessions = this.worktreeId === ALL_WORKTREES_ID ? sessions : this.applySessionOrder(sessions);
    this.closedSessions = closed;
    const currentSessionIds = new Set(this.sessions.map((session) => session.session_id));
    const staleUnreadSessionIds = [...this.unreadSessions].filter((sessionId) => !currentSessionIds.has(sessionId));
    if (staleUnreadSessionIds.length) {
      for (const sessionId of staleUnreadSessionIds) this.unreadSessions.delete(sessionId);
      for (const sessionId of staleUnreadSessionIds) this.unreadManualHolds.delete(sessionId);
      this.persistUnreadSessionDelta(staleUnreadSessionIds, false);
    }
    for (const s of this.sessions) {
      this.cacheSessionModel(s);
      const view = this.sessionInteractionState(s.session_id, false);
      const viewIdleForDraft = view && !view.promptEditing && !view.promptSubmitting && !view.promptDraftSyncPending &&
        view.pendingDraftSync === null && view.pendingTerminalDraft === null;
      // The revision is learned even when the text matches: pushing from an older copy than the
      // server holds would be refused, and the push that follows typing here must not be.
      if (viewIdleForDraft) this.trackDraftRevision(view, s);
      if (viewIdleForDraft) this.adoptSessionDraftFromList(view, s);
      // The session list already carries the server's authoritative working
      // state. Do not infer it from the CLI title marker: that marker can be
      // restored only after a terminal websocket is opened, which made a
      // browser refresh appear idle until the user clicked that tab.
      const spinning = !s.dormant && s.processing === true;
      const serverNeedsAttention = s.needs_attention === true;
      const previousServerNeedsAttention = this.attentionServerStates.get(s.session_id);
      this.attentionServerStates.set(s.session_id, serverNeedsAttention);
      if (serverNeedsAttention && previousServerNeedsAttention !== true) this.triggerSessionAttention(s.session_id);
      const processingSince = Number(s.processing_since);
      if (processingSince > 0 && !this.processingStates.get(s.session_id) &&
          !this.historyPendingProcessing.has(s.session_id)) {
        this.processingSince.set(s.session_id, processingSince * 1000);
      }
      if (!this.processingStates.has(s.session_id)) {
        this.processingStates.set(s.session_id, spinning);
        if (spinning && !this.processingSince.has(s.session_id)) this.processingSince.set(s.session_id, Date.now());
      }
      else this.updateProcessingState(s.session_id, spinning);
      this.noteCompletionStamp(s, spinning);
    }
    for (const s of this.closedSessions) this.cacheSessionModel(s);
    const ids = new Set(sessions.map((s) => s.session_id));
    if (this.nativeVscodeMode) {
      for (const existingId of this.nativeSessionIds) {
        if (!ids.has(existingId)) this.postVscodeNativeClose(existingId);
      }
    }
    for (const [id, view] of [...this.views]) {
      if (!ids.has(id)) {
        this.postVscodeNativeClose(id);
        this.destroyView(id, view);
      }
    }
    for (const id of [...this.transcriptSessionStates.keys()]) {
      if (!ids.has(id)) this.transcriptSessionStates.delete(id);
    }
    if (this.activeId && !ids.has(this.activeId)) this.activeId = null;
    if (this.initialNav) {
      const nav = this.initialNav;
      this.initialNav = null;
      // A terminal this project no longer has (closed, or another machine's id) cannot be opened, and
      // an address that still names it would have sat on the loading screen waiting for it. The
      // address drops back to the project root and the deck opens as it would with no address at all.
      if (nav.kind === "term" && !this.session(nav.id)) this.replaceNav({ kind: "init" });
      else this.applyNavState(nav);
    }
    if (!this.activeId && sessions.length && this.activeFileKey === null) {
      const remembered = this.getProjectState().active_session_id;
      const selectedSessionId = ids.has(remembered) ? remembered : sessions[0].session_id;
      if (location.pathname.startsWith("/f/") || location.pathname.startsWith("/g/")) this.activeId = selectedSessionId;
      else this.activate(selectedSessionId);
    }
    if (previousSessionListSignature !== this.sessionListSignatureFor(this.sessions) || !this.sessionTitleEls.size) {
      this.renderList();
    } else {
      this.updateSessionRows();
    }
    this.syncMobileSidebarIdentity();
    // Recently modified files are a standalone-only sidebar section.
    if (!this.vscodeMode) this.updateRecentFilesWatch();
    if (this.revealActiveSessionOnLoad) {
      this.revealActiveSessionOnLoad = false;
      this.keepActiveSessionVisible();
    }
    this.renderTopbar();
    if (this.nativeVscodeMode) {
      for (const session of this.sessions) {
        const isActive = this.activeId === session.session_id;
        const visible = this.activeId ? (isActive && !this.historyOpen) : undefined;
        this.postVscodeNativeSession(session, visible);
      }
      this.nativeSessionIds = new Set(this.sessions.map((s) => s.session_id));
    }
    this.scheduleTerminalLayoutFit();
    this.finishInitialLoadingState();
  }

  connectStatusStream() {
    if (this.statusWs && (this.statusWs.readyState === WebSocket.OPEN || this.statusWs.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/status`);
    this.statusWs = ws;
    this.statusWsConnectStartedAt = Date.now();
    ws.onopen = () => {
      const reconnect = this.statusWsHasConnected;
      this.statusWsHasConnected = true;
      clearTimeout(this.mobileConnectionWarningTimer);
      this.mobileConnectionWarningTimer = 0;
      this.setMobileConnectionWarning(false);
      if (reconnect) {
        void this.refresh();
        void this.refreshCurrentProjectState();
      }
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const message = JSON.parse(event.data);
        if (message.type === "server_instance") {
          const instanceId = String(message.instance_id || "");
          if (!instanceId) return;
          const serverRestarted = !!this.serverInstanceId && this.serverInstanceId !== instanceId;
          const version = String(message.version || "");
          const upgraded = serverRestarted && !!version && !!this.serverVersion && version !== this.serverVersion;
          this.serverInstanceId = instanceId;
          this.serverVersion = version || this.serverVersion;
          if (serverRestarted) {
            // An upgraded server is serving a page this one has never seen: everything here -- the
            // code as much as the state -- came from the server that is gone. Only loading it again
            // brings the new one's.
            if (upgraded) {
              this.flushPendingSettingsSave();
              this.flushNotebookOnPageExit();
              location.reload();
              return;
            }
            this.scheduleMobileConnectionWarning();
            // Every terminal's buffer was built from the old server's recording; rebuild rather
            // than let the new one repaint into it. See connect().
            for (const view of this.views.values()) view.replayFromScratchOnNextConnect = true;
            void this.reloadDeckAfterRestart();
            this.reconnectFocusedConnections();
          }
          return;
        }
        if (message.type === "session_status") this.applySessionStatus(message);
        if (message.type === "project_state") this.applyProjectStateEvent(message);
      } catch (error) {
        console.warn("invalid session status event", error);
      }
    };
    ws.onclose = () => {
      if (this.statusWs !== ws) return;
      this.statusWs = null;
      this.scheduleMobileConnectionWarning();
      clearTimeout(this.statusWsReconnectTimer);
      this.statusWsReconnectTimer = setTimeout(() => this.connectStatusStream(), RECONNECT_MS);
    };
  }

  initializeMobileConnectionWarning() {
    window.addEventListener("online", this.mobileOnlineHandler);
    window.addEventListener("offline", this.mobileOfflineHandler);
    window.addEventListener("focus", this.focusedConnectionRecoveryHandler);
    // A phone restores the page from its back/forward cache without a focus or visibility event, so
    // returning to the deck through the app switcher or the back gesture arrives here and nowhere
    // else. Without it the page sat on a dead socket until something was tapped.
    window.addEventListener("pageshow", this.focusedConnectionRecoveryHandler);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.reconnectFocusedConnections();
    });
    if (!navigator.onLine) this.setMobileConnectionWarning(true, "offline");
  }

  streamSocketConnectStalled(socket, startedAt) {
    if (!socket || socket.readyState !== WebSocket.CONNECTING) return false;
    const started = Number(startedAt) || 0;
    if (!started) return false;
    return Date.now() - started > STREAM_CONNECT_TIMEOUT_MS;
  }

  reconnectFocusedConnections(retryDelay = MOBILE_CONNECTION_WARNING_DELAY_MS) {
    if (document.hidden || !navigator.onLine) {
      if (!navigator.onLine) this.setMobileConnectionWarning(true, "offline");
      return;
    }
    let reconnecting = false;
    const statusStalled = this.streamSocketConnectStalled(this.statusWs, this.statusWsConnectStartedAt);
    if (!this.statusWs || ![WebSocket.OPEN, WebSocket.CONNECTING].includes(this.statusWs.readyState) || statusStalled) {
      if (statusStalled) {
        const stale = this.statusWs;
        this.statusWs = null;
        stale.close();
      }
      clearTimeout(this.statusWsReconnectTimer);
      this.statusWsReconnectTimer = 0;
      this.connectStatusStream();
      reconnecting = true;
    } else if (this.statusWs.readyState === WebSocket.CONNECTING) reconnecting = true;
    if (this.historyOpen && this.activeId && this.activeFileKey === null) {
      const historyStalled = this.historyStreamSessionId === this.activeId &&
        this.streamSocketConnectStalled(this.historyWs, this.historyWsConnectStartedAt);
      const historyConnected = !historyStalled && this.historyStreamSessionId === this.activeId && this.historyWs &&
        [WebSocket.OPEN, WebSocket.CONNECTING].includes(this.historyWs.readyState);
      if (!historyConnected) {
        clearTimeout(this.historyWsReconnectTimer);
        this.historyWsReconnectTimer = 0;
        this.connectHistoryStream(this.activeId);
        reconnecting = true;
      } else if (this.historyWs.readyState === WebSocket.CONNECTING) reconnecting = true;
    } else if (this.activeId && this.activeFileKey === null) {
      const view = this.views.get(this.activeId);
      if (view && !view.closed && !this.session(this.activeId)?.dormant) {
        if (!view.ws || view.ws.readyState === WebSocket.CLOSED) {
          clearTimeout(view.reconnectTimer);
          view.reconnectTimer = 0;
          view.ws = null;
          view.suppressReconnect = false;
          this.connect(this.activeId, view);
          reconnecting = true;
        } else if (view.ws.readyState === WebSocket.CLOSING) {
          view.suppressReconnect = false;
          view.reconnectAfterClose = true;
          reconnecting = true;
        } else if (view.ws.readyState === WebSocket.CONNECTING) reconnecting = true;
      }
    }
    if (reconnecting) this.scheduleMobileConnectionWarning(retryDelay);
    else {
      const connected = this.mobileConnectionAvailable();
      this.setMobileConnectionWarning(!connected, "reconnecting");
      if (!connected) this.scheduleMobileConnectionWarning(retryDelay);
    }
  }

  // Keeps checking until the deck is genuinely connected, and tries again itself between checks. A
  // phone that has just been picked up should not need a tap to get its terminals back, and the
  // message should stay up for exactly as long as the reconnecting lasts.
  scheduleMobileConnectionWarning(delay = MOBILE_CONNECTION_WARNING_DELAY_MS) {
    clearTimeout(this.mobileConnectionWarningTimer);
    if (!this.touchMobileLayoutEnabled()) return;
    this.mobileConnectionWarningTimer = window.setTimeout(() => {
      this.mobileConnectionWarningTimer = 0;
      const connected = this.mobileConnectionAvailable();
      this.setMobileConnectionWarning(!connected, this.mobileConnectionWarningState());
      if (connected) return;
      // Offline or in the background, waiting costs nothing and reconnecting cannot work: the
      // online and visibility handlers bring it back the moment either changes.
      if (document.hidden || !navigator.onLine) this.scheduleMobileConnectionWarning(MOBILE_CONNECTION_RETRY_MS);
      else {
        void this.probeRemoteRelay();
        this.reconnectFocusedConnections(MOBILE_CONNECTION_RETRY_MS);
      }
    }, delay);
  }

  mobileConnectionWarningState() {
    if (!navigator.onLine) return "offline";
    return this.remoteConnectorAwake === false ? "waking" : "reconnecting";
  }

  // Through the relay, a refused websocket looks the same to the browser whatever the reason -- the
  // relay closes before the handshake, so the deck sees a bare failure. Two of those reasons need
  // different handling from "try again in a moment": the computer's connector is not attached, which
  // this call also asks the relay to fix, and the browser's session has run out, where retrying
  // forever showed "Reconnecting…" until someone reloaded by hand and finally reached the login page.
  async probeRemoteRelay() {
    if (!this.remoteBrowserEmail || this.remoteRelayProbeInFlight) return;
    this.remoteRelayProbeInFlight = true;
    try {
      const response = await fetch("/_remote/status", { headers: { Accept: "application/json" }, cache: "no-store" });
      if (this.remoteLoginRequired(response)) return;
      if (!response.ok) return;
      const payload = await response.json();
      this.remoteConnectorAwake = payload?.connected !== false;
    } catch (_error) {
      // the relay itself is unreachable; the ordinary retry loop covers that
    } finally {
      this.remoteRelayProbeInFlight = false;
    }
  }

  mobileConnectionAvailable() {
    if (!navigator.onLine) return false;
    if (this.statusWs?.readyState === WebSocket.OPEN) return true;
    return !!this.historyOpen && this.historyWs?.readyState === WebSocket.OPEN;
  }

  setMobileConnectionWarning(disconnected, state = "reconnecting") {
    const warning = this.$("mobile-connection-warning");
    if (!warning) return;
    const message = this.$("mobile-connection-message");
    if (message && disconnected) {
      // No promise about what is kept. "Your Transcript draft is saved on this device" was read as a
      // claim that the conversation lives on the phone, which it does not -- it meant only the prompt
      // you had half typed, and you find that still sitting there the moment the deck is back.
      message.textContent = state === "offline"
        ? "Connection lost. Reconnecting when this device is online."
        : state === "waking" ? "Reconnecting… waking your computer." : "Reconnecting…";
    }
    if (!disconnected) this.remoteConnectorAwake = null;
    warning.classList.toggle("hidden", !disconnected || !this.touchMobileLayoutEnabled());
    if (disconnected) window.TermdeckLoadingRecovery?.schedule();
    else window.TermdeckLoadingRecovery?.finish();
  }

  // Through the remote relay a session lasts hours, not forever. When it runs out under an open
  // deck, the relay answers the deck's own fetches with 401 -- this is what the list refresh and the
  // project-state refresh see -- and the deck takes itself to the login page with this address as
  // the way back, instead of reconnecting to nothing until someone types the login URL by hand.
  remoteLoginRequired(response) {
    if (!response || response.status !== 401 || this.remoteIdleTransitioning) return false;
    this.remoteIdleTransitioning = true;
    clearTimeout(this.remoteIdleTimer);
    const loginUrl = new URL("/_remote/login", location.origin);
    loginUrl.searchParams.set("return_to", `${location.pathname}${location.search}${location.hash}`);
    location.replace(loginUrl.href);
    return true;
  }

  async initializeRemoteIdleMode() {
    if (this.vscodeMode || location.pathname.startsWith("/_remote/")) return;
    let payload;
    try {
      const response = await fetch("/_remote/status", { headers: { Accept: "application/json" } });
      if (!response.ok || !String(response.headers.get("content-type") || "").includes("application/json")) return;
      payload = await response.json();
    } catch (error) {
      return;
    }
    if (typeof payload?.email !== "string" || !payload.email) return;
    this.remoteBrowserEmail = payload.email;
    const remoteAccessRow = document.querySelector(".remote-access-settings-row");
    if (remoteAccessRow) void this.refreshRemoteAccessRow(remoteAccessRow);
    const idleSeconds = Number(payload?.idle_seconds || 0);
    if (!Number.isFinite(idleSeconds) || idleSeconds <= 0) return;
    this.remoteIdleTimeoutMs = Math.max(60000, idleSeconds * 1000);
    this.remoteIdleLastInteractionAt = Date.now();
    window.addEventListener("keydown", this.remoteIdleActivityHandler, { capture: true });
    window.addEventListener("pointerdown", this.remoteIdleActivityHandler, { capture: true });
    window.addEventListener("touchstart", this.remoteIdleActivityHandler, { capture: true, passive: true });
    window.addEventListener("wheel", this.remoteIdleActivityHandler, { capture: true, passive: true });
    document.addEventListener("visibilitychange", this.remoteIdleVisibilityHandler);
    this.scheduleRemoteBrowserIdleTransition();
  }

  async logoutRemoteBrowser(button) {
    button.disabled = true;
    try {
      const response = await fetch("/_remote/logout", { method: "POST" });
      if (!response.ok) throw new Error(`remote logout failed (${response.status})`);
      this.remoteIdleTransitioning = true;
      clearTimeout(this.remoteIdleTimer);
      const loginUrl = new URL("/_remote/login", location.origin);
      loginUrl.searchParams.set("return_to", `${location.pathname}${location.search}${location.hash}`);
      location.replace(loginUrl.href);
    } catch (error) {
      button.disabled = false;
      void uiAlert(error instanceof Error ? error.message : String(error));
    }
  }

  recordRemoteBrowserActivity() {
    if (!this.remoteIdleTimeoutMs || this.remoteIdleTransitioning) return;
    this.remoteIdleLastInteractionAt = Date.now();
    this.scheduleRemoteBrowserIdleTransition();
  }

  handleRemoteBrowserVisibilityChange() {
    if (!this.remoteIdleTimeoutMs || this.remoteIdleTransitioning) return;
    if (document.hidden) {
      this.scheduleRemoteBrowserIdleTransition();
      return;
    }
    // Coming back counts as being here. Parking a deck the moment it was looked at again is what
    // made returning to a phone show "Remote connection paused" instead of the terminals.
    this.recordRemoteBrowserActivity();
  }

  scheduleRemoteBrowserIdleTransition() {
    clearTimeout(this.remoteIdleTimer);
    if (!this.remoteIdleTimeoutMs || this.remoteIdleTransitioning) return;
    const elapsed = Date.now() - this.remoteIdleLastInteractionAt;
    this.remoteIdleTimer = window.setTimeout(() => this.transitionRemoteBrowserToIdle(),
      Math.max(0, this.remoteIdleTimeoutMs - elapsed));
  }

  transitionRemoteBrowserToIdle() {
    if (!this.remoteIdleTimeoutMs || this.remoteIdleTransitioning) return;
    // Only park a deck nobody is looking at. Reading a transcript produces no keys, pointers or
    // wheels, so ten quiet minutes arrived easily on a phone and put "Remote connection paused" in
    // front of someone who was mid-sentence, to be dismissed by hand. A hidden page still parks,
    // which is what releases the relay connection while nobody is there, and the idle page brings
    // the deck back by itself once the page is visible again.
    if (!document.hidden) {
      this.remoteIdleLastInteractionAt = Date.now();
      this.scheduleRemoteBrowserIdleTransition();
      return;
    }
    this.remoteIdleTransitioning = true;
    clearTimeout(this.remoteIdleTimer);
    this.remoteIdleTimer = 0;
    const returnTo = `${location.pathname}${location.search}${location.hash}`;
    const idleUrl = new URL("/_remote/idle", location.origin);
    idleUrl.searchParams.set("return_to", returnTo);
    location.replace(idleUrl.href);
  }

  showInitialLoadingState() {
    const loadingState = this.$("initial-loading-state");
    loadingState.classList.add("loading");
    loadingState.classList.remove("hidden");
    this.$("initial-loading-message").textContent = "loading TermDeck…";
    window.TermdeckLoadingRecovery?.schedule();
  }

  showInitialLoadFailure(message = "unable to load TermDeck — retrying…") {
    const loadingState = this.$("initial-loading-state");
    loadingState.classList.remove("loading", "hidden");
    this.$("initial-loading-message").textContent = message;
    window.TermdeckLoadingRecovery?.show();
  }

  // The last line of defence for an address the deck cannot open: whatever threw during boot, the
  // page must not sit on "loading TermDeck…" forever. It goes to the nearest address that is known
  // to work -- the project root, or the all-projects root when the project itself is the problem.
  // Once only: if that address fails as well, the loading screen's own recovery actions take over
  // rather than the page bouncing between two addresses that both fail.
  recoverFromBrokenAddress(error) {
    console.error("TermDeck could not open this address", error);
    // The project root is the guess whenever the address named a project: the server answers that
    // address with the all-projects root itself when the project does not exist, so there is no need
    // to know here -- and boot may have failed before the project list ever arrived.
    const fallback = this.projectSlug ? `/p/${encodeURIComponent(this.projectSlug)}` : "/";
    const current = `${location.pathname}${location.search}`;
    let alreadyTried = false;
    try {
      alreadyTried = sessionStorage.getItem(ADDRESS_RECOVERY_KEY) === fallback;
      sessionStorage.setItem(ADDRESS_RECOVERY_KEY, fallback);
    } catch { /* private mode: at worst we redirect once more */ }
    if (current === fallback || alreadyTried) {
      this.showInitialLoadFailure("this address could not be opened");
      return;
    }
    location.replace(fallback);
  }

  finishInitialLoadingState() {
    this.initialLoadComplete = true;
    const emptyState = this.$("empty-state");
    emptyState.textContent = "no terminals — press + to open one";
    const session = this.session(this.activeId);
    const view = this.views.get(this.activeId);
    const terminalContentPending = !this.vscodeMode && this.activeFileKey === null && !this.historyOpen &&
      !!session && !!view && (view.awaitingSnapshot || view.replaying || !view.everConnected);
    const transcriptContentPending = this.activeFileKey === null && this.historyOpen && !!session && !this.historyLoaded;
    if (terminalContentPending || transcriptContentPending) {
      const loadingState = this.$("initial-loading-state");
      loadingState.classList.add("loading");
      loadingState.classList.remove("hidden");
      this.$("initial-loading-message").textContent = transcriptContentPending ? "loading transcript…" : "loading terminal session…";
      window.TermdeckLoadingRecovery?.schedule();
      return;
    }
    this.finishInitialPageContentLoading();
  }

  initializeEventlyDemoPresentation() {
    const params = new URLSearchParams(location.search);
    if (!(this.projectSlug === "evently-demo" || this.projectSlug === "evently-python-demo") || params.get("demo") !== "evently") return;
    document.body.classList.add("evently-demo-presentation");
    if (this.$("evently-demo-feature-banner")) return;
    const banner = document.createElement("div");
    banner.id = "evently-demo-feature-banner";
    banner.innerHTML = '<span id="evently-demo-caption"></span>';
    document.body.append(banner);
    this.updateEventlyDemoFeatureBanner();
  }

  updateEventlyDemoFeatureBanner() {
    if (!document.body.classList.contains("evently-demo-presentation")) return;
    const caption = this.$("evently-demo-caption");
    if (!caption) return;
    const session = this.session(this.activeId);
    const groupName = this.terminalGroupNameForSession(this.activeId) || "Evently workspace";
    const settingsOpen = !this.$("settings-popover")?.classList.contains("hidden");
    const themeListOpen = settingsOpen && !!this.$("settings-popover")?.querySelector(".settings-theme-row.expanded");
    const activityEntries = this.activityDotEntries(this.sessionActivityById.get(this.activeId));
    let feature = "Persistent terminal workspace";
    if (settingsOpen) feature = themeListOpen ? `Theme gallery: ${this.themeLabel()}` : "Remote access: Google relay or local Wi-Fi";
    else if (this.settings.notebook_open) feature = "Notes: save context for follow-up work";
    else if (this.sideView === "git") feature = "Git history, blame, and changed-file review";
    else if (this.sideView === "search") feature = "Search across files and agents";
    else if (this.activeFileKey !== null) feature = "File editing, history, and usages";
    else if (this.historyOpen) feature = "Transcript and cross-agent review";
    else if (activityEntries.length) feature = `Background activity: ${activityEntries.map((entry) => entry.label).join(" · ")}`;
    caption.textContent = `Caption: ${feature} · ${groupName} · ${session?.title || "Select a feature terminal"}`;
  }

  finishInitialPageContentLoading(sessionId = this.activeId) {
    if (sessionId !== this.activeId) return;
    if (this.activeFileKey === null && this.historyOpen && !this.historyLoaded) return;
    const firstSuccessfulLoad = !this.initialPageContentReady;
    this.initialPageContentReady = true;
    const loadingState = this.$("initial-loading-state");
    loadingState.classList.remove("loading");
    loadingState.classList.add("hidden");
    window.TermdeckLoadingRecovery?.finish();
    if (firstSuccessfulLoad) this.collapseMobileSidebarAfterSelection();
  }

  applySessionStatus(message) {
    const session = this.session(message.session_id);
    if (!session) return;
    // Keeps the "watched here" stamp fresh (throttled) so a sibling tab knows the session the user
    // is sitting on, however long they sit there.
    this.markWatchedSession();
    const previousPresentation = this.titlePresentation(session);
    const previousAgentSessionId = session.agent_session_id;
    const previousAgentKind = session.agent_kind;
    const previousDescription = String(session.description || "");
    const previousExitCode = session.exit_code;
    const previousRunning = !!session.running;
    const previousDormant = !!session.dormant;
    const previousModel = this.sessionModelById.get(session.session_id) || "";
    const previousNeedsAttention = this.attentionServerStates.has(session.session_id)
      ? this.attentionServerStates.get(session.session_id) === true : session.needs_attention === true;
    if (Object.prototype.hasOwnProperty.call(message, "title") && message.title) session.title = message.title;
    if (Object.prototype.hasOwnProperty.call(message, SESSION_METADATA_FIELDS.description)) {
      session.description = String(message[SESSION_METADATA_FIELDS.description] || "");
    }
    if (Object.prototype.hasOwnProperty.call(message, "title_user_set")) session.title_user_set = !!message.title_user_set;
    if (Object.prototype.hasOwnProperty.call(message, "cli_title") && message.cli_title) session.cli_title = message.cli_title;
    if (Object.prototype.hasOwnProperty.call(message, "agent_session_id")) session.agent_session_id = message.agent_session_id;
    if (Object.prototype.hasOwnProperty.call(message, "agent_kind")) session.agent_kind = message.agent_kind;
    let activityDetailChanged = false;
    if (Object.prototype.hasOwnProperty.call(message, "activity")) {
      const previousActivity = this.sessionActivityById.get(session.session_id) || null;
      activityDetailChanged = JSON.stringify(previousActivity) !== JSON.stringify(message.activity || null);
      this.sessionActivityById.set(session.session_id, message.activity || null);
    }
    if (Object.prototype.hasOwnProperty.call(message, "last_activity_at")) {
      session.last_activity_at = message.last_activity_at;
      const activity = Number(message.last_activity_at || 0);
      if (activity > 0) this.touchSessionActivity(session.session_id, activity > 1e12 ? activity : activity * 1000);
    }
    if (Object.prototype.hasOwnProperty.call(message, "processing")) session.processing = !!message.processing;
    if (Object.prototype.hasOwnProperty.call(message, "last_completed_at")) session.last_completed_at = message.last_completed_at;
    if (Object.prototype.hasOwnProperty.call(message, "processing_since")) {
      session.processing_since = message.processing_since;
      const processingSince = Number(message.processing_since);
      if (processingSince > 0 && !this.processingStates.get(session.session_id) &&
          !this.historyPendingProcessing.has(session.session_id)) {
        this.processingSince.set(session.session_id, processingSince * 1000);
      }
      else if (!message.processing) this.processingSince.delete(session.session_id);
    }
    if (Object.prototype.hasOwnProperty.call(message, "running")) session.running = !!message.running;
    if (Object.prototype.hasOwnProperty.call(message, "exit_code")) session.exit_code = message.exit_code;
    if (Object.prototype.hasOwnProperty.call(message, "dormant")) session.dormant = !!message.dormant;
    if (Object.prototype.hasOwnProperty.call(message, "needs_attention")) {
      session.needs_attention = !!message.needs_attention;
      this.attentionServerStates.set(session.session_id, session.needs_attention);
      if (!session.needs_attention) {
        this.clearSessionAttention(session.session_id);
        if (previousNeedsAttention) {
          const view = this.views.get(session.session_id);
          if (view) view.attentionScreenDetectionSuppressed = true;
        }
      }
    }
    this.cacheSessionModel(session);
    const spinning = !session.dormant && session.processing === true;
    const presentation = this.titlePresentation(session);
    const processingChanged = this.processingStates.get(session.session_id) !== spinning;
    const displayedTitleChanged = previousPresentation.text !== presentation.text;
    const modelChanged = previousModel !== (this.sessionModelById.get(session.session_id) || "");
    const rowStateChanged = displayedTitleChanged || processingChanged || previousAgentKind !== session.agent_kind ||
      previousExitCode !== session.exit_code || previousRunning !== !!session.running || previousDormant !== !!session.dormant ||
      previousNeedsAttention !== !!session.needs_attention || previousDescription !== String(session.description || "");
    if (displayedTitleChanged) {
      this.postVscodeNativeSession(session, session.session_id === this.activeId ? !this.historyOpen : undefined);
    }
    if (processingChanged || (spinning && this.historyPendingProcessing.has(session.session_id))) {
      this.updateProcessingState(session.session_id, spinning);
    }
    this.noteCompletionStamp(session, spinning);
    if (activityDetailChanged) {
      this.updateSessionActivityDots(session.session_id);
      this.updateEventlyDemoFeatureBanner();
    }
    // A finished turn is when the transcript's newest usage report changes.
    if (processingChanged && !spinning && session.session_id === this.activeId) {
      void this.refreshSessionUsage(session.session_id);
    }
    // Desktop notifications live HERE, in the page, because macOS refuses osascript
    // notifications from the launchd-run server outright ("not allowed for this application");
    // the browser has a real permission prompt and follows the user to every machine.
    if (spinning && !this.agentRunStartedAt.has(session.session_id)) {
      this.agentRunStartedAt.set(session.session_id, Date.now());
    } else if (!spinning && this.agentRunStartedAt.has(session.session_id)) {
      const ranForMs = Date.now() - this.agentRunStartedAt.get(session.session_id);
      this.agentRunStartedAt.delete(session.session_id);
      if (processingChanged && ranForMs >= 5000 && this.settings.notify_agent_idle !== false) {
        this.notifyAgentEvent(session, "finished");
      }
    }
    if (session.needs_attention && !previousNeedsAttention) {
      this.triggerSessionAttention(session.session_id);
      if (this.settings.notify_attention !== false) this.notifyAgentEvent(session, "needs your attention");
    } else if (previousExitCode == null && session.exit_code != null && !session.dormant && session.exit_code !== 0) {
      this.triggerSessionAttention(session.session_id);
    }
    if (rowStateChanged) this.updateSessionRows(session.session_id);
    if (session.session_id === this.activeId) {
      if (displayedTitleChanged || previousAgentKind !== session.agent_kind) this.syncMobileSidebarIdentity(session);
      if (this.historyOpen && previousAgentSessionId !== session.agent_session_id) {
        this.connectHistoryStream(session.session_id, { fresh: true });
      }
      if (rowStateChanged || modelChanged) this.renderTopbar();
    }
  }

  titlePresentation(s) {
    const title = this.effectiveTitle(s);
    const status = title.match(TITLE_STATUS_RE);
    const processing = s && this.processingStates.has(s.session_id)
      ? this.processingStates.get(s.session_id) === true
      : s?.processing === true;
    return { text: status ? title.slice(status[0].length) : title, spinning: processing };
  }

  updateSessionSpinner(id, spinning) {
    const spinner = this.sessionSpinnerEls.get(id);
    if (spinner) spinner.classList.toggle("on", spinning);
    this.updateSessionTextStatus(id, spinning);
  }

  // One entry per background-activity kind reported by AgentCli.activity_detail — "main"
  // is the spinner's job and stays out. Keys are generic on purpose: a future
  // {"background_jobs": 2} needs no client change to get its own dot.
  activityDotEntries(activity) {
    if (!activity) return [];
    const entries = [];
    for (const [key, value] of Object.entries(activity)) {
      if (key === "main") continue;
      const count = Number(value);
      if (!(count > 0)) continue;
      const noun = key.replace(/_/g, " ");
      entries.push({ key, count, label: `${count} ${count === 1 ? noun.replace(/s$/, "") : noun} running` });
    }
    return entries;
  }

  updateSessionActivityDots(id) {
    const host = this.sessionActivityEls.get(id);
    if (host) host.closest(".session-item")?.classList.toggle("has-activity", this.renderActivityDots(host, id));
    if (id === this.activeId) this.renderActivityDots(this.$("history-thinking-activity"), id);
  }

  // The tab's activity chips, also shown in the transcript's thinking bar. True when there are any.
  renderActivityDots(host, id) {
    if (!host) return false;
    const entries = this.activityDotEntries(this.sessionActivityById.get(id));
    const signature = JSON.stringify(entries);
    if (host.dataset.signature === signature) return entries.length > 0;
    host.dataset.signature = signature;
    host.replaceChildren(...entries.map((entry) => {
      const chip = document.createElement("span");
      chip.className = `session-activity-chip activity-${entry.key}`;
      chip.title = entry.label;
      const count = document.createElement("span");
      count.className = "session-activity-count";
      count.textContent = String(entry.count);
      const dot = document.createElement("span");
      dot.className = "session-activity-dot";
      chip.append(count, dot);
      return chip;
    }));
    return entries.length > 0;
  }

  updateSessionDraftPen(sessionId) {
    const pen = this.sessionDraftPenEls.get(sessionId);
    if (!pen) return;
    const view = this.sessionInteractionState(sessionId, false);
    const terminalInput = (view?.promptDraft || "").trim();
    const composerDraft = this.markdownPromptDraftForSession(sessionId).trim();
    pen.classList.toggle("hidden", !terminalInput && !composerDraft);
    pen.title = terminalInput && composerDraft ? "Unsent composer draft and unsubmitted terminal input — click to open"
      : composerDraft ? "Unsent composer draft — click to open"
      : terminalInput ? "Unsubmitted terminal input" : "";
  }

  revealSessionDraft(sessionId) {
    this.activate(sessionId);
    // Terminal-only input lives in the terminal view: opening the transcript over it would hide the
    // very thing the pen points at behind an empty composer. Only switch modes for a composer draft.
    if (!this.markdownPromptDraftForSession(sessionId).trim()) return;
    if (!this.sessionSupportsTranscript(this.session(sessionId))) return;
    this.setHistoryMode(true);
    if (this.historyOpen) this.$("history-prompt")?.focus();
  }

  updateSessionTextStatus(id, spinning = !!this.processingStates.get(id)) {
    const title = this.sessionTitleEls.get(id);
    if (!title) return;
    // The wave is the TEXT-mode stand-in for the spinning icon, and stays that way: running both at once
    // was tried and the sweep collided with the tab text rather than reading as one signal.
    const textOnly = this.usesTextTerminalStatus(this.session(id)?.agent_kind);
    const working = textOnly && !!spinning;
    title.classList.toggle("session-title-working", working);
    // Attention runs the title wave whatever the icon setting says. Working state and icon mode are
    // alternatives -- the spinning icon stands in for the wave -- but a question is worth both: the
    // icon's ring catches the eye, the wave over the name says which session wants you.
    title.classList.toggle("session-title-attention", this.attentionSessions.has(id));
    title.classList.toggle("session-title-unread", !this.vscodeMode && !working && this.unreadSessions.has(id));
    const session = this.session(id);
    if (!this.vscodeMode && session && !working) title.style.color = this.terminalAgeColor(session);
    else title.style.removeProperty("color");
  }

  setSessionTitleText(title, text) {
    const value = String(text || "");
    // A name wider than the sidebar is cut off at an ellipsis, and resting on it is the only way to
    // read the rest of it.
    title.title = value;
    const row = title.closest(".session-item");
    const base = document.createElement("span");
    base.className = "session-title-base";
    if (row?.classList.contains("terminal-search-match") && this.terminalSearchText.trim()) {
      this.appendTerminalSearchHighlightedText(base, value, this.terminalSearchText);
    } else {
      base.textContent = value;
    }
    const waveWindow = document.createElement("span");
    waveWindow.className = "session-title-wave-window";
    waveWindow.setAttribute("aria-hidden", "true");
    const waveText = document.createElement("span");
    waveText.className = "session-title-wave-text";
    waveText.dataset.waveText = value;
    waveWindow.appendChild(waveText);
    title.replaceChildren(base, waveWindow);
  }

  terminalIconAgentKind(agentKind) {
    const kind = String(agentKind || "none").toLowerCase();
    return this.agentSpecs[kind] ? kind : "none";
  }

  terminalIconEnabledForAgent(agentKind) {
    const kind = this.terminalIconAgentKind(agentKind);
    const states = this.settings.terminal_icon_agents;
    if (states && typeof states === "object" && Object.prototype.hasOwnProperty.call(states, kind)) return !!states[kind];
    return !!this.settings.show_terminal_icons;
  }

  setTerminalIconEnabledForAgent(agentKind, enabled) {
    const kind = this.terminalIconAgentKind(agentKind);
    this.settings.terminal_icon_agents = { ...(this.settings.terminal_icon_agents || {}), [kind]: !!enabled };
  }

  usesTextTerminalStatus(agentKind) {
    return !this.vscodeMode && !this.terminalIconEnabledForAgent(agentKind);
  }

  updateUnreadIndicator(id) {
    const dot = this.sessionStatusEls.get(id);
    if (dot) {
      dot.classList.toggle("processing", !!this.processingStates.get(id));
      dot.classList.toggle("unread", this.unreadSessions.has(id) && !this.processingStates.get(id));
      dot.classList.toggle("attention", this.attentionSessions.has(id));
    }
    this.updateSessionTextStatus(id);
    this.updateTerminalGroupStatus(id);
    this.updateTerminalIconState(id);
  }

  updateTerminalGroupStatus(sessionId) {
    const groupId = this.getProjectState().session_groups?.[sessionId];
    if (!groupId) return;
    const label = this.$("session-list")?.querySelector(
      `[data-group-id="${CSS.escape(groupId)}"] > .terminal-group-label`);
    if (!label) return;
    const memberIds = this.groupSessionIds(groupId);
    const working = memberIds.some((id) => this.processingStates.get(id));
    const attentionCount = memberIds.filter((id) => this.processingStates.get(id) ||
      this.unreadSessions.has(id) || this.attentionSessions.has(id)).length;
    label.classList.remove("group-working", "group-unread");
    const attentionNumber = label.querySelector(".group-unread-count");
    if (attentionNumber) {
      attentionNumber.textContent = attentionCount ? String(attentionCount) : "";
      attentionNumber.title = attentionCount
        ? `${attentionCount} terminal${attentionCount === 1 ? "" : "s"} working, unread, or waiting on you` : "";
    }
    const name = label.querySelector(".terminal-group-name");
    if (name && !this.vscodeMode) {
      const members = memberIds.map((id) => this.session(id)).filter(Boolean);
      name.style.color = this.terminalGroupAgeColor(members);
    }
    const suffix = [working ? "working" : "", attentionCount ? `${attentionCount} active or unread` : ""]
      .filter(Boolean).join(" · ");
    // The name stays at the front of it: this runs whenever a member changes, and without it the
    // hover would lose the name of a group whose own label is too wide to read.
    label.title = `${name?.textContent || ""}\nClick to collapse/expand · right-click for group actions` +
      ` · drop terminals here${suffix ? ` · ${suffix}` : ""}`;
  }

  setSessionUnread(id, unread) {
    this.setSessionsUnread([id], unread);
  }

  // Coming back to the page is reading the terminal that is already on screen. Unread was cleared only
  // when the selection MOVED, so a session that finished a turn while its own tab sat in the background
  // kept the badge for good: returning to that tab selects nothing new, and neither does leaving it.
  // Unread has been driven by watching a session go working→idle. A page that was not listening at
  // that moment -- status socket reconnecting, phone asleep, tab suspended -- never sees the pair of
  // edges and never marks anything, while a sibling page that was listening does: the same finished
  // turn showed unread on one device and idle on another. The server stamps when each turn ended;
  // a stamp newer than the last one this page accounted for is a completion it missed. The first
  // stamp a page sees is its baseline, so a page that loads after a turn ended does not report it.
  noteCompletionStamp(session, spinning) {
    const id = session?.session_id;
    if (!id) return;
    const completedAt = Number(session.last_completed_at || 0);
    const seen = this.completionSeenAt.get(id);
    this.completionSeenAt.set(id, completedAt);
    if (seen === undefined || completedAt <= seen || spinning || this.unreadSessions.has(id)) return;
    if (id === this.activeId && !document.hidden && document.hasFocus()) return;
    this.unreadSessions.add(id);
    this.updateUnreadIndicator(id);
    this.persistUnreadSessionDelta([id], true);
  }

  markActiveSessionRead() {
    const id = this.activeId;
    // hasFocus as well as visible, and the same pair noteCompletionStamp uses to decide that a finished
    // turn was watched. A window sitting behind another app is visible but nobody is reading it, and
    // clearing the badge there would take it away before it had been seen.
    if (document.hidden || !document.hasFocus() || !id || !this.session(id)) return;
    if (!this.processingStates.get(id)) this.viewedCompletedSessions.add(id);
    // A manual mark is a reminder, not a sighting: merely looking at the tab (or the state
    // echo of the mark itself) must not clear it. It clears when the session is switched
    // into, typed in, or explicitly marked read.
    if (this.unreadManualHolds.has(id)) return;
    if (!this.unreadSessions.delete(id)) return;
    this.updateUnreadIndicator(id);
    this.persistUnreadSessionDelta([id], false);
  }

  setSessionsUnread(sessionIds, unread) {
    const ids = [...new Set(sessionIds)].filter((id) => !!this.session(id));
    if (!ids.length) return;
    for (const id of ids) {
      if (unread) {
        this.unreadSessions.add(id);
        this.unreadManualHolds.add(id);
        this.viewedCompletedSessions.delete(id);
      } else {
        this.unreadSessions.delete(id);
        this.unreadManualHolds.delete(id);
        if (!this.processingStates.get(id)) this.viewedCompletedSessions.add(id);
      }
      this.updateUnreadIndicator(id);
    }
    this.persistUnreadSessionDelta(ids, unread);
  }

  markTerminalGroupUnread(groupId) {
    const sessionGroups = this.getProjectState().session_groups || {};
    const ids = this.sessions
      .filter((session) => sessionGroups[session.session_id] === groupId)
      .map((session) => session.session_id);
    this.setSessionsUnread(ids, true);
  }

  updateTerminalIconState(id) {
    if (this.vscodeMode) return;
    const title = this.sessionTitleEls.get(id);
    const icon = title?.closest(".session-item")?.querySelector(".terminal-type-icon");
    const session = this.session(id);
    if (!icon || !session) return;
    const enabled = this.terminalIconEnabledForAgent(session.agent_kind);
    const visible = enabled;
    icon.classList.toggle("on", visible);
    icon.closest(".session-item")?.classList.toggle("terminal-icons-hidden", !visible);
    const active = visible && (!!this.processingStates.get(id) || this.unreadSessions.has(id));
    icon.classList.toggle("terminal-status-active", active);
    icon.classList.remove("terminal-status-exited");
  }

  triggerSessionAttention(id) {
    const session = this.session(id);
    if (!session) return;
    this.attentionSessions.add(id);
    clearTimeout(this.attentionTimers.get(id));
    this.attentionTimers.delete(id);
    if (!session.needs_attention) {
      this.attentionTimers.set(id, setTimeout(() => this.clearSessionAttention(id), TERMINAL_ATTENTION_ANIMATION_MS));
    }
    this.updateUnreadIndicator(id);
    this.updateAttentionBell();
  }

  clearSessionAttention(id) {
    clearTimeout(this.attentionTimers.get(id));
    this.attentionTimers.delete(id);
    if (!this.attentionSessions.delete(id)) return;
    this.updateUnreadIndicator(id);
    this.updateAttentionBell();
  }

  sessionNeedsAttention(id) {
    if (this.attentionServerStates.has(id)) return this.attentionServerStates.get(id) === true;
    return this.session(id)?.needs_attention === true || this.attentionSessions.has(id);
  }

  attentionSessionIds() {
    return this.sessions.filter((s) => s &&
      (s.needs_attention === true || this.attentionSessions.has(s.session_id))).map((s) => s.session_id);
  }

  placeAttentionBell() {
    const button = this.$("attention-bell-btn");
    const worktreeRow = this.$("worktree-header-row");
    const projectRow = this.$("project-header-row");
    if (!button || !worktreeRow || !projectRow) return;
    // Home is the worktree row's right end, clear of row 1; views without a worktree
    // row (all-projects, worktree-less, vscode) fall back to row 1 after the + button.
    const home = worktreeRow.classList.contains("hidden") ? projectRow : worktreeRow;
    if (button.parentElement !== home) home.appendChild(button);
  }

  updateAttentionBell() {
    this.placeAttentionBell();
    const ids = this.attentionSessionIds();
    const signature = ids.join(",");
    if (signature === this.attentionBellSignature) return;
    this.attentionBellSignature = signature;
    const button = this.$("attention-bell-btn");
    if (!button) return;
    button.classList.toggle("hidden", ids.length === 0);
    const count = this.$("attention-bell-count");
    if (count) count.textContent = ids.length ? String(ids.length) : "";
    const label = !ids.length ? "No terminal needs attention"
      : ids.length === 1 ? "1 terminal needs attention — open it"
      : `${ids.length} terminals need attention — open the next one`;
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  openNextAttentionSession() {
    const wanted = new Set(this.attentionSessionIds());
    if (!wanted.size) return;
    const ordered = this.sidebarSessionIdsInRenderOrder().filter((id) => wanted.has(id));
    // Render order can lag the data (a filtered list or a non-terminal side view), so fall
    // back to session order rather than dead-ending while the count says otherwise.
    const queue = ordered.length ? ordered : this.attentionSessionIds();
    const next = queue[(queue.indexOf(this.activeId) + 1) % queue.length];
    this.activate(next, { reveal: true });
  }

  // Drop the badge without answering the prompt: the terminal still wants a human eventually, so it
  // stays unread rather than going quiet entirely.
  async ignoreSessionsAttention(sessionIds) {
    const ids = [...new Set(sessionIds)].filter((id) => this.sessionNeedsAttention(id));
    if (!ids.length) return;
    for (const id of ids) {
      this.clearSessionAttention(id);
      this.attentionServerStates.set(id, false);
      const session = this.session(id);
      if (session) session.needs_attention = false;
    }
    this.setSessionsUnread(ids, true);
    for (const id of ids) this.updateSessionRows(id);
    await Promise.all(ids.map((id) =>
      fetch(`/api/sessions/${encodeURIComponent(id)}/attention`, { method: "POST" }).catch(() => null)));
    this.updateAttentionBell();
  }

  updateProcessingState(id, spinning) {
    const session = this.session(id);
    const dormant = !!session?.dormant;
    spinning = spinning && !dormant;
    const previous = this.processingStates.get(id);
    const pendingSince = this.historyPendingProcessing.get(id);
    if (spinning && previous !== true) {
      this.processingSince.set(id, pendingSince || this.processingSince.get(id) || Date.now());
    }
    if (spinning) this.historyPendingProcessing.delete(id);
    if (spinning) this.viewedCompletedSessions.delete(id);
    if (spinning && previous !== true && !this.processingSince.has(id)) this.processingSince.set(id, Date.now());
    if (!spinning) this.processingSince.delete(id);
    this.processingStates.set(id, spinning);
    this.updateSessionSpinner(id, spinning);
    this.updateUnreadIndicator(id);
    this.updateHistoryThinkingIndicator();
    this.renderHistoryMeta();
    const queuedPromptDispatched = !spinning && this.dispatchNextMarkdownPrompt(this.sessionInteractionState(id, false));
    const completed = !dormant && previous === true && !spinning && !queuedPromptDispatched;
    const userIsViewingSession = id === this.activeId && !document.hidden && document.hasFocus();
    if (completed && !userIsViewingSession && !this.viewedCompletedSessions.has(id) && !this.unreadSessions.has(id)) {
      this.unreadSessions.add(id);
      // After the set, not before: the indicator was refreshed further up, while the session was still
      // marked read, so the badge waited for whatever redrew the list next.
      this.updateUnreadIndicator(id);
      this.persistUnreadSessionDelta([id], true);
    }
  }

  markdownPromptQueueForSession(sessionId) {
    const queues = this.settings.md_prompt_queues && typeof this.settings.md_prompt_queues === "object"
      ? this.settings.md_prompt_queues : {};
    const saved = Array.isArray(queues[sessionId]) ? queues[sessionId] : [];
    return saved.map((text) => ({ text: String(text || "") })).filter((item) => item.text.trim());
  }

  ensureTranscriptSessionState(sessionId) {
    const terminalView = this.views.get(sessionId);
    if (terminalView) return terminalView;
    const existing = this.transcriptSessionStates.get(sessionId);
    if (existing) return existing;
    const state = {
      sessionId, closed: false, markdownPromptDraft: this.markdownPromptDraftForSession(sessionId),
      promptQueue: this.markdownPromptQueueForSession(sessionId), promptQueueEditIndex: null,
      promptQueueDispatching: false, promptQueueHold: false, promptQueueCollapsed: false,
      promptApiSubmitting: false, promptApiInterrupting: false, promptSubmitting: false, promptSubmitEntered: false,
      promptSubmitTimer: 0, promptEditing: false, promptEditVersion: 0, promptSubmitVersion: -1,
      promptDraft: this.session(sessionId)?.draft || "",
      promptDraftRevision: this.session(sessionId)?.draft_revision || 0,
    };
    this.transcriptSessionStates.set(sessionId, state);
    return state;
  }

  sessionInteractionState(sessionId, create = true) {
    return this.views.get(sessionId) || this.transcriptSessionStates.get(sessionId) ||
      (create ? this.ensureTranscriptSessionState(sessionId) : null);
  }

  adoptTranscriptSessionState(view) {
    const state = this.transcriptSessionStates.get(view.sessionId);
    if (!state) return view;
    for (const key of ["markdownPromptDraft", "promptQueue", "promptQueueEditIndex", "promptQueueDispatching",
      "promptQueueHold", "promptQueueCollapsed", "promptApiSubmitting", "promptSubmitting",
      "promptApiInterrupting", "promptSubmitEntered", "promptSubmitTimer", "promptEditing", "promptEditVersion", "promptSubmitVersion",
      "promptDraft", "promptDraftRevision"]) {
      if (Object.hasOwn(state, key)) view[key] = state[key];
    }
    this.transcriptSessionStates.delete(view.sessionId);
    return view;
  }

  markdownPromptDraftForSession(sessionId) {
    const localDraft = this.localTranscriptDraft(sessionId);
    if (localDraft !== null) return localDraft;
    const drafts = this.settings.md_prompt_drafts && typeof this.settings.md_prompt_drafts === "object"
      ? this.settings.md_prompt_drafts : {};
    return String(drafts[sessionId] || "");
  }

  transcriptDraftLocalStorageKey(sessionId) {
    return `${TRANSCRIPT_DRAFT_LOCAL_PREFIX}.${encodeURIComponent(this.projectStateKey())}.${encodeURIComponent(sessionId)}`;
  }

  localTranscriptDraft(sessionId) {
    try {
      const value = localStorage.getItem(this.transcriptDraftLocalStorageKey(sessionId));
      return value === null ? null : String(value).slice(0, 20000);
    } catch (_error) {
      return null;
    }
  }

  persistLocalTranscriptDraft(sessionId, text) {
    try {
      const key = this.transcriptDraftLocalStorageKey(sessionId);
      if (text) localStorage.setItem(key, text);
      else localStorage.removeItem(key);
    } catch (_error) {
    }
  }

  persistMarkdownPromptDraft(view, text = view?.markdownPromptDraft || "", options = {}) {
    if (!view) return;
    const drafts = this.settings.md_prompt_drafts && typeof this.settings.md_prompt_drafts === "object"
      ? this.settings.md_prompt_drafts : {};
    const nextDrafts = { ...drafts };
    const normalized = String(text || "").slice(0, 20000);
    this.persistLocalTranscriptDraft(view.sessionId, normalized);
    if (normalized) nextDrafts[view.sessionId] = normalized;
    else delete nextDrafts[view.sessionId];
    this.settings.md_prompt_drafts = nextDrafts;
    view.markdownPromptDraft = normalized;
    if (options.immediate) this.saveSettingsImmediately();
    else this.saveSettings();
    this.updateSessionDraftPen(view.sessionId);
  }

  persistMarkdownPromptQueue(view) {
    if (!view) return;
    const queues = this.settings.md_prompt_queues && typeof this.settings.md_prompt_queues === "object"
      ? this.settings.md_prompt_queues : {};
    const nextQueues = { ...queues };
    const texts = (view.promptQueue || []).map((item) => String(item.draftText ?? item.text ?? "")).filter((text) => text.trim());
    if (texts.length) nextQueues[view.sessionId] = texts;
    else delete nextQueues[view.sessionId];
    this.settings.md_prompt_queues = nextQueues;
    this.saveSettingsImmediately();
  }

  dispatchNextMarkdownPrompt(view) {
    if (!view || view.closed || view.promptQueueHold || view.promptQueueDispatching || !view.promptQueue.length ||
        this.processingStates.get(view.sessionId) || this.historyPendingProcessing.has(view.sessionId)) return false;
    const item = view.promptQueue[0];
    const text = String(item?.draftText ?? item?.text ?? "");
    if (!text.trim()) {
      view.promptQueue.shift();
      this.persistMarkdownPromptQueue(view);
      this.renderHistoryQueue(view);
      return this.dispatchNextMarkdownPrompt(view);
    }
    view.promptQueueDispatching = true;
    this.renderHistoryQueue(view);
    void this.submitHistoryPromptViaApi(view, text, { fromQueue: true }).then((sent) => {
      if (sent) this.acknowledgeSubmittedMarkdownQueueItem(view, item, text);
    }).finally(() => {
      view.promptQueueDispatching = false;
      this.persistMarkdownPromptQueue(view);
      this.renderHistoryQueue(view);
    });
    return true;
  }

  acknowledgeSubmittedMarkdownQueueItem(view, item, text) {
    if (!view) return;
    const comparisonText = this.historyPromptComparisonText(text);
    let itemIndex = view.promptQueue.indexOf(item);
    if (itemIndex < 0) itemIndex = view.promptQueue.findIndex((candidate) =>
      this.historyPromptComparisonText(candidate?.draftText ?? candidate?.text ?? "") === comparisonText);
    if (itemIndex >= 0) view.promptQueue.splice(itemIndex, 1);
    const prompt = this.historyOpen && this.activeId === view.sessionId ? this.$("history-prompt") : null;
    const savedDraftMatches = this.historyPromptComparisonText(view.markdownPromptDraft) === comparisonText;
    const visibleDraftMatches = prompt && this.historyPromptComparisonText(prompt.value) === comparisonText;
    if (comparisonText && (savedDraftMatches || visibleDraftMatches)) {
      this.persistMarkdownPromptDraft(view, "", { immediate: true });
      if (prompt) this.showPromptDraft(view);
    }
    view.promptQueueEditIndex = null;
    view.promptQueueHold = false;
    this.persistMarkdownPromptQueue(view);
    this.renderHistoryQueue(view);
  }

  session(id) {
    return this.sessions.find((s) => s.session_id === id) || null;
  }

  sessionOrClosed(id) {
    return this.session(id) || this.closedSessions.find((s) => s.session_id === id) || null;
  }

  sessionListSignatureFor(sessions = this.sessions) {
    // Parentage is part of the shape of the list, not just of a row: filing a terminal under another
    // moves it out of the list and into that terminal's group. Keyed on ids alone, the signature did
    // not change when a terminal was filed, the list was not redrawn, and the move only appeared after
    // something else forced a full render.
    return sessions.map((s) => `${s.session_id}:${s.spawned_by_session_id || ""}`).join("|");
  }

  // onlySessionId scopes the DOM writes below to a single row. A status-websocket message already knows
  // exactly which session changed (applySessionStatus targets that row directly for title/processing);
  // calling this unscoped on every message meant one processing session's spinner-frame update rewrote
  // all N rows' className/text/icon state on every frame, and that ran per status message -- with several
  // sessions processing simultaneously this measured as the dominant, sustained cost of the whole page,
  // independent of how many terminal views were open. The unscoped 30s full-refresh caller is unaffected.
  updateSessionRows(onlySessionId = null) {
    const targets = onlySessionId ? this.sessions.filter((s) => s.session_id === onlySessionId) : this.sessions;
    for (const s of targets) {
      const presentation = this.titlePresentation(s);
      const title = this.sessionTitleEls.get(s.session_id);
      const description = this.sessionDescriptionEls.get(s.session_id);
      if (title) this.setSessionTitleText(title, presentation.text,
        this.usesTextTerminalStatus(s.agent_kind) && presentation.spinning);
      if (description) {
        description.textContent = String(s.description || "");
        description.title = description.textContent;
        description.classList.toggle("hidden", !description.textContent);
      }
      const dot = this.sessionStatusEls.get(s.session_id);
      if (dot) {
        dot.className = "status-dot" +
          (presentation.spinning ? " processing" : this.unreadSessions.has(s.session_id) ? " unread" : "") +
          (this.attentionSessions.has(s.session_id) ? " attention" : "");
      }
      const spinner = this.sessionSpinnerEls.get(s.session_id);
      if (spinner) spinner.classList.toggle("on", presentation.spinning);
      this.updateSessionTextStatus(s.session_id, presentation.spinning);
      this.updateSessionActivityDots(s.session_id);
      if (title) {
        const item = title.closest(".session-item");
        if (item) {
          item.classList.toggle("active", s.session_id === this.activeId && this.activeFileKey === null);
          this.updateTerminalIconState(s.session_id);
        }
      }
    }
    this.updateWorktreeSectionSummaries();
  }

  updateWorktreeSectionSummaries() {
    if (this.worktreeId !== ALL_WORKTREES_ID) return;
    for (const worktree of this.availableWorktreeSections()) {
      const sessions = this.sessionsForWorktree(String(worktree.id));
      const closed = this.closedSessions.filter((session) => this.worktreeIdForSession(session) === String(worktree.id));
      const activeCount = sessions.filter((session) => this.processingStates.get(session.session_id) ||
        this.unreadSessions.has(session.session_id)).length;
      const count = this.$("session-list")?.querySelector(`[data-worktree-id="${CSS.escape(String(worktree.id))}"] .worktree-section-count`);
      if (!count) continue;
      count.textContent = `${sessions.length} terminal${sessions.length === 1 ? "" : "s"}${closed.length ? ` · ${closed.length} closed` : ""}`;
      if (activeCount) count.textContent += ` · ${activeCount} active/unread`;
    }
  }

  effectiveTitle(s) {
    if (!s.title_user_set) return s.cli_title || s.title;
    const spinner = s.cli_title && /^([⠀-⣿○-◗⠁-⣿⏳⚡✳]+\s*)/.exec(s.cli_title);
    return spinner ? spinner[1] + s.title : s.title;
  }

  applySessionOrder(sessions) {
    const state = this.getProjectState();
    const order = state.session_order || [];
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...sessions].sort((a, b) =>
      (rank.has(a.session_id) ? rank.get(a.session_id) : 1e9) - (rank.has(b.session_id) ? rank.get(b.session_id) : 1e9));
  }

  makeDraggable(item, type, key, onReorder) {
    item.draggable = true;
    item.ondragstart = (e) => {
      this.dragItem = { type, key };
      this.clearDragGroupingTimer();
      item.classList.add("dragging-tab");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", key);
    };
    item.ondragover = (e) => {
      if (this.dragItem && this.dragItem.type === type && this.dragItem.key !== key) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const isSessionDrop = type === "session";
        if (isSessionDrop && this.dragGroupTargetKey === key) {
          item.classList.remove("drop-before", "drop-after");
          item.classList.add("group-drop-target");
          return;
        }
        const rect = item.getBoundingClientRect();
        if (!isSessionDrop) {
          this.clearDragLandingIndicator();
          item.classList.add(e.clientY >= rect.top + rect.height / 2 ? "drop-after" : "drop-before");
          return;
        }
        if (this.dragGroupHoverKey !== key) {
          this.clearDragLandingIndicator();
          item.classList.add(e.clientY >= rect.top + rect.height / 2 ? "drop-after" : "drop-before");
          this.dragGroupHoverKey = key;
          const draggedId = this.dragItem.key;
          this.dragGroupTimer = window.setTimeout(() => {
            if (this.dragItem?.type !== "session" || this.dragItem.key !== draggedId) return;
            this.dragGroupTargetKey = key;
            item.classList.remove("drop-before", "drop-after");
            const targetGroup = this.getProjectState().session_groups?.[key];
            const draggedGroup = this.getProjectState().session_groups?.[draggedId];
            const label = item.querySelector(".group-drop-indicator span:last-child");
            if (label) label.textContent = targetGroup || draggedGroup ? "group" : "new group";
            item.classList.add("group-drop-target");
          }, SESSION_GROUP_HOVER_DELAY_MS);
        } else {
          item.classList.remove("group-drop-target");
          item.classList.add(e.clientY >= rect.top + rect.height / 2 ? "drop-after" : "drop-before");
        }
      }
    };
    item.ondragleave = (e) => {
      if (!e.relatedTarget || !item.contains(e.relatedTarget)) this.clearDragLandingIndicator();
    };
    item.ondrop = (e) => {
      e.preventDefault();
      if (this.dragItem && this.dragItem.type === type && this.dragItem.key !== key) {
        const draggedId = this.dragItem.key;
        if (type === "session" && this.dragGroupTargetKey === key) this.groupSessionsFromDrop(draggedId, key);
        else onReorder(draggedId, key, item.classList.contains("drop-after"));
      }
      this.clearDragLandingIndicator();
      this.dragItem = null;
    };
    item.ondragend = () => {
      this.clearDragLandingIndicator(true);
      this.dragItem = null;
    };
  }

  sessionIdFromDragDataTransfer(dataTransfer) {
    if (!dataTransfer) return "";
    const explicitId = String(dataTransfer.getData("application/x-termdeck-session-id") || "").trim();
    if (explicitId && this.session(explicitId)) return explicitId;
    const plainText = String(dataTransfer.getData("text/plain") || "").trim();
    if (!/^session:[^\s\n]+$/.test(plainText)) return "";
    const sessionId = plainText.slice("session:".length);
    return this.session(sessionId) ? sessionId : "";
  }

  spawnDropParentFor(targetId, sourceSessionIds) {
    // The parent a drop onto this row would file the dragged terminals under, or "" when the drop is
    // an ordinary reorder. Only rows that are themselves spawned agents: everything else in the list
    // is positioned by the layout, and this must not take over dropping onto a plain terminal.
    const parentId = targetId ? (this.session(targetId)?.spawned_by_session_id || "") : "";
    // A closed parent leaves its children as plain rows in the list, with no stack to file anything into.
    if (!parentId || !this.session(parentId) || sourceSessionIds.includes(parentId)) return "";
    // Already in this group: leave it as the reorder it looks like rather than re-filing it where it is.
    if (sourceSessionIds.every((id) => (this.session(id)?.spawned_by_session_id || "") === parentId)) return "";
    return parentId;
  }

  // The parent the dragged terminals are already filed under, when the row they are over belongs to
  // that same stack -- the parent itself, or one of its other children. A drop there does not change
  // whose stack they are in, so the row has to say what it would do instead of offering to file them
  // where they already are or to make a group out of terminals that are already in one.
  stackParentAlreadyHolding(targetId, sourceSessionIds) {
    if (!targetId || !sourceSessionIds.length) return "";
    const parents = new Set(sourceSessionIds.map((id) => this.session(id)?.spawned_by_session_id || ""));
    const parentId = parents.size === 1 ? [...parents][0] : "";
    if (!parentId || !this.session(parentId)) return "";
    const targetParentId = targetId === parentId ? parentId : (this.session(targetId)?.spawned_by_session_id || "");
    return targetParentId === parentId ? parentId : "";
  }

  setDragLandingMode(item, mode, label) {
    item.classList.remove("drop-before", "drop-after", "drop-group", "group-drop-pending", "group-drop-target");
    if (mode) item.classList.add(mode);
    const hint = item.querySelector(".group-drop-indicator span:last-child");
    if (hint && label) hint.textContent = label;
  }

  makeLayoutDraggable(item, token, kind) {
    item.draggable = true;
    item.ondragstart = (event) => {
      this.setInteractionWorktreeFromElement(item);
      const sessionId = kind === "session" ? token.slice("session:".length) : null;
      const sessionIds = sessionId ? this.selectedSessionIdsForDrag(sessionId) : [];
      const tokens = kind === "session" ? sessionIds.map((id) => `session:${id}`) : [token];
      if (sessionId) {
        this.sidebarSelectedSessionIds = new Set(sessionIds);
        this.sidebarSelectionAnchorId = sessionId;
        this.applySidebarSelectionStyles();
        for (const row of this.$("session-list").querySelectorAll(".session-item[data-session-id]")) {
          row.classList.toggle("dragging-tab", this.sidebarSelectedSessionIds.has(row.dataset.sessionId));
        }
      } else {
        item.classList.add("dragging-tab");
      }
      this.dragItem = { type: "layout", token, kind, tokens, worktreeId: this.stateWorktreeId() };
      this.clearDragGroupingTimer();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", tokens.join("\n"));
      if (sessionId && tokens.length === 1) {
        event.dataTransfer.setData("application/x-termdeck-session-id", sessionId);
      }
    };
    item.ondragover = (event) => {
      this.setInteractionWorktreeFromElement(item);
      const source = this.dragItem;
      if (!source || source.type !== "layout" || source.token === token) return;
      if (source.worktreeId && source.worktreeId !== this.stateWorktreeId()) return;
      const sourceSessionIds = this.sessionIdsFromDragItem(source);
      const targetId = kind === "session" ? token.slice("session:".length) : null;
      if (targetId && sourceSessionIds.includes(targetId)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (source.kind === "session" && kind === "group") {
        const rect = item.getBoundingClientRect();
        const edgeDrop = event.clientY <= rect.top + rect.height * 0.25 || event.clientY >= rect.bottom - rect.height * 0.25;
        this.clearDragLandingIndicator();
        if (edgeDrop) {
          const after = event.clientY >= rect.top + rect.height / 2;
          this.setDragLandingMode(item, after ? "drop-after" : "drop-before", `move ${after ? "after" : "before"} group`);
        } else this.setDragLandingMode(item, "drop-group", "add to group");
        return;
      }
      // A row inside a parent's spawned agents is part of that group, so dropping onto it means the
      // same as dropping onto the group: file this terminal under the same parent. Reordering against
      // it is what used to happen, and it moved the layout under a row that is not drawn from the
      // layout -- the order changed and nothing on screen did.
      const spawnParentId = this.spawnDropParentFor(targetId, sourceSessionIds);
      if (spawnParentId) {
        // The group around this row is a drop target too, and it is this row's ancestor. Without this
        // the event bubbles into it, it clears the indicator raised here and raises its own, so the
        // highlight lands on the whole group rather than the row the pointer is actually over.
        event.stopPropagation();
        this.clearDragLandingIndicator();
        const parent = this.session(spawnParentId);
        this.setDragLandingMode(item, "drop-group",
          `file under ${this.titlePresentation(parent).text || spawnParentId}`);
        return;
      }
      // Dragging a terminal around inside the stack it is already in: over its parent there is nothing
      // to do, and over a sibling the thing to do is reorder them, not offer to file one under the
      // other or make a group of two agents that already share one.
      const settledParentId = kind === "session" ? this.stackParentAlreadyHolding(targetId, sourceSessionIds) : "";
      if (settledParentId && settledParentId === targetId) {
        event.stopPropagation();
        this.clearDragLandingIndicator();
        const parent = this.session(settledParentId);
        this.setDragLandingMode(item, "drop-group",
          `already under ${this.titlePresentation(parent).text || settledParentId}`);
        return;
      }
      const sessionGroups = this.getProjectState().session_groups || {};
      const sourceGroupIds = [...new Set(sourceSessionIds.map((id) => sessionGroups[id]).filter(Boolean))];
      const targetGroup = targetId ? sessionGroups[targetId] : null;
      const rect = item.getBoundingClientRect();
      // Over a sibling the edges reorder and a held middle files under it, nesting one agent in another.
      const holdToFile = source.kind === "session" && kind === "session" && !!targetId &&
        this.canFileUnderSession(targetId, sourceSessionIds);
      const holdToCreate = source.kind === "session" && kind === "session" && !settledParentId &&
        !sourceGroupIds.length && !targetGroup;
      const centerDrop = (holdToCreate || holdToFile) && event.clientY >= rect.top + rect.height * 0.25 &&
        event.clientY <= rect.top + rect.height * 0.75;
      if (centerDrop) {
        // The stack around a sibling would otherwise take the event and replace this row's hold.
        if (settledParentId) event.stopPropagation();
        this.holdOverSessionRow(item, token, targetId, source.token, holdToCreate);
        return;
      }
      // A sibling inside the same stack is the stack's own child, and the stack is a drop target too:
      // without this the event bubbles into it, it clears what this row drew and highlights the whole
      // stack, so the row being pointed at shows a label with no indicator under it.
      if (settledParentId) event.stopPropagation();
      this.clearDragLandingIndicator();
      const after = event.clientY >= rect.top + rect.height / 2;
      const moveLabel = source.kind === "group" ? "move group" : "move";
      this.setDragLandingMode(item, after ? "drop-after" : "drop-before", `${moveLabel} ${after ? "after" : "before"}`);
    };
    item.ondragleave = (event) => {
      if (!event.relatedTarget || !item.contains(event.relatedTarget)) this.clearDragLandingIndicator();
    };
    item.ondrop = (event) => {
      this.setInteractionWorktreeFromElement(item);
      event.preventDefault();
      const source = this.dragItem;
      if (source?.type === "layout" && source.token !== token &&
          (!source.worktreeId || source.worktreeId === this.stateWorktreeId())) {
        const sourceSessionIds = this.sessionIdsFromDragItem(source);
        const targetId = token.slice(token.indexOf(":") + 1);
        if (kind === "session" && sourceSessionIds.includes(targetId)) {
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        // Dropped on the row of the parent they are already filed under, which is what the indicator
        // said it would do: nothing. Reordering them against it moves them in a layout their rows are
        // not drawn from, so the list would look exactly as it did and the order underneath would not.
        if (kind === "session" && this.stackParentAlreadyHolding(targetId, sourceSessionIds) === targetId) {
          event.stopPropagation();
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        // Held in the middle of this row long enough to ask for it: file these under it. Ahead of the
        // escape check below, which would otherwise read a child being moved from one parent to another
        // as leaving its stack.
        if (kind === "session" && this.dragParentTargetKey === token) {
          event.stopPropagation();
          void this.setSpawnedParent(sourceSessionIds, targetId);
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        const spawnParentId = kind === "session" ? this.spawnDropParentFor(targetId, sourceSessionIds) : "";
        if (spawnParentId) {
          event.stopPropagation();
          void this.setSpawnedParent(sourceSessionIds, spawnParentId);
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        // Reordering inside the stack they are already in: the stack draws its children in
        // session order, so that is the only thing that moves -- neither the filing nor the
        // group changes. Falling through would release them from the stack (the group move
        // un-files first) and land them as plain members at the group's end.
        if (kind === "session" && this.stackParentAlreadyHolding(targetId, sourceSessionIds)) {
          event.stopPropagation();
          const rowRect = item.getBoundingClientRect();
          const reorderAfter = item.classList.contains("drop-after") ||
            event.clientY >= rowRect.top + rowRect.height / 2;
          const reordered = sourceSessionIds.filter((id) => id !== targetId);
          this.applyLocalProjectStatePatch({
            session_order: this.sessionOrderWithSelectedIdsAroundTarget(reordered, targetId, reorderAfter),
          });
          // The order has to reach the server too. Applied here alone it lasted until the next state
          // any window broadcast -- a phone left open on the deck writes its own every few seconds --
          // and that state, with the old order in it, put the row straight back where it had been.
          this.queueSessionOrderMove(reordered, targetId, reorderAfter);
          this.sessions = this.applySessionOrder(this.sessions);
          this.renderList();
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        // Dragged out of the group it was filed under. Dropping a spawned agent back into the list is
        // how that relationship is undone, mirroring the drop onto a stack that made it. The move
        // happens after, because un-filing puts the terminal back in the layout it is being moved in.
        //
        // Landing on something in its own group is not leaving it: that is rearranging the group, and
        // treating it as an exit threw the agent out of the group it was being moved within.
        const targetParentId = kind === "session"
          ? (this.session(targetId)?.spawned_by_session_id || targetId) : "";
        const dragged = new Set(sourceSessionIds);
        const escaping = sourceSessionIds.filter((id) => {
          const parentId = this.session(id)?.spawned_by_session_id;
          // An agent whose parent is being dragged with it is not leaving anything: the stack is
          // moving, and pulling the agent out of it dismantles what was picked up.
          return parentId && parentId !== targetParentId && !dragged.has(parentId);
        });
        if (escaping.length) {
          const rect = item.getBoundingClientRect();
          const dropAfter = item.classList.contains("drop-after") ||
            (kind === "session" && event.clientY >= rect.top + rect.height / 2);
          const before = item.classList.contains("drop-before");
          void this.setSpawnedParent(escaping, "").then(() => {
            // Wherever it was dropped, it still has to land there: released and then left where it
            // was, an agent dragged onto a group came out of its stack and never joined the group.
            if (kind === "session") this.repositionSelectedSessions(sourceSessionIds, targetId, dropAfter);
            else if (before || dropAfter) this.repositionSelectedSessionsAroundLayoutToken(sourceSessionIds, token, dropAfter);
            else void this.moveSelectedSessionsIntoGroup(sourceSessionIds, targetId);
          });
          this.clearDragLandingIndicator();
          this.dragItem = null;
          return;
        }
        const sessionGroups = this.getProjectState().session_groups || {};
        const targetGroup = kind === "session" ? sessionGroups[targetId] : null;
        const targetRect = kind === "session" ? item.getBoundingClientRect() : null;
        if (source.kind === "session" && kind === "group") {
          const after = item.classList.contains("drop-after");
          if (item.classList.contains("drop-before") || after) {
            this.repositionSelectedSessionsAroundLayoutToken(sourceSessionIds, token, after);
          } else this.moveSelectedSessionsIntoGroup(sourceSessionIds, targetId);
        }
        else if (source.kind === "session" && kind === "session" && this.dragGroupTargetKey === token) {
          const rect = item.getBoundingClientRect();
          this.groupSelectedSessionsFromDrop(sourceSessionIds, targetId, event.clientY >= rect.top + rect.height / 2);
        } else {
          // Boolean, not the rect chain's null: group targets have no rect, and drop-before leaves
          // `false || null`, which the server 422s -- the move then snapped back on the reload.
          const after = item.classList.contains("drop-after") ||
            !!(targetRect && event.clientY >= targetRect.top + targetRect.height / 2);
          if (source.kind === "session" && kind === "session" && targetGroup) {
            this.moveSelectedSessionsIntoGroup(sourceSessionIds, targetGroup, targetId, after);
          } else if (source.kind === "session" && kind === "session") {
            this.repositionSelectedSessions(sourceSessionIds, targetId, after);
          } else {
            this.reorderTerminalLayout(source.token, token, after);
          }
        }
      }
      this.clearDragLandingIndicator();
      this.dragItem = null;
    };
    item.ondragend = () => {
      this.clearDragLandingIndicator(true);
      this.dragItem = null;
    };
  }

  // A finger drags rows through the same handlers a mouse does. A phone's browser does not run an HTML
  // drag for a finger, so the drag's events are made here -- dragstart on the row picked up, dragover on
  // whatever is under the finger as it moves, drop where it lifts -- and every rule about where a
  // terminal may land and what landing there means stays in one place.
  startMobileSidebarDrag(source, x, y) {
    const dataTransfer = new DataTransfer();
    source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer }));
    if (!this.dragItem) return false;
    const rect = source.getBoundingClientRect();
    const ghost = source.cloneNode(true);
    ghost.classList.remove("dragging-tab", "mobile-context-hold");
    ghost.classList.add("mobile-drag-ghost");
    ghost.style.left = `${rect.left}px`;
    ghost.style.width = `${rect.width}px`;
    const carried = this.sessionIdsFromDragItem(this.dragItem).length;
    if (carried > 1) ghost.dataset.count = String(carried);
    document.body.appendChild(ghost);
    // Carried just above the finger rather than under it, so the line saying where it lands stays in sight.
    this.mobileSidebarDrag = {
      source, dataTransfer, ghost, x, y, lift: rect.height + 10, target: null, accepted: false, frame: 0,
      scroller: this.$("session-list"),
      repeat: window.setInterval(() => this.dispatchMobileSidebarDragOver(), MOBILE_SIDEBAR_DRAG_REPEAT_MS),
    };
    this.moveMobileSidebarDrag(x, y);
    return true;
  }

  moveMobileSidebarDrag(x, y) {
    const drag = this.mobileSidebarDrag;
    if (!drag) return;
    drag.x = x;
    drag.y = y;
    drag.ghost.style.transform = `translateY(${y - drag.lift}px)`;
    this.dispatchMobileSidebarDragOver();
    if (!drag.frame) drag.frame = requestAnimationFrame(() => this.scrollMobileSidebarDrag());
  }

  dispatchMobileSidebarDragOver() {
    const drag = this.mobileSidebarDrag;
    if (!drag) return;
    const init = { bubbles: true, cancelable: true, clientX: drag.x, clientY: drag.y, dataTransfer: drag.dataTransfer };
    const target = document.elementFromPoint(drag.x, drag.y);
    if (drag.target && drag.target !== target) {
      drag.target.dispatchEvent(new DragEvent("dragleave", { ...init, relatedTarget: target }));
    }
    drag.target = target;
    if (!target) {
      drag.accepted = false;
      return;
    }
    const over = new DragEvent("dragover", init);
    target.dispatchEvent(over);
    drag.accepted = over.defaultPrevented;
  }

  scrollMobileSidebarDrag() {
    const drag = this.mobileSidebarDrag;
    if (!drag) return;
    drag.frame = 0;
    const box = drag.scroller.getBoundingClientRect();
    const reach = MOBILE_SIDEBAR_DRAG_EDGE_PX;
    const depth = drag.y < box.top + reach ? drag.y - box.top - reach : drag.y > box.bottom - reach ? drag.y - box.bottom + reach : 0;
    if (!depth) return;
    const before = drag.scroller.scrollTop;
    drag.scroller.scrollTop += Math.max(-1, Math.min(1, depth / reach)) * MOBILE_SIDEBAR_DRAG_SCROLL_MAX_PX;
    if (drag.scroller.scrollTop === before) return;
    // The rows moved under a finger that did not, so what it is over has changed.
    this.dispatchMobileSidebarDragOver();
    drag.frame = requestAnimationFrame(() => this.scrollMobileSidebarDrag());
  }

  // Lifted over somewhere that took the last dragover, the rows land there; otherwise nothing moves.
  finishMobileSidebarDrag(drop) {
    const drag = this.mobileSidebarDrag;
    if (!drag) return;
    window.clearInterval(drag.repeat);
    if (drag.frame) cancelAnimationFrame(drag.frame);
    drag.ghost.remove();
    // Cleared first: the list redraws on a drop, and does not while a drag is under way.
    this.mobileSidebarDrag = null;
    const init = { bubbles: true, cancelable: true, clientX: drag.x, clientY: drag.y, dataTransfer: drag.dataTransfer };
    const landed = drop && drag.accepted && !!drag.target;
    if (landed) drag.target.dispatchEvent(new DragEvent("drop", init));
    else if (drag.target) drag.target.dispatchEvent(new DragEvent("dragleave", { ...init, relatedTarget: null }));
    drag.source.dispatchEvent(new DragEvent("dragend", init));
    this.clearDragLandingIndicator(true);
    this.dragItem = null;
    if (this.mobileSidebarRenderDeferred) this.renderList();
    if (landed) this.endMobileSidebarSelection();
  }

  clearDragLandingIndicator(clearSource = false) {
    this.clearDragGroupingTimer();
    // Scoped to the document, not the session list: group labels, the file tree and the terminal's
    // drop-to-attach overlay all raise indicators that outlive a drag ending outside their own element.
    const landingClasses = ["drop-before", "drop-after", "drop-group", "group-drop-pending", "group-drop-target", "drop-target", "drag-over"];
    document.querySelectorAll(landingClasses.map((name) => `.${name}`).join(", "))
      .forEach((row) => row.classList.remove(...landingClasses));
    if (clearSource) document.querySelectorAll(".dragging-tab")
      .forEach((row) => row.classList.remove("dragging-tab"));
  }

  clearDragGroupingTimer() {
    if (this.dragGroupTimer) window.clearTimeout(this.dragGroupTimer);
    if (this.dragParentTimer) window.clearTimeout(this.dragParentTimer);
    this.dragGroupTimer = 0;
    this.dragParentTimer = 0;
    this.dragGroupTargetKey = null;
    this.dragParentTargetKey = null;
    this.dragGroupHoverKey = null;
  }

  // Whether these terminals can be filed under that one. A terminal cannot be its own parent, cannot be
  // filed where it already is, and cannot be filed under one of its own children -- that last is a loop,
  // and the sidebar would draw a stack that contains itself.
  canFileUnderSession(targetId, sourceSessionIds) {
    if (!this.session(targetId)) return false;
    const descendsFromSource = (id) => {
      const seen = new Set();
      for (let at = id; at && !seen.has(at); at = this.session(at)?.spawned_by_session_id) {
        if (sourceSessionIds.includes(at)) return true;
        seen.add(at);
      }
      return false;
    };
    if (descendsFromSource(targetId)) return false;
    return sourceSessionIds.some((id) => (this.session(id)?.spawned_by_session_id || "") !== targetId);
  }

  // The middle of a row, held. The first stage offers the group the middle has always made; holding on
  // past it files the terminal under the row instead. Where grouping does not apply -- either side
  // already in one -- filing is all the middle offers, and it is offered on the first stage.
  holdOverSessionRow(item, token, targetId, sourceToken, groupStageApplies) {
    if (this.dragParentTargetKey === token) {
      this.setDragLandingMode(item, "group-drop-target", this.fileUnderLabel(targetId));
      return;
    }
    if (groupStageApplies && this.dragGroupTargetKey === token) {
      this.setDragLandingMode(item, "group-drop-target", "create group");
      return;
    }
    if (this.dragGroupHoverKey === token) return;
    this.clearDragLandingIndicator();
    this.setDragLandingMode(item, "group-drop-pending",
      groupStageApplies ? "hold to create group" : `hold to ${this.fileUnderLabel(targetId)}`);
    this.dragGroupHoverKey = token;
    const stillDragging = () => this.dragItem?.type === "layout" && this.dragItem.token === sourceToken;
    if (groupStageApplies) {
      this.dragGroupTimer = window.setTimeout(() => {
        if (!stillDragging()) return;
        this.dragGroupTargetKey = token;
        this.setDragLandingMode(item, "group-drop-target", "create group");
      }, SESSION_GROUP_HOVER_DELAY_MS);
    }
    this.dragParentTimer = window.setTimeout(() => {
      if (!stillDragging()) return;
      this.dragGroupTargetKey = null;
      this.dragParentTargetKey = token;
      this.setDragLandingMode(item, "group-drop-target", this.fileUnderLabel(targetId));
    }, groupStageApplies ? SESSION_PARENT_HOVER_DELAY_MS : SESSION_GROUP_HOVER_DELAY_MS);
  }

  fileUnderLabel(targetId) {
    const target = this.session(targetId);
    return `file under ${target ? this.titlePresentation(target).text || targetId : targetId}`;
  }

  reorderSessions(draggedId, targetId, after = false) {
    const ids = this.sessionsForWorktree(this.stateWorktreeId()).map((s) => s.session_id).filter((id) => id !== draggedId);
    const targetIndex = ids.indexOf(targetId);
    if (targetIndex < 0) return;
    ids.splice(targetIndex + (after ? 1 : 0), 0, draggedId);
    this.applyLocalProjectStatePatch({ session_order: ids });
    this.queueSessionOrderMove([draggedId], targetId, after);
    this.sessions = this.applySessionOrder(this.sessions);
    this.renderList();
  }

  reorderFiles(draggedKey, targetKey, after = false) {
    const keys = [...this.openFiles.keys()].filter((k) => k !== draggedKey);
    const targetIndex = keys.indexOf(targetKey);
    if (targetIndex < 0) return;
    keys.splice(targetIndex + (after ? 1 : 0), 0, draggedKey);
    const reordered = new Map(keys.map((k) => [k, this.openFiles.get(k)]));
    this.openFiles = reordered;
    this.persistOpenFiles();
    this.renderList();
  }

  sectionLabel(text) {
    const label = document.createElement("div");
    label.className = "side-section-label";
    if (text !== "terminals") {
      label.textContent = text;
      return label;
    }
    label.classList.add("side-section-header");
    const name = document.createElement("span");
    name.textContent = text;
    label.append(name);
    if (!this.vscodeMode) {
      const controls = document.createElement("span");
      controls.className = "section-header-controls";
      const sort = document.createElement("button");
      sort.id = "active-toggle";
      sort.className = "section-toggle terminals-sort-toggle";
      sort.classList.toggle("on", this.hideInactiveTerminals);
      sort.innerHTML = `<span class="codicon ${this.hideInactiveTerminals ? "codicon-eye-closed" : "codicon-eye"}"></span>`;
      sort.setAttribute("aria-pressed", String(this.hideInactiveTerminals));
      const window_ = this.recentHoursLabel(this.terminalRecentHours());
      sort.title = (this.hideInactiveTerminals ? "Show all terminals" : "Show active terminals only") +
        `\nLong press to set the active window (${window_})`;
      sort.setAttribute("aria-label", sort.title.replace("\n", " · "));
      // Click toggles; press and hold opens the window menu. The menu is a refinement you reach for
      // occasionally, so it stays out of the path of the thing you do constantly.
      sort.onpointerdown = (event) => {
        if (event.button !== 0) return;
        this.recentHoursLongPressFired = false;
        clearTimeout(this.recentHoursLongPressTimer);
        this.recentHoursLongPressTimer = window.setTimeout(() => {
          this.recentHoursLongPressFired = true;
          this.openRecentTerminalHoursMenu(this.$("active-toggle"));
        }, RECENT_TERMINAL_LONG_PRESS_MS);
      };
      const cancelLongPress = () => clearTimeout(this.recentHoursLongPressTimer);
      sort.onpointerup = cancelLongPress;
      sort.onpointerleave = cancelLongPress;
      sort.onpointercancel = cancelLongPress;
      sort.onclick = (event) => {
        event.stopPropagation();
        // A long press still delivers a click on release; that one must not also flip the filter.
        if (this.recentHoursLongPressFired) {
          this.recentHoursLongPressFired = false;
          return;
        }
        this.toggleHideInactiveTerminals();
      };
      const add = document.createElement("button");
      add.id = "new-session-btn";
      add.className = "section-toggle terminal-new-toggle";
      add.textContent = "+";
      add.title = this.shortcutTitle("New terminal", "new-terminal");
      add.setAttribute("aria-label", add.title);
      add.onclick = (event) => {
        event.stopPropagation();
        this.openModal(null, null, "", { topLevel: true });
      };
      controls.append(sort, add);
      label.appendChild(controls);
    }
    return label;
  }

  ensureDesktopTerminalsHeader(list = this.$("session-list"), terminalSearchEditor = null) {
    if (this.vscodeMode || !list || list.querySelector("#new-session-btn")) return;
    const header = this.sectionLabel("terminals");
    this.attachGroupDropTarget(header, null);
    list.prepend(header);
    if (this.terminalSearchEditorOpen && !this.terminalSearchGroupId) {
      header.after(terminalSearchEditor || this.createTerminalSearchEditor());
    }
    const searchButton = this.$("project-terminal-search-btn");
    const terminalSearchOpen = this.terminalSearchEditorOpen;
    searchButton?.classList.toggle("on", terminalSearchOpen);
    searchButton?.setAttribute("aria-pressed", String(terminalSearchOpen));
    const glyph = searchButton?.querySelector(".codicon");
    if (glyph) glyph.className = `codicon ${terminalSearchOpen ? "codicon-close" : "codicon-search"}`;
    if (searchButton) {
      const searchLabel = terminalSearchOpen ? "Close terminal search" :
        (this.touchMobileLayoutEnabled() ? "Search terminal names and output" :
          this.shortcutTitle("Search terminal names and output", "open-terminal-search"));
      searchButton.title = searchLabel;
      searchButton.setAttribute("aria-label", searchLabel);
    }
  }

  terminalSearchGroupName() {
    if (!this.terminalSearchGroupId) return "";
    const worktreeId = this.terminalSearchWorktreeId || this.stateWorktreeId();
    return this.terminalGroupsForWorktree(worktreeId)
      .find((group) => group.id === this.terminalSearchGroupId)?.name || "";
  }

  terminalSearchPlaceholder() {
    const groupName = this.terminalSearchGroupName();
    return groupName ? `search ${groupName}` : "search terminal names and conversations";
  }

  updateTerminalSearchEditorScope() {
    const input = this.$("terminal-search-input");
    if (input) input.placeholder = this.terminalSearchPlaceholder();
    const summary = this.$("terminal-search-summary");
    if (summary && !this.terminalSearchText.trim()) summary.textContent = "";
    this.updateTerminalSearchScopeLabel();
  }

  updateTerminalSearchScopeLabel(element = null) {
    const scope = element || this.$("terminal-search-scope");
    const glyph = scope?.querySelector(".codicon");
    if (!scope || !glyph) return;
    const operations = this.historySearchOperations;
    glyph.className = `codicon ${operations ? "codicon-list-unordered" : "codicon-comment"}`;
    scope.title = operations
      ? "Transcript scope: all output, including tool calls. Click for conversation only."
      : "Transcript scope: conversation only. Click to include tool calls (all output).";
    scope.setAttribute("aria-label", scope.title);
    scope.setAttribute("aria-pressed", String(operations));
    scope.classList.toggle("on", operations);
  }

  createTerminalSearchEditor() {
    const bar = document.createElement("div");
    bar.id = "terminal-search-inline";
    const scope = document.createElement("button");
    scope.id = "terminal-search-scope";
    scope.type = "button";
    scope.className = "section-toggle terminal-search-scope";
    scope.innerHTML = '<span class="codicon codicon-comment"></span>';
    scope.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.historySearchOperations = !this.historySearchOperations;
      this.updateTerminalSearchScopeLabel(scope);
      clearTimeout(this.terminalSearchTimer);
      this.runTerminalSearch();
    };
    const input = document.createElement("input");
    input.id = "terminal-search-input";
    input.type = "text";
    input.placeholder = this.terminalSearchPlaceholder();
    input.value = this.terminalSearchText;
    input.autocomplete = "off";
    input.autocapitalize = "off";
    input.autocorrect = "off";
    input.spellcheck = false;
    const summary = document.createElement("span");
    summary.id = "terminal-search-summary";
    summary.setAttribute("aria-live", "polite");
    input.oninput = () => {
      this.terminalSearchText = input.value;
      this.terminalSearchFocusIndex = -1;
      clearTimeout(this.terminalSearchTimer);
      this.terminalSearchTimer = window.setTimeout(() => this.runTerminalSearch(), TERMINAL_SEARCH_DEBOUNCE_MS);
    };
    input.onkeydown = (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        this.moveTerminalSearchRow(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        clearTimeout(this.terminalSearchTimer);
        this.runTerminalSearch();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeTerminalSearchEditor();
      }
    };
    input.onclick = (event) => event.stopPropagation();
    const row = document.createElement("div");
    row.className = "terminal-search-row";
    row.append(input, scope);
    bar.append(row, summary);
    this.updateTerminalSearchScopeLabel(scope);
    return bar;
  }

  openTerminalSearchEditor(groupId = null) {
    const nextGroupId = groupId && this.terminalGroups().some((group) => group.id === groupId) ? groupId : null;
    const scopeChanged = nextGroupId !== this.terminalSearchGroupId;
    this.terminalSearchGroupId = nextGroupId;
    this.terminalSearchWorktreeId = nextGroupId ? this.stateWorktreeId() : null;
    if (nextGroupId) {
      const groups = this.terminalGroups();
      if (groups.some((group) => group.id === nextGroupId && group.collapsed)) {
        this.applyLocalProjectStatePatch({ terminal_groups: groups.map((group) => group.id === nextGroupId
          ? { ...group, collapsed: false } : group) });
        this.queueTerminalGroupUpdate(nextGroupId, { collapsed: false });
      }
    }
    this.terminalSearchEditorOpen = true;
    this.renderList();
    requestAnimationFrame(() => {
      const input = this.$("terminal-search-input");
      if (!input) return;
      input.focus();
      input.select();
      if (scopeChanged && this.terminalSearchText.trim()) void this.runTerminalSearch();
    });
  }

  toggleTerminalSearchEditor(groupId = null) {
    const nextGroupId = groupId && this.terminalGroups().some((group) => group.id === groupId) ? groupId : null;
    if (this.terminalSearchEditorOpen && this.terminalSearchGroupId === nextGroupId) this.closeTerminalSearchEditor();
    else this.openTerminalSearchEditor(nextGroupId);
  }

  closeTerminalSearchEditor() {
    clearTimeout(this.terminalSearchTimer);
    this.hideTerminalSearchHoverPopup();
    if (this.terminalSearchAbort) this.terminalSearchAbort.abort();
    this.terminalSearchAbort = null;
    const hadFilter = this.terminalSearchText.trim() !== "";
    this.terminalSearchText = "";
    this.terminalSearchEditorOpen = false;
    this.terminalSearchGroupId = null;
    this.terminalSearchWorktreeId = null;
    this.terminalSearchFocusIndex = -1;
    this.terminalSearchMatches.clear();
    this.terminalSearchClosedMatches.clear();
    this.terminalTitleSearchResults = [];
    this.historySearchResults = [];
    this.renderList();
    // A filtered search leaves the sidebar scrolled to the short match list; once the full
    // list is back, scroll the clicked (active) terminal into view like the focus button.
    // No focus steal and no view switch: the terminal keeps the keyboard.
    if (hadFilter) this.revealActiveTerminalInSidebar();
    requestAnimationFrame(() => this.focusActiveEditor());
  }

  collapsibleSectionLabel(text, field, extra = null) {
    const collapsed = this.sectionCollapsed(field);
    const label = document.createElement("div");
    label.className = "side-section-label side-section-header collapsible-section-header";
    const name = document.createElement("span");
    name.textContent = text;
    const controls = document.createElement("span");
    controls.className = "section-header-controls";
    const toggle = document.createElement("button");
    toggle.className = "section-toggle section-collapse-toggle" + (collapsed ? "" : " open");
    toggle.innerHTML = '<span class="codicon codicon-chevron-right"></span>';
    toggle.title = collapsed ? `Expand ${text}` : `Collapse ${text}`;
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    label.title = toggle.title;
    label.onclick = () => this.toggleSectionCollapsed(field);
    toggle.onclick = (event) => {
      event.stopPropagation();
      this.toggleSectionCollapsed(field);
    };
    label.append(toggle, name);
    if (extra) {
      controls.appendChild(extra);
      label.appendChild(controls);
    }
    return label;
  }

  sessionActivityTime(session) {
    if (!session) return 0;
    const known = Number(this.sessionActivityAt.get(session.session_id) || 0);
    const serverActivity = Number(session.last_activity_at || 0);
    const serverActivityMs = serverActivity > 1e12 ? serverActivity : serverActivity * 1000;
    const processingSince = Number(session.processing_since || 0) * 1000;
    const created = Date.parse(String(session.created_at_est || "").replace(" ", "T")) || 0;
    return Math.max(known, serverActivityMs, processingSince, created);
  }

  formatTerminalAge(elapsedMs) {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 60000) return "just now";
    const minutes = Math.floor(elapsedMs / 60000);
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const remainingMinutes = minutes % 60;
    if (days) return `${days}d${hours ? ` ${hours}h` : ""}`;
    if (hours) return `${hours}h${remainingMinutes ? ` ${remainingMinutes}m` : ""}`;
    return `${minutes}m`;
  }

  terminalAgeText(session) {
    const timestamp = this.sessionActivityTime(session);
    if (!timestamp) return "unknown";
    return this.formatTerminalAge(Math.max(0, Date.now() - timestamp));
  }

  terminalAgeAgoLabel(session) {
    const label = this.terminalAgeText(session);
    return label === "unknown" || label === "just now" ? label : `${label} ago`;
  }

  terminalAgeBucketForActivityTime(timestamp) {
    if (!this.settings.show_terminal_age) return 0;
    const latest = this.latestTerminalActivityTime();
    if (!timestamp || !latest) return 0;
    const elapsed = Math.max(0, latest - timestamp);
    if (elapsed >= TERMINAL_AGE_WEEK_MS) return 2;
    return elapsed >= TERMINAL_AGE_DAY_MS ? 1 : 0;
  }

  terminalAgeColorForActivityTime(timestamp) {
    const baseMatch = String(this.settings.sidebar_text_color || "").match(/^#([0-9a-f]{6})$/i);
    const dimValue = getComputedStyle(document.body).getPropertyValue("--dim").trim();
    const dimMatch = dimValue.match(/^#([0-9a-f]{6})$/i);
    if (!baseMatch || !dimMatch) return this.settings.sidebar_text_color;
    const bucket = this.terminalAgeBucketForActivityTime(timestamp);
    const fade = bucket === 1 ? TERMINAL_AGE_INTERMEDIATE_FADE : bucket === 2 ? 1 : 0;
    const base = [0, 1, 2].map((index) => parseInt(baseMatch[1].slice(index * 2, index * 2 + 2), 16));
    const dim = [0, 1, 2].map((index) => parseInt(dimMatch[1].slice(index * 2, index * 2 + 2), 16));
    const color = base.map((value, index) => Math.round(value + (dim[index] - value) * fade));
    return `rgb(${color.join(", ")})`;
  }

  terminalAgeColor(session) {
    return this.terminalAgeColorForActivityTime(this.sessionActivityTime(session));
  }

  terminalAgeExactTimestamp(session) {
    const timestamp = this.sessionActivityTime(session);
    return timestamp ? new Date(timestamp).toLocaleString() : "activity time unavailable";
  }

  latestTerminalActivityTime() {
    return this.sessions.reduce((latest, session) => Math.max(latest, this.sessionActivityTime(session)), 0);
  }

  terminalAgeBucket(session) {
    return this.terminalAgeBucketForActivityTime(this.sessionActivityTime(session));
  }

  terminalGroupActivityTime(members) {
    return members.reduce((latest, session) => Math.max(latest, this.sessionActivityTime(session)), 0);
  }

  terminalGroupAgeColor(members) {
    const accentValue = getComputedStyle(document.body).getPropertyValue("--accent").trim();
    const accentMatch = accentValue.match(/^#([0-9a-f]{6})$/i);
    if (!accentMatch) return "var(--accent)";
    const bucket = this.terminalAgeBucketForActivityTime(this.terminalGroupActivityTime(members));
    const brightness = TERMINAL_GROUP_AGE_BRIGHTNESS[bucket];
    const channels = [0, 1, 2].map((index) => Math.round(
      parseInt(accentMatch[1].slice(index * 2, index * 2 + 2), 16) * brightness));
    return `rgb(${channels.join(", ")})`;
  }

  updateTerminalGroupAgeStyles() {
    if (this.vscodeMode) return;
    for (const group of this.terminalGroups()) {
      const label = this.$("session-list")?.querySelector(`[data-group-id="${CSS.escape(group.id)}"] > .terminal-group-label`);
      const name = label?.querySelector(".terminal-group-name");
      if (!name) continue;
      const members = this.groupSessionIds(group.id).map((id) => this.session(id)).filter(Boolean);
      name.style.color = this.terminalGroupAgeColor(members);
    }
  }

  updateSessionAgeStyles() {
    if (this.vscodeMode) return;
    for (const session of this.sessions) {
      const row = this.sessionRowEls.get(session.session_id);
      if (!row) continue;
      row.style.setProperty("--session-age-color", this.terminalAgeColor(session));
      const title = this.sessionTitleEls.get(session.session_id);
      if (title) {
        if (title.classList.contains("session-title-working")) title.style.removeProperty("color");
        else title.style.color = this.terminalAgeColor(session);
      }
    }
    this.updateTerminalGroupAgeStyles();
  }

  updateActiveTerminalAge() {
    const age = this.$("terminal-age");
    if (!age) return;
    const session = this.session(this.activeId);
    if (this.vscodeMode || this.activeFileKey !== null || !session) {
      age.classList.add("hidden");
      age.textContent = "";
      age.title = "";
      return;
    }
    age.classList.remove("hidden");
    age.textContent = `last activity ${this.terminalAgeAgoLabel(session)}`;
    age.title = `Last terminal activity: ${this.terminalAgeExactTimestamp(session)}`;
  }

  touchSessionActivity(sessionId, timestamp = Date.now()) {
    if (!sessionId) return;
    const previous = Number(this.sessionActivityAt.get(sessionId) || 0);
    if (timestamp <= previous) return;
    this.sessionActivityAt.set(sessionId, timestamp);
  }

  updateHideInactiveTerminalsButton() {
    const button = this.$("active-toggle");
    if (!button) return;
    button.classList.toggle("on", this.hideInactiveTerminals);
    button.innerHTML = `<span class="codicon ${this.hideInactiveTerminals ? "codicon-eye-closed" : "codicon-eye"}"></span>`;
    button.setAttribute("aria-pressed", String(this.hideInactiveTerminals));
    button.title = this.hideInactiveTerminals ? "Show all terminals" : "Show active and unread terminals";
    button.setAttribute("aria-label", button.title);
  }

  toggleHideInactiveTerminals() {
    this.hideInactiveTerminals = !this.hideInactiveTerminals;
    this.updateHideInactiveTerminalsButton();
    this.renderList();
  }

  // The filter keeps anything working, anything waiting on you, anything unread -- and anything you
  // have touched recently. Without that last clause the list collapsed to whatever happened to be busy
  // at that instant, which hides the session you were reading a minute ago the moment it finishes.
  isActiveTerminal(session) {
    if (!session) return false;
    if (this.processingStates.get(session.session_id) === true || session.processing === true ||
        session.needs_attention === true || this.unreadSessions.has(session.session_id)) return true;
    return this.terminalUsedWithinWindow(session);
  }

  // What the eye shows: the active terminals, and every terminal one of them was spawned under. A quiet
  // parent hidden under a busy child left the child nothing to sit under, so it surfaced at the top of
  // the list, out of the parent's group, looking moved. The walk stops at a terminal already kept, which
  // also ends it on a loop of parentage.
  activeTerminalsWithParents(sessions) {
    const byId = new Map(sessions.map((session) => [session.session_id, session]));
    const kept = new Set(sessions.filter((session) => this.isActiveTerminal(session)).map((session) => session.session_id));
    for (const sessionId of [...kept]) {
      let parentId = byId.get(sessionId)?.spawned_by_session_id || "";
      while (parentId && byId.has(parentId) && !kept.has(parentId)) {
        kept.add(parentId);
        parentId = byId.get(parentId).spawned_by_session_id || "";
      }
    }
    return sessions.filter((session) => kept.has(session.session_id));
  }

  // A small menu under the filter button offering the window. Deliberately transient: it is a refinement
  // of a filter you just switched on, not a setting you go looking for, so any click elsewhere, Escape,
  // or a scroll dismisses it and the default stands if you ignore it.
  openRecentTerminalHoursMenu(anchor) {
    this.closeRecentTerminalHoursMenu();
    if (!anchor) return;
    const menu = document.createElement("div");
    menu.id = "recent-hours-menu";
    menu.setAttribute("role", "menu");
    const heading = document.createElement("div");
    heading.className = "recent-hours-heading";
    heading.textContent = "recently used within";
    menu.appendChild(heading);
    for (const hours of RECENT_TERMINAL_HOUR_CHOICES) {
      const option = document.createElement("button");
      option.className = "recent-hours-option";
      option.type = "button";
      option.setAttribute("role", "menuitemradio");
      const selected = hours === this.terminalRecentHours();
      option.classList.toggle("on", selected);
      option.setAttribute("aria-checked", String(selected));
      option.textContent = this.recentHoursLabel(hours);
      option.onclick = (event) => {
        event.stopPropagation();
        this.settings.recent_terminal_hours = hours;
        this.saveSettings();
        this.closeRecentTerminalHoursMenu();
        this.renderList();
      };
      menu.appendChild(option);
    }
    document.body.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    menu.style.top = `${Math.round(rect.bottom + 4)}px`;
    // Right-aligned to the button, then pulled back inside the viewport if that would overflow.
    const left = Math.min(Math.max(6, rect.right - menu.offsetWidth), window.innerWidth - menu.offsetWidth - 6);
    menu.style.left = `${Math.round(left)}px`;
    this.recentHoursMenu = menu;
    this.recentHoursDismiss = (event) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      if (event.type === "pointerdown" && (menu.contains(event.target) || anchor.contains(event.target))) return;
      this.closeRecentTerminalHoursMenu();
    };
    // Listeners are added on the next frame: the click that opened this menu is still propagating, and
    // catching it would close the menu in the same gesture that asked for it.
    requestAnimationFrame(() => {
      if (!this.recentHoursMenu) return;
      window.addEventListener("pointerdown", this.recentHoursDismiss, true);
      window.addEventListener("keydown", this.recentHoursDismiss, true);
      window.addEventListener("resize", this.recentHoursDismiss, true);
      this.$("session-list")?.addEventListener("scroll", this.recentHoursDismiss, true);
    });
  }

  closeRecentTerminalHoursMenu() {
    if (this.recentHoursDismiss) {
      window.removeEventListener("pointerdown", this.recentHoursDismiss, true);
      window.removeEventListener("keydown", this.recentHoursDismiss, true);
      window.removeEventListener("resize", this.recentHoursDismiss, true);
      this.$("session-list")?.removeEventListener("scroll", this.recentHoursDismiss, true);
      this.recentHoursDismiss = null;
    }
    this.recentHoursMenu?.remove();
    this.recentHoursMenu = null;
  }

  recentHoursLabel(hours) {
    if (hours % 168 === 0) return `${hours / 168}w`;
    if (hours % 24 === 0) return `${hours / 24}d`;
    return `${hours}h`;
  }

  terminalRecentHours() {
    const hours = Number(this.settings.recent_terminal_hours);
    return Number.isFinite(hours) && hours > 0 ? hours : RECENT_TERMINAL_HOURS_DEFAULT;
  }

  terminalUsedWithinWindow(session) {
    // last_activity_at is epoch seconds and covers input as well as output, so "used" means the session
    // did something or had something done to it -- which is what someone scanning the list is after.
    const last = Number(session.last_activity_at);
    if (!Number.isFinite(last) || last <= 0) return false;
    return (Date.now() / 1000 - last) <= this.terminalRecentHours() * 3600;
  }

  updateTerminalSearchGroupButton() {
    const button = this.$("terminal-search-group-toggle");
    if (!button) return;
    button.classList.toggle("on", this.terminalSearchGroupSimilar);
    button.setAttribute("aria-pressed", String(this.terminalSearchGroupSimilar));
    button.title = this.terminalSearchGroupSimilar
      ? "Show search results by terminal"
      : "Group similar matched text";
  }

  appendTerminalSearchHighlightedText(element, text, query) {
    const value = String(text || "");
    const terms = [...new Set(String(query || "").split(/\s+/).filter(Boolean))];
    const ranges = terms.flatMap((term) => this.searchHighlightRanges(value, term, { caseSensitive: false }))
      .sort((left, right) => left[0] - right[0] || right[1] - left[1]);
    const merged = [];
    for (const [start, end] of ranges) {
      const previous = merged[merged.length - 1];
      if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
    }
    element.textContent = "";
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) element.appendChild(document.createTextNode(value.slice(cursor, start)));
      const mark = document.createElement("mark");
      mark.className = "terminal-search-highlight";
      mark.textContent = value.slice(start, end);
      element.appendChild(mark);
      cursor = end;
    }
    if (cursor < value.length) element.appendChild(document.createTextNode(value.slice(cursor)));
  }

  terminalSearchSnippetMatchesQuery(snippet) {
    const text = this.searchMatchText(snippet?.text).toLocaleLowerCase();
    const terms = String(this.terminalSearchText || "").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return terms.length > 0 && terms.some((term) => text.includes(term));
  }

  terminalSearchTimestampMillis(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (value > 1e16) return value / 1e6;
      if (value > 1e12) return value;
      return value * 1000;
    }
    if (!value) return 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && String(value).trim() !== "") return this.terminalSearchTimestampMillis(numeric);
    return Date.parse(String(value)) || 0;
  }

  terminalSearchTimestampLabel(value) {
    const timestamp = this.terminalSearchTimestampMillis(value);
    if (!timestamp) return { relative: "", exact: "" };
    const age = this.formatTerminalAge(Math.max(0, Date.now() - timestamp));
    return { relative: age === "just now" ? age : `${age} ago`, exact: new Date(timestamp).toLocaleString() };
  }

  renderTerminalSearchSnippets(match) {
    const snippets = document.createElement("div");
    snippets.className = "terminal-search-snippets";
    const matchingSnippets = (match?.snippets || []).filter((snippet) => this.terminalSearchSnippetMatchesQuery(snippet));
    for (const snippet of matchingSnippets.slice(0, 8)) {
      const row = document.createElement("div");
      row.className = "terminal-search-snippet";
      const heading = document.createElement("div");
      heading.className = "terminal-search-snippet-heading";
      const kind = document.createElement("span");
      kind.className = "terminal-search-snippet-kind";
      kind.textContent = snippet.kind === "name" ? "terminal name" : "conversation";
      heading.appendChild(kind);
      const timestamp = this.terminalSearchTimestampLabel(snippet.timestamp);
      if (timestamp.relative) {
        const age = document.createElement("span");
        age.className = "terminal-search-snippet-age";
        age.textContent = timestamp.relative;
        age.title = timestamp.exact;
        heading.appendChild(age);
      }
      if (snippet.result && snippet.source_path) {
        const expand = document.createElement("button");
        expand.type = "button";
        expand.className = "terminal-search-snippet-expand";
        expand.innerHTML = '<span class="codicon codicon-chevron-down"></span>';
        expand.title = "Show surrounding context";
        expand.setAttribute("aria-label", expand.title);
        expand.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          void this.toggleTerminalSearchSnippetContext(row, snippet, expand);
        };
        heading.appendChild(expand);
      }
      const text = document.createElement(snippet.result ? "button" : "div");
      if (snippet.result) text.type = "button";
      text.className = "terminal-search-snippet-text";
      this.appendTerminalSearchHighlightedText(text, this.searchMatchText(snippet.text), this.terminalSearchText);
      if (snippet.result) {
        text.title = "Open this turn in the transcript";
        text.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          void this.openTerminalSearchTranscriptMatch(snippet);
        };
      }
      const context = document.createElement("div");
      context.className = "terminal-search-snippet-context hidden";
      row.append(heading, text, context);
      snippets.appendChild(row);
    }
    return snippets;
  }

  async toggleTerminalSearchSnippetContext(row, snippet, button) {
    const context = row.querySelector(".terminal-search-snippet-context");
    const expanded = button.getAttribute("aria-expanded") === "true";
    if (expanded) {
      context.classList.add("hidden");
      button.setAttribute("aria-expanded", "false");
      button.querySelector(".codicon").className = "codicon codicon-chevron-down";
      return;
    }
    context.classList.remove("hidden");
    button.setAttribute("aria-expanded", "true");
    button.querySelector(".codicon").className = "codicon codicon-chevron-up";
    if (context.dataset.loaded === "true") return;
    context.textContent = "loading context…";
    try {
      const params = new URLSearchParams({ source: snippet.source_path, line: String(snippet.line || 1), radius: "6",
        q: this.terminalSearchText, include_operations: String(this.historySearchOperations) });
      const response = await fetch(`/api/history-context?${params}`);
      if (!response.ok) throw new Error("history context unavailable");
      const payload = await response.json();
      context.textContent = "";
      context.dataset.loaded = "true";
      for (const line of payload.lines || []) {
        const contextLine = document.createElement("button");
        contextLine.type = "button";
        contextLine.className = "terminal-search-context-line" +
          (Number(line.line_no) === Number(payload.line_no) ? " target" : "");
        const contextTimestamp = this.terminalSearchTimestampLabel(line.timestamp);
        if (contextTimestamp.relative) {
          const age = document.createElement("span");
          age.className = "terminal-search-context-age";
          age.textContent = contextTimestamp.relative;
          age.title = contextTimestamp.exact;
          contextLine.appendChild(age);
        }
        const content = document.createElement("span");
        content.className = "terminal-search-context-text";
        this.appendTerminalSearchHighlightedText(content, this.searchMatchText(line.text), this.terminalSearchText);
        contextLine.appendChild(content);
        contextLine.title = "Open this turn in the transcript";
        contextLine.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          void this.openTerminalSearchTranscriptMatch({ ...snippet, line: line.line_no, text: line.text,
            timestamp: line.timestamp });
        };
        context.appendChild(contextLine);
      }
      if (!context.childElementCount) context.textContent = "no surrounding conversation available";
    } catch (error) {
      context.textContent = error.message || "history context unavailable";
    }
  }

  terminalSearchHoverPopup() {
    let popup = document.getElementById("terminal-search-hover-popup");
    if (popup) return popup;
    popup = document.createElement("div");
    popup.id = "terminal-search-hover-popup";
    popup.className = "hidden";
    popup.addEventListener("mouseenter", () => this.cancelTerminalSearchHoverHide());
    popup.addEventListener("mouseleave", () => this.scheduleTerminalSearchHoverHide());
    document.body.appendChild(popup);
    return popup;
  }

  showTerminalSearchHoverPopup(item, match) {
    if (!item?.isConnected || !match || !this.terminalSearchText.trim()) return;
    this.cancelTerminalSearchHoverHide();
    const snippets = this.renderTerminalSearchSnippets(match);
    if (!snippets.childElementCount) {
      this.hideTerminalSearchHoverPopup();
      return;
    }
    const popup = this.terminalSearchHoverPopup();
    popup.replaceChildren(snippets);
    popup.classList.remove("hidden");
    const bounds = item.getBoundingClientRect();
    const availableWidth = Math.max(320, window.innerWidth - bounds.right - 18);
    popup.style.width = `${Math.min(660, availableWidth)}px`;
    popup.style.left = `${Math.max(8, Math.min(window.innerWidth - popup.offsetWidth - 8, bounds.right + 7))}px`;
    popup.style.top = `${Math.max(8, Math.min(bounds.top, window.innerHeight - popup.offsetHeight - 8))}px`;
  }

  hideTerminalSearchHoverPopup() {
    this.cancelTerminalSearchHoverHide();
    document.getElementById("terminal-search-hover-popup")?.classList.add("hidden");
  }

  cancelTerminalSearchHoverHide() {
    clearTimeout(this.terminalSearchHoverHideTimer);
    this.terminalSearchHoverHideTimer = 0;
  }

  scheduleTerminalSearchHoverHide() {
    this.cancelTerminalSearchHoverHide();
    this.terminalSearchHoverHideTimer = window.setTimeout(() => this.hideTerminalSearchHoverPopup(), 320);
  }

  bindTerminalSearchHoverPopup(item, match) {
    if (!match) return;
    item.addEventListener("mouseenter", () => this.showTerminalSearchHoverPopup(item, match));
    item.addEventListener("mouseleave", () => this.scheduleTerminalSearchHoverHide());
    item.addEventListener("focus", () => this.showTerminalSearchHoverPopup(item, match));
    item.addEventListener("blur", () => this.scheduleTerminalSearchHoverHide());
  }

  terminalSearchRows() {
    return [...this.$("session-list").querySelectorAll(".session-item.terminal-search-match, .closed-item.terminal-search-match")];
  }

  moveTerminalSearchRow(direction) {
    const rows = this.terminalSearchRows();
    if (!rows.length) return;
    const current = rows.indexOf(document.activeElement);
    const start = current >= 0 ? current : this.terminalSearchFocusIndex;
    this.terminalSearchFocusIndex = (start + direction + rows.length) % rows.length;
    const row = rows[this.terminalSearchFocusIndex];
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }
}
