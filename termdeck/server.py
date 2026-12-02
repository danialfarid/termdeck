import asyncio
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import time
import uuid
from dataclasses import asdict, replace
from datetime import datetime, timezone
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
import httpx
from fastapi import FastAPI, HTTPException, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, ValidationError, model_validator

from termdeck import agents
from termdeck.access_control import DirectAccessMiddleware, DirectAccessPolicy
from termdeck.codex_model_catalog import CodexModelCatalog
from termdeck.config import TermdeckConfig
from termdeck.file_history_service import FileHistoryService
from termdeck.python_debugger import PythonDebugBridge
from termdeck.workspace_file_history import WorkspaceFileHistoryService
from termdeck.file_service import ProjectFileService
from filedeck.git_remote_service import GitRemoteService
from filedeck.git_service import FileDeckGitService
from filedeck.git_history_service import GitHistoryService
from filedeck.git_hunk_service import GitHunkService
from filedeck.git_mutation_service import GitMutationService
from filedeck.git_workflow_service import GitWorkflowService
from filedeck.github_pull_request_service import GitHubPullRequestService
from termdeck.history_index import HistorySearchIndex
from termdeck.lan_access import LanAccessManager
from termdeck.lsp_protocol import LanguageServerConnection, LanguageServerProtocolError, LanguageServerRequestError
from termdeck.lsp_service import LanguageServerManager, LanguageServerRegistry, LanguageServerUnavailableError
from termdeck.terminal_client_queue import TerminalClientQueue
from termdeck.lsp_workspace_edit import LspWorkspaceEditService
from termdeck.models import ApiFields, PromptDelivery, WsMessageFields
from termdeck.notifier import AgentNotifier
from termdeck.platform_paths import PlatformPaths
from termdeck.project_bundle import ProjectBundleService, ProjectBundleSession
from termdeck.remote_access import RemoteAccessManager, RemoteAccessStatus
from termdeck.remote_credentials import RemoteCredentialStore
from termdeck.search_service import ProjectSearchService
from termdeck.service_log import ServiceLogTrimmer
from termdeck.session_bundle import SessionBundleService
from termdeck.session_manager import TerminalSessionManager
from termdeck.settings_store import UiSettingsStore
from termdeck.state_backup import StateBackupManager
from termdeck.stats_service import ResourceStatsService
from termdeck.support_bundle import SupportBundleBuilder
from termdeck.update_check import UpdateCheckService
from termdeck.update_install import UpdateInstallService
from termdeck.transcript_service import TranscriptService
from termdeck.util import TimeUtil
from termdeck.worktree_service import GitWorktreeService, WorktreeFolderExists, WorktreeMetadata
from termdeck.worktree_registry import ProjectWorktree, WorktreeRegistry


class AgentHookRequest(BaseModel):
    """Claude Code hook payload, forwarded verbatim. Only session_id is used; the rest of the hook's
    fields (hook_event_name, cwd, transcript_path, message, ...) are accepted and ignored so a future
    Claude Code release adding fields cannot start rejecting hook posts."""

    model_config = ConfigDict(extra="ignore")
    session_id: str = ""


class CreateSessionRequest(BaseModel):
    description: str = ""
    command: str = ""
    cwd: str = ""
    title: str = ""
    project: str = ""
    model: str = ""
    model_name: str = ""
    additional_args: str = ""
    # Ask the agent for the start parameters that turn its own visual effects off, where it has any.
    disable_effects: bool = False
    permission: str = ""
    session_ref: str = ""
    after: str | None = None
    worktree: bool = False
    worktree_branch: str = ""
    worktree_base: str = ""
    worktree_id: str = ""
    # What the session is being made to do. Given one, this call makes the terminal and sends it, which
    # is the whole of what a separate "task" call was for.
    prompt: str = ""
    output_path: str = ""
    origin_session: str = ""
    fork: bool = False
    write_back: bool = False
    bracketed: bool = True


class RunTerminalTaskRequest(BaseModel):
    description: str = ""
    model: str = "codex"
    permission: str = "default"
    model_name: str = ""
    additional_args: str = ""
    title: str = ""
    cwd: str = ""
    project: str = ""
    prompt: str = ""
    command: str = ""
    output_path: str = ""
    session_ref: str = ""
    after: str | None = None
    origin_session: str = ""
    fork: bool = False
    write_back: bool = False
    bracketed: bool = True
    worktree: bool = False
    worktree_branch: str = ""
    worktree_base: str = ""
    worktree_id: str = ""


class ProjectRegistrationRequest(BaseModel):
    root: str
    name: str = ""


class WorktreeCreateRequest(BaseModel):
    project: str
    name: str = ""
    branch: str = ""
    base_ref: str = ""
    location: str = ""


class WorktreeDeleteRequest(BaseModel):
    project: str
    move_to_trash: bool = False


class SubmitPromptRequest(BaseModel):
    # A prompt always steers: it is submitted now and the agent changes direction. The steer and queue
    # fields that once asked to wait behind the current turn are gone; a caller still sending them is
    # ignored, not refused, and steers.
    text: str
    bracketed: bool = True


class FollowUpTaskPromptRequest(BaseModel):
    prompt: str
    bracketed: bool = True


class BatchTerminalSpec(BaseModel):
    description: str = ""
    name: str
    prompt: str | None = None
    cwd: str | None = None
    project: str | None = None
    model: str | None = None
    model_name: str | None = None
    additional_args: str | None = None
    permission: str | None = None
    session_ref: str | None = None
    bracketed: bool | None = None
    after: str | None = None
    worktree: bool | None = None
    worktree_branch: str | None = None
    worktree_base: str | None = None
    worktree_id: str | None = None


class BatchTerminalsRequest(BaseModel):
    terminals: list[BatchTerminalSpec]
    prompt: str = ""
    cwd: str = ""
    project: str = ""
    model: str = "codex"
    model_name: str = ""
    additional_args: str = ""
    permission: str = "default"
    bracketed: bool = True
    after: str | None = None
    origin_session: str = ""
    worktree: bool = False
    worktree_branch: str = ""
    worktree_base: str = ""
    worktree_id: str = ""


class RenameSessionRequest(BaseModel):
    title: str


class SessionDescriptionRequest(BaseModel):
    description: str
    append: bool = False


class SessionSpawnedByRequest(BaseModel):
    """Which terminal a terminal belongs under. Empty clears it, putting the terminal back in the list
    on its own -- also the way out of a parent chosen by mistake."""

    parent_session_id: str = ""


class ForkSessionRequest(BaseModel):
    title: str
    worktree: bool = False
    worktree_branch: str = ""
    worktree_base: str = ""
    worktree_id: str = "root"


class WorktreeFinishRequest(BaseModel):
    action: str
    target_branch: str = ""


class MoveSessionProjectRequest(BaseModel):
    project: str


class RestartSessionRequest(BaseModel):
    permission: str = ""
    # The model to restart under, blank to keep the one the command already names. Turned into start
    # parameters by the agent, so codex's "<model> <effort>" reaches its reasoning-effort override.
    model_name: str = ""
    # Ask the agent for the start parameters that turn its own visual effects off, where it has any.
    disable_effects: bool = False
    # Extra flags for the restarted command, in shell syntax. An option given here replaces the same
    # option already on the command rather than being appended twice.
    additional_args: str = ""


class SessionModelRequest(BaseModel):
    model_id: str
    reasoning_effort: str


class CloseSessionRequest(BaseModel):
    group_name: str = ""


class NotebookNote(BaseModel):
    note_id: str
    text: str = ""
    # Bumped on every write. A client sends back the revision its copy came from, and a write from an
    # older copy is refused rather than allowed to overwrite what it never saw.
    revision: int = 0


class SelectionCopy(BaseModel):
    """A piece of text someone copied, and when. Older settings hold bare strings; they load as text
    with no time, which reads as "copied at an unknown moment" rather than as the newest entry."""

    text: str
    copied_at_ms: int = 0

    @model_validator(mode="before")
    @classmethod
    def _from_text(cls, value: object) -> object:
        return {"text": value} if isinstance(value, str) else value


class OpenFileRequest(BaseModel):
    """One open file. The list belongs to the project, not to the window that happens to be writing it:
    a window sending its whole list back closed whatever the others had opened meanwhile."""

    root: str
    path: str
    mtime: str = ""
    git_status: str = ""


class SelectionCopyRequest(BaseModel):
    """One piece of copied text. Copies are added one at a time, never as a list: every window collects
    them, and a window sending its whole list back drops whatever the others copied meanwhile."""

    text: str
    copied_at_ms: int = 0


class NotebookNoteSaveRequest(BaseModel):
    text: str = ""
    # Absent means an older client that knows nothing of revisions; its write is taken as before.
    base_revision: int | None = None


class NotebookNoteCreateRequest(BaseModel):
    """A new note. ``note_id`` is optional: the server mints one when the caller has none of its own."""

    note_id: str = ""
    text: str = ""


class StateRecoveryRestoreRequest(BaseModel):
    snapshot: str


class StoredValueRequest(BaseModel):
    value: object


class TerminalGroupCreateRequest(BaseModel):
    group_id: str
    name: str
    collapsed: bool = False
    session_ids: list[str] = []
    anchor_token: str = ""
    after: bool = False


class TerminalGroupUpdateRequest(BaseModel):
    name: str | None = None
    collapsed: bool | None = None


class TerminalGroupMergeRequest(BaseModel):
    target_group_id: str


class SessionGroupAssignmentsRequest(BaseModel):
    assignments: dict[str, str | None]
    target_session_id: str = ""
    after: bool = False


class TerminalLayoutMoveRequest(BaseModel):
    token: str
    target_token: str = ""
    after: bool = False
    to_top: bool = False

    # A page built before the client stopped doing it sends `null` for a drop before a group label --
    # a boolean OR over a rect that a group has none of. Refusing it made the page reload the order it
    # had just changed, so the group moved and snapped back a second later, and every tab left open
    # since then -- a phone, a second window -- keeps doing that until it is reloaded. Null means before.
    @model_validator(mode="before")
    @classmethod
    def _null_means_before(cls, data: object) -> object:
        if isinstance(data, dict):
            data = {**data, **{key: False for key in ("after", "to_top") if data.get(key, False) is None}}
        return data


class SessionOrderMoveRequest(BaseModel):
    session_ids: list[str]
    target_session_id: str = ""
    after: bool = False


class SessionUnreadRequest(BaseModel):
    session_ids: list[str]
    unread: bool


class SessionViewModeRequest(BaseModel):
    mode: str


class FileOpRequest(BaseModel):
    root: str
    path: str
    new_name: str = ""
    destination: str = ""


class FileWriteRequest(BaseModel):
    root: str
    path: str
    content: str


class FileCreateRequest(BaseModel):
    root: str
    path: str
    directory: bool = False


class FileHistoryRestoreRequest(BaseModel):
    root: str
    path: str
    version_id: int


class GitPathsRequest(BaseModel):
    root: str
    paths: list[str]


class GitGraphRequest(BaseModel):
    root: str
    paths: list[str] = []
    limit: int = 100
    query: str = ""
    author: str = ""
    since: str = ""
    until: str = ""
    revision: str = ""


class GitCompareRequest(BaseModel):
    root: str
    base: str
    target: str
    path: str = ""
    previous_path: str = ""


class GitHunkActionRequest(BaseModel):
    root: str
    path: str
    scope: str
    hunk_id: str
    action: str


class GitCommitActionRequest(BaseModel):
    root: str
    commit_id: str
    action: str


class GitRebaseEntryRequest(BaseModel):
    commit_id: str
    action: str


class GitRebaseRequest(BaseModel):
    root: str
    base: str
    entries: list[GitRebaseEntryRequest]


class GitOperationActionRequest(BaseModel):
    root: str
    action: str


class GitIgnoreRequest(BaseModel):
    root: str
    path: str
    mode: str
    directory: bool = False


class GitHubPullRequestReviewRequest(BaseModel):
    root: str
    number: int
    action: str
    body: str = ""


class GitCommitRequest(BaseModel):
    root: str
    message: str


class GitBranchRequest(BaseModel):
    root: str
    name: str
    start_point: str = "HEAD"
    switch: bool = True


class GitSwitchRequest(BaseModel):
    root: str
    name: str


class GitStashRequest(BaseModel):
    root: str
    message: str = ""
    include_untracked: bool = True


class GitStashActionRequest(BaseModel):
    root: str
    reference: str
    action: str


class GitConflictRequest(BaseModel):
    root: str
    path: str
    resolution: str
    content: str | None = None


class GitWorktreeRequest(BaseModel):
    root: str
    action: str
    path: str = ""
    branch: str = ""
    create_branch: bool = True
    start_point: str = "HEAD"


class GitRemoteRequest(BaseModel):
    root: str
    action: str
    name: str = "origin"
    url: str = ""
    branch: str = ""
    set_upstream: bool = False


class GitCloneProjectRequest(BaseModel):
    url: str
    path: str
    branch: str = ""
    name: str = ""


class ReplaceRequest(BaseModel):
    root: str
    q: str
    glob: str = ""
    ignore: str = ""
    word: bool = False
    case_sensitive: bool = False
    regex: bool = False
    include_hidden: bool = False
    replacement: str = ""
    paths: list[str] = []


class NotebookTrashRequest(BaseModel):
    title: str
    content: str


class LspWorkspaceEditRequest(BaseModel):
    root: str
    edit: dict[str, object]


class LspCommandOverrideRequest(BaseModel):
    root: str = ""
    language: str
    command: str = ""


class LspEnabledRequest(BaseModel):
    enabled: bool


class LanAccessRequest(BaseModel):
    enabled: bool


class ProjectUiState(BaseModel):
    active_session_id: str = ""
    color: str = ""
    root_worktree_color: str = ""
    open_files: list[dict[str, str]] = []
    open_files_collapsed: bool = False
    recent_files_collapsed: bool = True
    recent_file_exclude_glob: str = "!*.json, !*.log, !*.csv"
    recently_opened_terminal_ids: list[str] = []
    session_order: list[str] = []
    # Retained solely so older settings files can be migrated by the client.
    pinned_sessions: list[str] = []
    pinned_groups: list[str] = []
    unread_sessions: list[str] = []
    terminal_groups: list[dict[str, str | bool]] = []
    session_groups: dict[str, str] = {}
    terminal_layout: list[str] = []
    session_view_modes: dict[str, str] = {}
    notebook_notes: list[NotebookNote] = []
    notebook_active_note_id: str = ""
    notebook_notes_initialized: bool = False
    notebook_text: str = ""
    selection_copy_history: list[SelectionCopy] = []
    selection_copy_history_initialized: bool = False


class UiSettings(BaseModel):
    sidebar_width: int = 250
    # Sidebar width while the files/search/git panel is open; 0 derives it from sidebar_width.
    files_panel_width: int = 0
    sidebar_font_size: int = 18
    project_font_size: int = 18
    terminal_font_size: int = 18
    ui_font_size: int = 11
    system_font_size: int = 13
    files_tab_font_size: int = 11
    viewer_font_size: int = 12
    code_font_size: int = 12
    diff_font_size: int = 13
    bottom_font_size: int = 14
    terminal_icon_size: int = 12
    active_session_id: str = ""
    open_files: list[dict[str, str]] = []
    project_state: dict[str, ProjectUiState] = {}
    theme: str = "dark"
    ignored_dirs: list[str] = []
    tree_font_size: int = 12
    hide_excluded: bool = True
    hide_dot_folders: bool = True
    file_tree_sort: str = "name"
    show_stats: bool = True
    show_mtime: bool = True
    show_git_status: bool = True
    editor_no_wrap: bool = False
    # What the visual-effects checkbox in the new-terminal and restart dialogs starts on. Remembered
    # like the model and the permission: turning an agent's effects off means off, not off once.
    disable_agent_effects: bool = False
    # Ceiling for the transcript search index, in MB; 0 uses the built-in default. 0 or less disables it.
    history_index_max_mb: int = 0
    search_glob: str = "!*.json, !*.csv, !*.log"
    tree_file_glob: str = ""
    search_file_glob: str = ""
    excluded_file_glob: str = "!*.json, !*.csv, !*.log"
    keybindings: dict[str, str] = {}
    vscode_keybindings: dict[str, str] = {}
    last_command: str = "codex"
    last_model: str = "codex"
    last_model_names: dict[str, str] = {}
    last_permissions: dict[str, str] = {}
    show_terminal_icons: bool = False
    terminal_icon_agents: dict[str, bool] = {}
    prompt_wrap_guard: bool = False
    history_mode: bool = False
    transcript_first_surface: str = "terminal"
    # Declared explicitly or it is silently dropped when settings are saved.
    tall_webgl: bool = True
    # Window for the sidebar's "recently used" terminal filter, in hours. Chosen from the small menu
    # under the filter button; the default covers a working day plus the evening before.
    recent_terminal_hours: int = 24
    # macOS user notifications on agent transitions (see notifier.AgentNotifier).
    notify_attention: bool = True
    notify_agent_idle: bool = True
    codex_capacity_retry: bool = False
    # "TermDeck MCP for spawned agents". Named for the curl guide it first switched, and kept so a saved
    # choice carries over; agents that cannot take the MCP tools still get the guide from it.
    agent_api_instructions_enabled: bool = True
    prompt_history: dict[str, list[str]] = {}
    md_prompt_queues: dict[str, list[str]] = {}
    md_prompt_drafts: dict[str, str] = {}
    selection_copy_history: list[SelectionCopy] = []
    notebook_open: bool = False
    notebook_left: int = -1
    notebook_preview: bool = False
    notebook_text: str = ""
    notebook_notes: list[NotebookNote] = []
    notebook_active_note_id: str = ""
    notebook_notes_initialized: bool = False
    show_terminal_age: bool = True
    sidebar_text_color: str = "#d5dbe5"
    side_full: bool = False
    side_split: float = 0.55
    side_split_user_set: bool = False
    search_scope: str = "project"
    recent_closed_files: list[dict[str, str]] = []
    worktree_ui_state: dict[str, dict[str, bool]] = {}
    selected_worktrees: dict[str, str] = {}
    worktree_roots: dict[str, str] = {}
    files_side_panel_last_tab: str = "project"
    file_search_history: list[dict[str, str | bool]] = []
    file_tab_max_visible: int = 20
    file_tab_order: str = "opened"
    lsp_enabled: bool = True
    lsp_command_overrides: dict[str, dict[str, str]] = {}
    lan_access_enabled: bool = False


class TermdeckServer:
    """HTTP + websocket surface of the mini terminal IDE: session CRUD API, static UI, one websocket per terminal.
    Terminal websocket protocol: server sends raw output as binary frames (scrollback replay first) and control
    events as JSON text frames; client sends JSON text frames for input and resize."""

    LAN_DISABLE_RESPONSE_DELAY_SECONDS = 0.25
    READ_ONLY_LSP_REQUEST_METHODS = frozenset({
        "textDocument/codeAction", "textDocument/definition", "textDocument/diagnostic", "textDocument/hover",
        "textDocument/prepareRename", "textDocument/references", "textDocument/rename", "workspace/symbol",
    })

    def __init__(self) -> None:
        self.server_instance_id = uuid.uuid4().hex
        self.state_backup = StateBackupManager(TermdeckConfig.DATA_DIR, TermdeckConfig.STATE_BACKUP_MAX_BYTES,
                                               TermdeckConfig.STATE_BACKUP_INTERVAL_SECONDS,
                                               TermdeckConfig.STATE_BACKUP_PREWRITE_INTERVAL_SECONDS)
        self.service_log = ServiceLogTrimmer(TermdeckConfig.SERVICE_LOG_MAX_BYTES,
                                             TermdeckConfig.SERVICE_LOG_KEEP_BYTES,
                                             TermdeckConfig.SERVICE_LOG_TRIM_INTERVAL_SECONDS)
        self.state_recovery = self.state_backup.recovery_status()
        self.recovery_mode = bool(self.state_recovery["required"])
        self.access_control = DirectAccessPolicy(TermdeckConfig.ACCESS_TOKEN, TermdeckConfig.READ_ONLY)
        self.update_check = UpdateCheckService(TermdeckConfig.UPDATE_CHECK_FILE, TermdeckConfig.UPDATE_CHECK_CACHE_SECONDS,
                                               TermdeckConfig.UPDATE_CHECK_TIMEOUT_SECONDS)
        self.codex_models = CodexModelCatalog()
        self.update_install = UpdateInstallService()
        self.manager: TerminalSessionManager | None = None
        if not self.recovery_mode:
            self.manager = TerminalSessionManager(self.state_backup)
        self.files = ProjectFileService()
        self.filedeck_git = FileDeckGitService()
        self.git_remotes = GitRemoteService()
        self.git_workflow = GitWorkflowService(self.filedeck_git, self.git_remotes)
        self.git_history = GitHistoryService()
        self.git_hunks = GitHunkService()
        self.git_mutations = GitMutationService()
        self.github_pull_requests = GitHubPullRequestService()
        self.worktrees = GitWorktreeService(TermdeckConfig.WORKTREES_DIR)
        self.worktree_registry = WorktreeRegistry(TermdeckConfig.WORKTREE_REGISTRY_FILE, self.state_backup, self.worktrees)
        self.file_history = WorkspaceFileHistoryService(TermdeckConfig.FILE_HISTORY_DIRECTORY,
                                                      TermdeckConfig.LEGACY_FILE_HISTORY_DATABASE)
        self.notebook_history = FileHistoryService(TermdeckConfig.NOTEBOOK_HISTORY_DATABASE,
                                                  TermdeckConfig.NOTEBOOK_HISTORY_MAX_VERSIONS_PER_NOTE)
        self.search = ProjectSearchService(self.files)
        self.stats = ResourceStatsService()
        self.transcripts = TranscriptService()
        self.session_bundles = SessionBundleService(TermdeckConfig.IMPORTED_TRANSCRIPTS_DIR)
        self.project_bundles = ProjectBundleService()
        # Read lazily: the settings store is built further down, and the index only asks for its ceiling
        # once it is running, which also means a changed setting applies without a restart.
        self.history_index = HistorySearchIndex(TermdeckConfig.HISTORY_INDEX_FILE,
                                                settings_reader=lambda: self.settings_store.load_shared())
        if self.manager is not None:
            self.manager.attach_transcript_service(self.transcripts)
            self.manager.attach_history_index(self.history_index)
        self.transcripts.add_file_change_listener(self.history_index.notify_file_changed)
        if self.manager is not None:
            self.transcripts.add_file_change_listener(self.manager.notify_agent_transcript_changed)
        self.settings_store = UiSettingsStore(TermdeckConfig.SETTINGS_FILE, self.state_backup)
        if self.manager is not None:
            self.manager.attach_notifier(AgentNotifier(self.settings_store.load))
            self.manager.attach_settings_reader(self.settings_store.load_shared)
        self.lsp_workspace_edits = LspWorkspaceEditService(self.files, self.file_history)
        self.language_servers = LanguageServerManager(
            self.files, self.lsp_workspace_edits, self._lsp_command_overrides, self._lsp_enabled,
            lambda: self.access_control.read_only)
        self.remote_access = RemoteAccessManager(
            relay_url=TermdeckConfig.REMOTE_SERVICE_URL, public_url=TermdeckConfig.REMOTE_PUBLIC_URL,
            local_url=f"http://127.0.0.1:{TermdeckConfig.PORT}",
            credential_store=RemoteCredentialStore(TermdeckConfig.REMOTE_CREDENTIALS_FILE),
            pair_poll_seconds=TermdeckConfig.REMOTE_PAIR_POLL_SECONDS,
            pair_timeout_seconds=TermdeckConfig.REMOTE_PAIR_TIMEOUT_SECONDS,
            reconnect_min_seconds=TermdeckConfig.REMOTE_RECONNECT_MIN_SECONDS,
            reconnect_max_seconds=TermdeckConfig.REMOTE_RECONNECT_MAX_SECONDS,
            http_timeout_seconds=TermdeckConfig.REMOTE_HTTP_TIMEOUT_SECONDS,
            demand_poll_seconds=TermdeckConfig.REMOTE_DEMAND_POLL_SECONDS,
            local_access_token=TermdeckConfig.ACCESS_TOKEN)
        self.lan_access: LanAccessManager | None = None
        self._lan_stop_task: asyncio.Task[None] | None = None
        self._state_backup_task: asyncio.Task | None = None
        self._service_log_task: asyncio.Task | None = None
        self._origin_delivery_locks: dict[str, asyncio.Lock] = {}
        self._task_delivery_jobs: set[asyncio.Task] = set()

    @asynccontextmanager
    async def _lifespan(self, _app: FastAPI) -> AsyncGenerator[None]:
        if self.recovery_mode:
            yield
            return
        self.state_backup.create_snapshot("startup", True)
        self._state_backup_task = asyncio.create_task(self.state_backup.run_periodic_snapshots())
        self.service_log.trim_if_oversized()
        self._service_log_task = asyncio.create_task(self.service_log.run_periodic_trims())
        await self.manager.startup_respawn_saved_sessions()
        self.manager.start_background_tasks()
        self.transcripts.start(asyncio.get_running_loop())
        self.history_index.start()
        await self.remote_access.start()
        if UiSettings(**self.settings_store.load()).lan_access_enabled:
            try:
                await self._required_lan_access_manager().start()
            except (OSError, RuntimeError) as lan_error:
                self._required_lan_access_manager().record_error(lan_error)
                print(f"termdeck local Wi-Fi listener failed: {lan_error}", flush=True)
        try:
            yield
        finally:
            await PythonDebugBridge.close_all()
            await self._cancel_pending_lan_stop()
            await self._required_lan_access_manager().stop()
            await self.remote_access.stop()
            for background_task in (self._state_backup_task, self._service_log_task):
                if background_task is not None:
                    background_task.cancel()
                    try:
                        await background_task
                    except asyncio.CancelledError:
                        pass
            self.history_index.stop()
            self.transcripts.stop()
            self.manager.stop_background_tasks()
            self.manager.detach_for_shutdown()
            await self.language_servers.shutdown()
            self.state_backup.create_snapshot("shutdown", True)
            self.files.close()

    def build_app(self) -> FastAPI:
        app = FastAPI(lifespan=self._lifespan)
        app.add_middleware(DirectAccessMiddleware, policy=self.access_control)
        self.lan_access = LanAccessManager(app, TermdeckConfig.LAN_PORT, TermdeckConfig.UVICORN_LOG_LEVEL)
        app.middleware("http")(self._no_cache_middleware)
        app.mount(TermdeckConfig.STATIC_ROUTE, StaticFiles(directory=TermdeckConfig.STATIC_DIR), name=TermdeckConfig.STATIC_NAME)
        app.mount(TermdeckConfig.FILEDECK_STATIC_ROUTE, StaticFiles(directory=TermdeckConfig.FILEDECK_STATIC_DIR),
                  name=TermdeckConfig.FILEDECK_STATIC_NAME)
        app.mount(TermdeckConfig.FILEBROWSER_STATIC_ROUTE, StaticFiles(directory=TermdeckConfig.FILEBROWSER_STATIC_DIR),
                  name=TermdeckConfig.FILEBROWSER_STATIC_NAME)
        app.get("/", response_model=None)(self._index)
        app.get(TermdeckConfig.API_HEALTH_ROUTE, response_model=None)(self._health)
        app.get(TermdeckConfig.ACCESS_PAGE_ROUTE, response_model=None)(self._access_page)
        app.get(TermdeckConfig.API_ACCESS_STATUS_ROUTE, response_model=None)(self._access_status)
        app.post(TermdeckConfig.API_ACCESS_LOGIN_ROUTE, response_model=None)(self._access_login)
        app.post(TermdeckConfig.API_ACCESS_LOGOUT_ROUTE, response_model=None)(self._access_logout)
        app.get(TermdeckConfig.API_UPDATE_STATUS_ROUTE, response_model=None)(self._update_status)
        app.get("/api/update/install", response_model=None)(self._update_install_status)
        app.post("/api/update/install", response_model=None)(self._start_update_install)
        app.get(TermdeckConfig.LLMS_ROUTE, response_model=None)(self._llms_document)
        app.get(TermdeckConfig.PROJECT_PAGE_ROUTE, response_model=None)(self._project_page)
        app.get(TermdeckConfig.PROJECT_NAVIGATION_PAGE_ROUTE, response_model=None)(self._project_navigation_page)
        app.get(TermdeckConfig.FILEDECK_PAGE_ROUTE, response_model=None)(self._filedeck_page)
        app.get(TermdeckConfig.FILEDECK_NAVIGATION_PAGE_ROUTE, response_model=None)(self._filedeck_navigation_page)
        app.get(TermdeckConfig.GIT_PAGE_ROUTE, response_model=None)(self._filedeck_page)
        app.get(TermdeckConfig.GIT_NAVIGATION_PAGE_ROUTE, response_model=None)(self._filedeck_navigation_page)
        app.get(TermdeckConfig.API_STATE_RECOVERY_ROUTE, response_model=None)(self._state_recovery_status)
        app.post(TermdeckConfig.API_STATE_RECOVERY_RESTORE_ROUTE, response_model=None)(self._restore_state_recovery)
        app.get(TermdeckConfig.API_PROJECTS_ROUTE, response_model=None)(self._list_projects)
        app.post(TermdeckConfig.API_PROJECTS_ROUTE, response_model=None)(self._add_project)
        app.get(TermdeckConfig.API_WORKTREES_ROUTE, response_model=None)(self._list_worktrees)
        app.get(TermdeckConfig.API_WORKTREE_BRANCHES_ROUTE, response_model=None)(self._list_worktree_branches)
        app.post(TermdeckConfig.API_WORKTREES_ROUTE, response_model=None)(self._add_worktree)
        app.delete(TermdeckConfig.API_WORKTREE_ROUTE, response_model=None)(self._delete_worktree)
        app.post(TermdeckConfig.API_PROJECT_FOLDER_PICKER_ROUTE, response_model=None)(self._pick_project_folder)
        app.post(TermdeckConfig.API_WORKTREE_FOLDER_PICKER_ROUTE, response_model=None)(self._pick_worktree_folder)
        app.get(TermdeckConfig.API_AGENTS_ROUTE, response_model=None)(self._list_agent_clis)
        app.get(TermdeckConfig.API_AGENT_SESSIONS_ROUTE, response_model=None)(self._list_agent_sessions)
        app.get(TermdeckConfig.API_CODEX_MODELS_ROUTE, response_model=None)(self._list_codex_models)
        app.get(TermdeckConfig.API_AGENT_MODELS_ROUTE, response_model=None)(self._list_agent_models)
        app.get(TermdeckConfig.API_SESSIONS_ROUTE, response_model=None)(self._list_sessions)
        app.post(TermdeckConfig.API_PROJECT_SESSIONS_ROUTE, response_model=None)(self._create_project_session)
        app.post(TermdeckConfig.API_SESSIONS_ROUTE, response_model=None)(self._create_session)
        app.get(TermdeckConfig.API_SESSION_EXPORT_ROUTE, response_model=None)(self._export_session)
        app.post(TermdeckConfig.API_SESSION_IMPORT_ROUTE, response_model=None)(self._import_session)
        app.get(TermdeckConfig.API_PROJECT_EXPORT_ROUTE, response_model=None)(self._export_project)
        app.post(TermdeckConfig.API_PROJECT_IMPORT_ROUTE, response_model=None)(self._import_project)
        app.post(TermdeckConfig.API_ARCHIVE_INSPECT_ROUTE, response_model=None)(self._inspect_import_archive)
        app.post(TermdeckConfig.API_SESSIONS_TASK_ROUTE, response_model=None)(self._run_terminal_task)
        app.post(TermdeckConfig.API_SESSIONS_BATCH_ROUTE, response_model=None)(self._launch_terminal_batch)
        # The names they had when making a session lived under `terminals`. Kept so nothing written
        # against them breaks; they are the same calls.
        app.post(TermdeckConfig.API_TERMINAL_TASK_ROUTE, response_model=None)(self._run_terminal_task)
        app.post(TermdeckConfig.API_TERMINAL_TASK_PROMPT_ROUTE, response_model=None)(self._follow_up_task_prompt)
        app.post(TermdeckConfig.API_TERMINALS_BATCH_ROUTE, response_model=None)(self._launch_terminal_batch)
        app.post(TermdeckConfig.API_SESSION_STOP_ROUTE, response_model=None)(self._stop_session)
        app.post(TermdeckConfig.API_SESSION_ATTENTION_ROUTE, response_model=None)(self._dismiss_session_attention)
        app.post(TermdeckConfig.API_SESSION_RESTART_ROUTE, response_model=None)(self._restart_session)
        app.post(TermdeckConfig.API_SESSION_MODEL_ROUTE, response_model=None)(self._change_session_model)
        app.post(TermdeckConfig.API_SESSION_FORK_ROUTE, response_model=None)(self._fork_session)
        app.get(TermdeckConfig.API_SESSION_WORKTREE_REVIEW_ROUTE, response_model=None)(self._review_worktree)
        app.post(TermdeckConfig.API_SESSION_WORKTREE_FINISH_ROUTE, response_model=None)(self._finish_worktree)
        app.post(TermdeckConfig.API_SESSION_RENAME_ROUTE, response_model=None)(self._rename_session)
        app.post(TermdeckConfig.API_SESSION_DESCRIPTION_ROUTE, response_model=None)(self._set_session_description)
        app.post(TermdeckConfig.API_SESSION_SPAWNED_BY_ROUTE, response_model=None)(self._set_session_spawned_by)
        app.post(TermdeckConfig.API_SESSION_PROJECT_ROUTE, response_model=None)(self._move_session_to_project)
        app.get(TermdeckConfig.API_SESSION_STATUS_ROUTE, response_model=None)(self._session_status)
        app.get(TermdeckConfig.API_SESSION_CHILDREN_STATUS_ROUTE, response_model=None)(self._session_children_status)
        app.get(TermdeckConfig.API_SESSION_DRAFT_HISTORY_ROUTE, response_model=None)(self._draft_history)
        app.get(TermdeckConfig.API_SESSION_DRAFT_VERSION_ROUTE, response_model=None)(self._draft_version)
        app.get(TermdeckConfig.API_SESSION_TASK_STATUS_ROUTE, response_model=None)(self._session_status)
        app.get(TermdeckConfig.API_SESSION_FINAL_RESPONSE_ROUTE, response_model=None)(self._session_final_response)
        app.get(TermdeckConfig.API_SESSION_RESPONSE_ROUTE, response_model=None)(self._session_response)
        app.get(TermdeckConfig.API_SESSION_LAST_TURN_ROUTE, response_model=None)(self._session_last_turn)
        app.get(TermdeckConfig.API_SESSION_TASK_RESULT_ROUTE, response_model=None)(self._session_last_turn)
        app.post(TermdeckConfig.API_SESSION_PROMPT_ROUTE, response_model=None)(self._submit_prompt)
        app.post(TermdeckConfig.API_SESSION_INTERRUPT_ROUTE, response_model=None)(self._interrupt_session)
        app.post(TermdeckConfig.API_SESSION_ESCAPE_ROUTE, response_model=None)(self._escape_session)
        app.post(TermdeckConfig.API_AGENT_HOOK_ROUTE, response_model=None)(self._agent_hook)
        app.post(TermdeckConfig.API_KILL_ALL_TERMINALS_ROUTE, response_model=None)(self._kill_all_terminals)
        app.post(TermdeckConfig.API_KILL_STALE_TERMINALS_ROUTE, response_model=None)(self._kill_stale_terminals)
        app.post(TermdeckConfig.API_SERVER_RESTART_ROUTE, response_model=None)(self._restart_server)
        app.get(TermdeckConfig.API_TERMINAL_PROCESSES_ROUTE, response_model=None)(self._terminal_process_report)
        app.post(TermdeckConfig.API_RECLAIM_ORPHAN_TERMINALS_ROUTE, response_model=None)(self._reclaim_orphan_terminals)
        app.get(TermdeckConfig.API_SESSION_USAGE_ROUTE, response_model=None)(self._session_usage)
        app.get(TermdeckConfig.API_SESSION_HISTORY_ROUTE, response_model=None)(self._session_history)
        app.get(TermdeckConfig.API_SESSION_HISTORY_PAGE_ROUTE, response_model=None)(self._session_history_page)
        app.get(TermdeckConfig.API_TERMINAL_LAYOUT_ROUTE, response_model=None)(self._get_terminal_layout)
        app.get(TermdeckConfig.API_TERMINAL_GROUPS_ROUTE, response_model=None)(self._get_terminal_groups)
        app.post(TermdeckConfig.API_TERMINAL_GROUPS_ROUTE, response_model=None)(self._create_terminal_group)
        app.patch(TermdeckConfig.API_TERMINAL_GROUP_ROUTE, response_model=None)(self._update_terminal_group)
        app.delete(TermdeckConfig.API_TERMINAL_GROUP_ROUTE, response_model=None)(self._delete_terminal_group)
        app.post(TermdeckConfig.API_TERMINAL_GROUP_MERGE_ROUTE, response_model=None)(self._merge_terminal_group)
        app.put(TermdeckConfig.API_SESSION_GROUP_ASSIGNMENTS_ROUTE, response_model=None)(self._put_session_group_assignments)
        app.patch(TermdeckConfig.API_TERMINAL_LAYOUT_MOVE_ROUTE, response_model=None)(self._move_terminal_layout_item)
        app.patch(TermdeckConfig.API_SESSION_ORDER_MOVE_ROUTE, response_model=None)(self._move_session_order_items)
        app.put(TermdeckConfig.API_SESSION_UNREAD_ROUTE, response_model=None)(self._put_session_unread)
        app.post(TermdeckConfig.API_RECENTLY_OPENED_TERMINAL_ROUTE, response_model=None)(self._record_recently_opened_terminal)
        app.put(TermdeckConfig.API_SESSION_VIEW_MODE_ROUTE, response_model=None)(self._put_session_view_mode)
        app.get(TermdeckConfig.API_OPEN_FILES_ROUTE, response_model=None)(self._list_open_files)
        app.post(TermdeckConfig.API_OPEN_FILES_ROUTE, response_model=None)(self._open_project_file)
        app.delete(TermdeckConfig.API_OPEN_FILES_ROUTE, response_model=None)(self._close_project_file)
        app.get(TermdeckConfig.API_PROJECT_STATE_FIELD_ROUTE, response_model=None)(self._get_project_state_field)
        app.put(TermdeckConfig.API_PROJECT_STATE_FIELD_ROUTE, response_model=None)(self._put_project_state_field)
        app.get(TermdeckConfig.API_TERMINAL_SEARCH_ROUTE, response_model=None)(self._search_terminal_buffers)
        app.get(TermdeckConfig.API_HISTORY_SEARCH_ROUTE, response_model=None)(self._search_history)
        app.get(TermdeckConfig.API_HISTORY_CONTEXT_ROUTE, response_model=None)(self._history_context)
        app.get(TermdeckConfig.API_SESSION_ROUTE, response_model=None)(self._get_session)
        app.delete(TermdeckConfig.API_SESSION_ROUTE, response_model=None)(self._delete_session)
        app.get(TermdeckConfig.API_CLOSED_ROUTE, response_model=None)(self._list_closed)
        app.post(TermdeckConfig.API_CLOSED_REOPEN_ROUTE, response_model=None)(self._reopen_closed)
        app.delete(TermdeckConfig.API_CLOSED_ITEM_ROUTE, response_model=None)(self._purge_closed)
        app.get(TermdeckConfig.API_SETTINGS_ROUTE, response_model=None)(self._get_settings)
        app.put(TermdeckConfig.API_SETTINGS_ROUTE, response_model=None)(self._replace_settings)
        app.patch(TermdeckConfig.API_SETTINGS_ROUTE, response_model=None)(self._patch_settings)
        app.get(TermdeckConfig.API_SETTING_ENTRY_ROUTE, response_model=None)(self._get_setting_entry)
        app.put(TermdeckConfig.API_SETTING_ENTRY_ROUTE, response_model=None)(self._put_setting_entry)
        app.delete(TermdeckConfig.API_SETTING_ENTRY_ROUTE, response_model=None)(self._delete_setting_entry)
        app.get(TermdeckConfig.API_SETTING_ROUTE, response_model=None)(self._get_setting)
        app.put(TermdeckConfig.API_SETTING_ROUTE, response_model=None)(self._put_setting)
        app.delete(TermdeckConfig.API_SETTING_ROUTE, response_model=None)(self._delete_setting)
        app.get(TermdeckConfig.API_REMOTE_STATUS_ROUTE, response_model=None)(self._remote_status)
        app.post(TermdeckConfig.API_REMOTE_PAIR_ROUTE, response_model=None)(self._remote_pair)
        app.post(TermdeckConfig.API_REMOTE_DISCONNECT_ROUTE, response_model=None)(self._remote_disconnect)
        app.get(TermdeckConfig.API_LAN_STATUS_ROUTE, response_model=None)(self._lan_status)
        app.put(TermdeckConfig.API_LAN_ACCESS_ROUTE, response_model=None)(self._set_lan_access)
        app.post(TermdeckConfig.API_NOTEBOOK_TRASH_ROUTE, response_model=None)(self._trash_notebook_note)
        app.get(TermdeckConfig.API_NOTEBOOK_COPIES_ROUTE, response_model=None)(self._list_selection_copies)
        app.post(TermdeckConfig.API_NOTEBOOK_COPIES_ROUTE, response_model=None)(self._record_selection_copy)
        app.get(TermdeckConfig.API_NOTEBOOK_NOTES_ROUTE, response_model=None)(self._list_notebook_notes)
        app.post(TermdeckConfig.API_NOTEBOOK_NOTES_ROUTE, response_model=None)(self._create_notebook_note)
        app.get(TermdeckConfig.API_NOTEBOOK_NOTE_ROUTE, response_model=None)(self._read_notebook_note)
        app.get(TermdeckConfig.API_NOTEBOOK_NOTE_HISTORY_ROUTE, response_model=None)(self._notebook_note_history)
        app.get(TermdeckConfig.API_NOTEBOOK_NOTE_VERSION_ROUTE, response_model=None)(self._notebook_note_version)
        app.put(TermdeckConfig.API_NOTEBOOK_NOTE_ROUTE, response_model=None)(self._save_notebook_note)
        app.delete(TermdeckConfig.API_NOTEBOOK_NOTE_ROUTE, response_model=None)(self._delete_notebook_note)
        app.get(TermdeckConfig.API_FILE_LIST_ROUTE, response_model=None)(self._list_files)
        app.get(TermdeckConfig.API_FILE_RECENT_ROUTE, response_model=None)(self._recent_files)
        app.get(TermdeckConfig.API_FILE_READ_ROUTE, response_model=None)(self._read_file)
        app.get(TermdeckConfig.API_FILE_MEDIA_ROUTE, response_model=None)(self._read_media_file)
        app.get(TermdeckConfig.API_FILE_EXISTS_ROUTE, response_model=None)(self._file_exists)
        app.post(TermdeckConfig.API_FILE_OPEN_EXTERNAL_ROUTE, response_model=None)(self._open_file_external)
        app.get(TermdeckConfig.API_FILE_SEARCH_ROUTE, response_model=None)(self._search_files)
        app.get(TermdeckConfig.API_FILE_FIND_ROUTE, response_model=None)(self._find_files)
        app.post(TermdeckConfig.API_FILE_HISTORY_RESTORE_ROUTE, response_model=None)(self._restore_file_history)
        app.get(TermdeckConfig.API_FILE_HISTORY_FILES_ROUTE, response_model=None)(self._file_history_files)
        app.get(TermdeckConfig.API_FILE_HISTORY_VERSION_ROUTE, response_model=None)(self._file_history_version)
        app.get(TermdeckConfig.API_FILE_HISTORY_ROUTE, response_model=None)(self._file_history)
        app.get(TermdeckConfig.API_FILE_GIT_HISTORY_ROUTE, response_model=None)(self._git_file_history)
        app.get(TermdeckConfig.API_FILE_GIT_HISTORY_VERSION_ROUTE, response_model=None)(self._git_file_history_version)
        app.get(TermdeckConfig.API_FILE_GIT_STATUS_ROUTE, response_model=None)(self._git_status)
        app.get(TermdeckConfig.API_FILE_GIT_BRANCH_ROUTE, response_model=None)(self._git_branch_state)
        app.get(TermdeckConfig.API_FILE_GIT_BLAME_ROUTE, response_model=None)(self._git_blame)
        app.get(TermdeckConfig.API_FILE_GIT_DIFF_ROUTE, response_model=None)(self._git_diff)
        app.get(TermdeckConfig.API_GIT_WORKFLOW_STATE_ROUTE, response_model=None)(self._git_workflow_state)
        app.post(TermdeckConfig.API_GIT_STAGE_ROUTE, response_model=None)(self._git_stage)
        app.post(TermdeckConfig.API_GIT_UNSTAGE_ROUTE, response_model=None)(self._git_unstage)
        app.post(TermdeckConfig.API_GIT_REVERT_ROUTE, response_model=None)(self._git_revert)
        app.get(TermdeckConfig.API_GIT_REVIEW_ROUTE, response_model=None)(self._git_review)
        app.post(TermdeckConfig.API_GIT_GRAPH_ROUTE, response_model=None)(self._git_graph)
        app.get(TermdeckConfig.API_GIT_COMMIT_DETAIL_ROUTE, response_model=None)(self._git_commit_detail)
        app.post(TermdeckConfig.API_GIT_COMMIT_ROUTE, response_model=None)(self._git_commit)
        app.post(TermdeckConfig.API_GIT_BRANCH_ROUTE, response_model=None)(self._git_create_branch)
        app.post(TermdeckConfig.API_GIT_SWITCH_ROUTE, response_model=None)(self._git_switch_branch)
        app.post(TermdeckConfig.API_GIT_STASH_ROUTE, response_model=None)(self._git_create_stash)
        app.post(TermdeckConfig.API_GIT_STASH_ACTION_ROUTE, response_model=None)(self._git_stash_action)
        app.post(TermdeckConfig.API_GIT_CONFLICT_ROUTE, response_model=None)(self._git_resolve_conflict)
        app.post(TermdeckConfig.API_GIT_WORKTREE_ROUTE, response_model=None)(self._git_worktree_action)
        app.post(TermdeckConfig.API_GIT_REMOTE_ROUTE, response_model=None)(self._git_remote_action)
        app.post(TermdeckConfig.API_GIT_CLONE_ROUTE, response_model=None)(self._git_clone_project)
        app.get(TermdeckConfig.API_GIT_REFS_ROUTE, response_model=None)(self._git_references)
        app.post(TermdeckConfig.API_GIT_COMPARE_ROUTE, response_model=None)(self._git_compare)
        app.post(TermdeckConfig.API_GIT_COMPARE_REVIEW_ROUTE, response_model=None)(self._git_compare_review)
        app.get(TermdeckConfig.API_GIT_DIVERGENCE_ROUTE, response_model=None)(self._git_divergence)
        app.get(TermdeckConfig.API_GIT_HUNKS_ROUTE, response_model=None)(self._git_hunks)
        app.post(TermdeckConfig.API_GIT_HUNK_ACTION_ROUTE, response_model=None)(self._git_hunk_action)
        app.post(TermdeckConfig.API_GIT_COMMIT_ACTION_ROUTE, response_model=None)(self._git_commit_action)
        app.get(TermdeckConfig.API_GIT_REBASE_PLAN_ROUTE, response_model=None)(self._git_rebase_plan)
        app.post(TermdeckConfig.API_GIT_REBASE_ROUTE, response_model=None)(self._git_rebase)
        app.get(TermdeckConfig.API_GIT_OPERATION_ROUTE, response_model=None)(self._git_operation)
        app.post(TermdeckConfig.API_GIT_OPERATION_ROUTE, response_model=None)(self._git_operation_action)
        app.post(TermdeckConfig.API_GIT_IGNORE_ROUTE, response_model=None)(self._git_ignore)
        app.get(TermdeckConfig.API_GITHUB_PULL_REQUESTS_ROUTE, response_model=None)(self._github_pull_request_list)
        app.get(TermdeckConfig.API_GITHUB_PULL_REQUEST_ROUTE, response_model=None)(self._github_pull_request_detail)
        app.get(TermdeckConfig.API_GITHUB_PULL_REQUEST_PATCH_ROUTE, response_model=None)(self._github_pull_request_patch)
        app.post(TermdeckConfig.API_GITHUB_PULL_REQUEST_REVIEW_ROUTE, response_model=None)(self._github_pull_request_review)
        app.post(TermdeckConfig.API_UPLOAD_ROUTE, response_model=None)(self._upload_file)
        app.post(TermdeckConfig.API_FILE_WRITE_ROUTE, response_model=None)(self._write_file)
        app.post(TermdeckConfig.API_FILE_CREATE_ROUTE, response_model=None)(self._create_file)
        app.post(TermdeckConfig.API_FILE_DUPLICATE_ROUTE, response_model=None)(self._duplicate_file)
        app.post(TermdeckConfig.API_FILE_REPLACE_ROUTE, response_model=None)(self._replace_in_files)
        app.post(TermdeckConfig.API_FILE_RENAME_ROUTE, response_model=None)(self._rename_file)
        app.post(TermdeckConfig.API_FILE_MOVE_ROUTE, response_model=None)(self._move_file)
        app.post(TermdeckConfig.API_FILE_DELETE_ROUTE, response_model=None)(self._delete_file)
        app.get(TermdeckConfig.API_LSP_STATUS_ROUTE, response_model=None)(self._lsp_status)
        app.put(TermdeckConfig.API_LSP_CONFIG_ROUTE, response_model=None)(self._put_lsp_config)
        app.put(TermdeckConfig.API_LSP_ENABLED_ROUTE, response_model=None)(self._put_lsp_enabled)
        app.post(TermdeckConfig.API_LSP_APPLY_WORKSPACE_EDIT_ROUTE, response_model=None)(self._apply_lsp_workspace_edit)
        app.get(TermdeckConfig.API_STATS_ROUTE, response_model=None)(self._resource_stats)
        app.post(TermdeckConfig.API_DIAGNOSTICS_ROUTE, response_model=None)(self._record_diagnostics)
        app.get(TermdeckConfig.API_SUPPORT_BUNDLE_ROUTE, response_model=None)(self._download_support_bundle)
        app.websocket(TermdeckConfig.STATUS_WS_ROUTE)(self._ws_status)
        app.websocket(TermdeckConfig.FILE_TREE_WS_ROUTE)(self._ws_file_tree)
        app.websocket(TermdeckConfig.TRANSCRIPT_WS_ROUTE)(self._ws_transcript)
        app.websocket(TermdeckConfig.LSP_WS_ROUTE)(self._ws_lsp)
        app.websocket("/ws/python-debug")(PythonDebugBridge.serve)
        app.websocket("/ws/python-debug/ssh/session")(PythonDebugBridge.serve)
        app.websocket(TermdeckConfig.WS_ROUTE)(self._ws_terminal)
        app.websocket(TermdeckConfig.WS_ROUTE + "/debug")(self._ws_terminal_debug)
        return app

    async def _list_closed(self, project: str = "", worktree_id: str = "") -> list[dict[str, object]]:
        return list(self.manager.list_closed_sessions(project or None, worktree_id or None))

    async def _reopen_closed(self, session_id: str) -> dict[str, object]:
        group_id = self.manager.closed_session_group_id(session_id)
        try:
            ms = self.manager.reopen_closed_session(session_id)
        except KeyError as missing:
            raise HTTPException(status_code=404, detail=session_id) from missing
        self._restore_session_group(ms, group_id)
        self._broadcast_project_state_snapshot(ms.record.project, ms.record.worktree_id)
        return self.manager.session_summary(ms)

    def _restore_session_group(self, ms: object, group_id: str) -> None:
        """Put a reopened terminal back in the group it was closed from, if that group is still there.

        A terminal came back at the end of the list instead, with no sign of where it used to live,
        because its assignment was dropped when it closed.
        """
        if not group_id:
            return
        record = ms.record
        settings, key, state = self._project_state_context(record.project, record.worktree_id)
        if not any(str(group.get("id", "")) == group_id for group in state.terminal_groups):
            return
        state.session_groups = {**state.session_groups, record.session_id: group_id}
        settings.project_state[key] = state
        self.settings_store.save(settings.model_dump())

    async def _purge_closed(self, session_id: str) -> dict[str, object]:
        closed = next((item for item in self.manager.list_closed_sessions(None)
                       if str(item.get("session_id", "")) == session_id), None)
        self.manager.purge_closed_session(session_id)
        if closed is not None:
            self._broadcast_project_state_snapshot(str(closed.get("project", "")),
                                                    str(closed.get("worktree_id") or "root"))
        return {ApiFields.DELETED: session_id}

    async def _get_settings(self) -> dict[str, object]:
        return UiSettings(**self.settings_store.load()).model_dump()

    def _validated_setting_payload(self, setting_name: str, value: object) -> dict[str, object]:
        if setting_name not in UiSettings.model_fields or setting_name == "project_state":
            raise HTTPException(status_code=404, detail=f"unknown setting: {setting_name}")
        current = self.settings_store.load()
        current[setting_name] = value
        try:
            return self._preserve_active_layout_entries(UiSettings(**current).model_dump())
        except ValidationError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    def _synchronize_agent_api_instruction_setting(self, payload: dict[str, object]) -> None:
        if self.manager is not None:
            self.manager.synchronize_agent_api_instructions(bool(payload["agent_api_instructions_enabled"]))

    async def _get_setting(self, setting_name: str) -> dict[str, object]:
        if setting_name not in UiSettings.model_fields or setting_name == "project_state":
            raise HTTPException(status_code=404, detail=f"unknown setting: {setting_name}")
        settings = UiSettings(**self.settings_store.load())
        return {"name": setting_name, "value": getattr(settings, setting_name)}

    async def _put_setting(self, request: StoredValueRequest, setting_name: str) -> dict[str, object]:
        previous_enabled = UiSettings(**self.settings_store.load()).agent_api_instructions_enabled
        payload = self._validated_setting_payload(setting_name, request.value)
        self.settings_store.save(payload)
        if setting_name == "agent_api_instructions_enabled" and payload["agent_api_instructions_enabled"] != previous_enabled:
            self._synchronize_agent_api_instruction_setting(payload)
        return {"name": setting_name, "value": payload[setting_name]}

    async def _delete_setting(self, setting_name: str) -> dict[str, object]:
        previous_enabled = UiSettings(**self.settings_store.load()).agent_api_instructions_enabled
        defaults = UiSettings().model_dump()
        if setting_name not in defaults or setting_name == "project_state":
            raise HTTPException(status_code=404, detail=f"unknown setting: {setting_name}")
        payload = self._validated_setting_payload(setting_name, defaults[setting_name])
        self.settings_store.save(payload)
        if setting_name == "agent_api_instructions_enabled" and payload["agent_api_instructions_enabled"] != previous_enabled:
            self._synchronize_agent_api_instruction_setting(payload)
        return {"name": setting_name, "value": payload[setting_name]}

    async def _get_setting_entry(self, setting_name: str, entry_key: str) -> dict[str, object]:
        setting = (await self._get_setting(setting_name))["value"]
        if not isinstance(setting, dict):
            raise HTTPException(status_code=409, detail=f"setting is not keyed: {setting_name}")
        if entry_key not in setting:
            raise HTTPException(status_code=404, detail=entry_key)
        return {"name": setting_name, "entry_key": entry_key, "value": setting[entry_key]}

    async def _put_setting_entry(self, request: StoredValueRequest, setting_name: str, entry_key: str) -> dict[str, object]:
        if setting_name not in UiSettings.model_fields:
            raise HTTPException(status_code=404, detail=f"unknown setting: {setting_name}")
        settings = UiSettings(**self.settings_store.load())
        current = getattr(settings, setting_name, None)
        if setting_name == "project_state" or not isinstance(current, dict):
            raise HTTPException(status_code=409, detail=f"setting is not keyed: {setting_name}")
        updated = dict(current)
        updated[entry_key] = request.value
        payload = self._validated_setting_payload(setting_name, updated)
        self.settings_store.save(payload)
        return {"name": setting_name, "entry_key": entry_key, "value": payload[setting_name][entry_key]}

    async def _delete_setting_entry(self, setting_name: str, entry_key: str) -> dict[str, object]:
        if setting_name not in UiSettings.model_fields:
            raise HTTPException(status_code=404, detail=f"unknown setting: {setting_name}")
        settings = UiSettings(**self.settings_store.load())
        current = getattr(settings, setting_name, None)
        if setting_name == "project_state" or not isinstance(current, dict):
            raise HTTPException(status_code=409, detail=f"setting is not keyed: {setting_name}")
        updated = dict(current)
        updated.pop(entry_key, None)
        payload = self._validated_setting_payload(setting_name, updated)
        self.settings_store.save(payload)
        return {"name": setting_name, "entry_key": entry_key, "deleted": True}

    async def _remote_status(self) -> RemoteAccessStatus:
        return self.remote_access.status()

    async def _remote_pair(self) -> RemoteAccessStatus:
        try:
            return await self.remote_access.begin_pairing()
        except httpx.HTTPError as remote_error:
            raise HTTPException(status_code=502, detail=str(remote_error)) from remote_error

    async def _remote_disconnect(self) -> RemoteAccessStatus:
        try:
            return await self.remote_access.disconnect()
        except httpx.HTTPError as remote_error:
            raise HTTPException(status_code=502, detail=str(remote_error)) from remote_error

    def _required_lan_access_manager(self) -> LanAccessManager:
        if self.lan_access is None:
            raise RuntimeError("local Wi-Fi listener is not initialized")
        return self.lan_access

    async def _lan_status(self) -> dict[str, object]:
        enabled = UiSettings(**self.settings_store.load()).lan_access_enabled
        return await self._required_lan_access_manager().status(enabled)

    async def _set_lan_access(self, request: LanAccessRequest) -> dict[str, object]:
        if self.recovery_mode:
            raise HTTPException(status_code=409, detail="local Wi-Fi access is unavailable during state recovery")
        manager = self._required_lan_access_manager()
        if request.enabled:
            await self._cancel_pending_lan_stop()
            try:
                await manager.start()
            except (OSError, RuntimeError) as lan_error:
                manager.record_error(lan_error)
                raise HTTPException(status_code=409, detail=str(lan_error)) from lan_error
            payload = self._validated_setting_payload("lan_access_enabled", True)
            self.settings_store.save(payload)
            return await manager.status(True)
        payload = self._validated_setting_payload("lan_access_enabled", False)
        self.settings_store.save(payload)
        status = await manager.status(False)
        status["running"] = False
        if self._lan_stop_task is None or self._lan_stop_task.done():
            self._lan_stop_task = asyncio.create_task(self._stop_lan_access_after_response())
        return status

    async def _stop_lan_access_after_response(self) -> None:
        await asyncio.sleep(self.LAN_DISABLE_RESPONSE_DELAY_SECONDS)
        if UiSettings(**self.settings_store.load()).lan_access_enabled:
            return
        await self._required_lan_access_manager().stop()

    async def _cancel_pending_lan_stop(self) -> None:
        task = self._lan_stop_task
        self._lan_stop_task = None
        if task is None or task.done():
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    async def _put_settings(self, settings: UiSettings) -> dict[str, object]:
        previous_enabled = UiSettings(**self.settings_store.load()).agent_api_instructions_enabled
        payload = self._preserve_active_layout_entries(settings.model_dump())
        self.settings_store.save(payload)
        if payload["agent_api_instructions_enabled"] != previous_enabled:
            self._synchronize_agent_api_instruction_setting(payload)
        return payload

    async def _replace_settings(self, settings: UiSettings, replace: bool = False) -> dict[str, object]:
        if not replace:
            raise HTTPException(status_code=409, detail="full settings replacement requires ?replace=true")
        return await self._put_settings(settings)

    async def _patch_settings(self, incoming_settings: dict[str, object]) -> dict[str, object]:
        unknown_fields = set(incoming_settings) - set(UiSettings.model_fields)
        if unknown_fields:
            raise HTTPException(status_code=422, detail=f"unknown settings: {', '.join(sorted(unknown_fields))}")
        if "project_state" in incoming_settings:
            raise HTTPException(status_code=409, detail="project state must use /api/project-state/<field>")
        current_settings = self.settings_store.load()
        previous_enabled = UiSettings(**current_settings).agent_api_instructions_enabled
        merged_settings = {**current_settings, **incoming_settings}
        payload = self._preserve_active_layout_entries(UiSettings(**merged_settings).model_dump())
        self.settings_store.save(payload)
        if "agent_api_instructions_enabled" in incoming_settings and \
                payload["agent_api_instructions_enabled"] != previous_enabled:
            self._synchronize_agent_api_instruction_setting(payload)
        return payload

    def _preserve_active_layout_entries(self, incoming_payload: dict[str, object]) -> dict[str, object]:
        current_settings = UiSettings(**self.settings_store.load())
        incoming_settings = UiSettings(**incoming_payload)
        incoming_settings.lsp_enabled = current_settings.lsp_enabled
        incoming_settings.lsp_command_overrides = current_settings.lsp_command_overrides
        # The side panel is written one change at a time -- a move, a pin, an unread mark, each its own
        # request -- and never by a save of the whole settings. Taking the panel from one put back
        # whatever the sending page held: it kept the incoming order and only re-added what it lacked,
        # so a page with an older copy moved terminals back where they had been a moment before.
        incoming_settings.project_state = current_settings.project_state
        return incoming_settings.model_dump()

    async def _trash_notebook_note(self, request: NotebookTrashRequest) -> dict[str, str]:
        try:
            return {"trashed_to": self.files.move_notebook_note_to_trash(request.title, request.content)}
        except (OSError, PermissionError) as trash_error:
            raise HTTPException(status_code=500, detail=f"could not move note to Trash: {trash_error}") from trash_error

    async def _list_files(self, root: str, path: str = "") -> list[dict[str, object]]:
        try:
            return self.files.list_dir(root, path)
        except (ValueError, FileNotFoundError, NotADirectoryError, PermissionError) as list_error:
            raise HTTPException(status_code=404, detail=str(list_error)) from list_error

    async def _recent_files(self, root: str, path: str = "", limit: int = TermdeckConfig.RECENT_FILES_MAX_ENTRIES) -> list[dict[str, object]]:
        try:
            return await asyncio.to_thread(self.files.recent_files, root, path, limit)
        except (ValueError, FileNotFoundError, NotADirectoryError, PermissionError, OSError) as recent_error:
            raise HTTPException(status_code=404, detail=str(recent_error)) from recent_error

    async def _git_status(self, root: str, refresh: bool = False) -> dict[str, str]:
        try:
            return await asyncio.to_thread(self.files.git_statuses, root, refresh)
        except (ValueError, FileNotFoundError, NotADirectoryError, PermissionError, OSError) as git_error:
            raise HTTPException(status_code=404, detail=str(git_error)) from git_error

    async def _git_branch_state(self, root: str, limit: int = 100) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.filedeck_git.get_branch_state, base, limit)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as git_error:
            raise HTTPException(status_code=404, detail=str(git_error)) from git_error

    async def _git_blame(self, root: str, path: str) -> list[dict[str, str | int]]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.filedeck_git.get_blame, base, path)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as blame_error:
            raise HTTPException(status_code=404, detail=str(blame_error)) from blame_error

    async def _git_diff(self, root: str, path: str, commit: str = "") -> dict[str, str]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.filedeck_git.get_diff, base, path, commit)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as diff_error:
            raise HTTPException(status_code=404, detail=str(diff_error)) from diff_error

    async def _git_workflow_state(self, root: str, limit: int = 100) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            sessions = list(self.manager.list_sessions(None))
            state, operation, references = await asyncio.gather(
                asyncio.to_thread(self.git_workflow.get_state, base, sessions, limit),
                asyncio.to_thread(self.git_mutations.operation_state, base),
                asyncio.to_thread(self.git_history.list_references, base),
            )
            return {**state, "operation": operation, "references": references}
        except (ValueError, FileNotFoundError, NotADirectoryError, PermissionError, OSError,
                subprocess.SubprocessError) as git_error:
            raise HTTPException(status_code=404, detail=str(git_error)) from git_error

    async def _git_stage(self, request: GitPathsRequest) -> dict[str, bool]:
        await self._run_git_workflow_mutation(self.git_workflow.stage, request.root, request.paths)
        return {"staged": True}

    async def _git_unstage(self, request: GitPathsRequest) -> dict[str, bool]:
        await self._run_git_workflow_mutation(self.git_workflow.unstage, request.root, request.paths)
        return {"unstaged": True}

    async def _git_revert(self, request: GitPathsRequest) -> dict[str, object]:
        trashed_paths = await self._run_git_workflow_mutation(self.git_workflow.revert_paths_to_head, request.root,
                                                              request.paths, self.files.move_to_trash)
        return {"reverted": True, "trashed_paths": trashed_paths}

    async def _git_review(self, root: str, path: str, scope: str, revision: str = "", previous_path: str = "") -> dict[str, str]:
        try:
            base = self.files.resolve_confined(root, "")
            if scope == "commit":
                return await asyncio.to_thread(self.git_workflow.review_commit_file, base, path, revision, previous_path)
            return await asyncio.to_thread(self.git_workflow.review_file, base, path, scope)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as review_error:
            raise HTTPException(status_code=404, detail=str(review_error)) from review_error

    async def _git_graph(self, request: GitGraphRequest) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(request.root, "")
            repository_root = await asyncio.to_thread(self.git_workflow.repository_root, base)
            selected_paths: list[str] = []
            for path in request.paths:
                selected_path = self.files.resolve_confined(request.root, path)
                if not selected_path.is_relative_to(repository_root):
                    raise ValueError(f"path outside repository: {path}")
                selected_paths.append(str(selected_path.relative_to(repository_root)))
            graph = await asyncio.to_thread(self.git_workflow.commit_graph, repository_root, request.limit,
                                            selected_paths or None, request.query, request.author, request.since,
                                            request.until, request.revision)
            scope = "worktree" if not selected_paths else "file" if len(selected_paths) == 1 else "files"
            return {"scope": scope, "paths": selected_paths, "query": request.query.strip(),
                    "author": request.author.strip(), "since": request.since.strip(), "until": request.until.strip(),
                    "revision": request.revision.strip(),
                    "repository_root": str(repository_root), "graph": graph}
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as graph_error:
            raise HTTPException(status_code=404, detail=str(graph_error)) from graph_error

    async def _git_commit_detail(self, root: str, commit_id: str) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_workflow.commit_detail, base, commit_id)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as detail_error:
            raise HTTPException(status_code=404, detail=str(detail_error)) from detail_error

    async def _git_commit(self, request: GitCommitRequest) -> dict[str, str]:
        commit_id = await self._run_git_workflow_mutation(self.git_workflow.commit, request.root, request.message)
        return {"commit_id": str(commit_id)}

    async def _git_create_branch(self, request: GitBranchRequest) -> dict[str, str]:
        branch = await self._run_git_workflow_mutation(self.git_workflow.create_branch, request.root, request.name,
                                                       request.start_point, request.switch)
        return {"branch": str(branch)}

    async def _git_switch_branch(self, request: GitSwitchRequest) -> dict[str, str]:
        branch = await self._run_git_workflow_mutation(self.git_workflow.switch_branch, request.root, request.name)
        return {"branch": str(branch)}

    async def _git_create_stash(self, request: GitStashRequest) -> dict[str, str]:
        result = await self._run_git_workflow_mutation(self.git_workflow.create_stash, request.root, request.message,
                                                       request.include_untracked)
        return {"result": str(result)}

    async def _git_stash_action(self, request: GitStashActionRequest) -> dict[str, bool]:
        if request.action in {"apply", "pop"}:
            await self._run_git_workflow_mutation(self.git_workflow.apply_stash, request.root, request.reference,
                                                  request.action == "pop")
        elif request.action == "drop":
            await self._run_git_workflow_mutation(self.git_workflow.drop_stash, request.root, request.reference)
        else:
            raise HTTPException(status_code=400, detail=f"unknown stash action: {request.action}")
        return {"updated": True}

    async def _git_resolve_conflict(self, request: GitConflictRequest) -> dict[str, bool]:
        if request.resolution == "resolved" and request.content is not None:
            await self._write_file(FileWriteRequest(root=request.root, path=request.path, content=request.content))
        await self._run_git_workflow_mutation(self.git_workflow.resolve_conflict, request.root, request.path,
                                              request.resolution)
        return {"resolved": True}

    async def _git_worktree_action(self, request: GitWorktreeRequest) -> dict[str, object]:
        if request.action == "create":
            if not request.path or not request.branch:
                raise HTTPException(status_code=400, detail="worktree path and branch are required")
            worktree_path = self.files.resolve_confined(str(TermdeckConfig.FILE_ACCESS_ROOT), request.path)
            worktree = await self._run_git_workflow_mutation(self.git_workflow.create_worktree, request.root,
                                                             worktree_path, request.branch, request.create_branch,
                                                             request.start_point)
            repository_root = await asyncio.to_thread(self.git_workflow.repository_root,
                                                       self.files.resolve_confined(request.root, ""))
            project_entry = next((entry for entry in self.manager.registry.list_projects()
                                  if Path(entry["root"]).expanduser().resolve() == repository_root), None)
            if project_entry is not None:
                await asyncio.to_thread(self.worktree_registry.list_for_project, project_entry["name"],
                                        str(repository_root))
            return {"worktree": worktree}
        if request.action == "remove":
            worktree_path = self.files.resolve_confined(str(TermdeckConfig.FILE_ACCESS_ROOT), request.path)
            await self._run_git_workflow_mutation(self.git_workflow.remove_worktree, request.root, worktree_path)
            return {"removed": True}
        if request.action == "prune":
            await self._run_git_workflow_mutation(self.git_workflow.prune_worktrees, request.root)
            return {"pruned": True}
        raise HTTPException(status_code=400, detail=f"unknown worktree action: {request.action}")

    async def _git_remote_action(self, request: GitRemoteRequest) -> dict[str, bool | str | object]:
        if request.action == "add":
            remote = await self._run_git_workflow_mutation(self.git_remotes.add_remote, request.root,
                                                           request.name, request.url)
            return {"updated": True, "remote": remote}
        if request.action == "remove":
            await self._run_git_workflow_mutation(self.git_remotes.remove_remote, request.root, request.name)
        elif request.action == "fetch":
            await self._run_git_workflow_mutation(self.git_remotes.fetch_remote, request.root, request.name)
        elif request.action == "pull":
            await self._run_git_workflow_mutation(self.git_remotes.pull_remote, request.root, request.name,
                                                  request.branch)
        elif request.action == "push":
            await self._run_git_workflow_mutation(self.git_remotes.push_remote, request.root, request.name,
                                                  request.branch, request.set_upstream)
        else:
            raise HTTPException(status_code=400, detail=f"unknown remote action: {request.action}")
        return {"updated": True}

    async def _git_clone_project(self, request: GitCloneProjectRequest) -> dict[str, object]:
        try:
            destination = self.files.resolve_confined(str(TermdeckConfig.FILE_ACCESS_ROOT), request.path)
            cloned_path = await asyncio.to_thread(self.git_remotes.clone_remote_project, request.url, destination,
                                                  request.branch)
            project = self.manager.registry.add_project(cloned_path, request.name)
            return {"project": project, "path": str(cloned_path)}
        except (ValueError, FileNotFoundError, FileExistsError, NotADirectoryError, PermissionError, OSError,
                subprocess.SubprocessError) as clone_error:
            raise HTTPException(status_code=409, detail=str(clone_error)) from clone_error

    async def _git_references(self, root: str) -> list[dict[str, object]]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_history.list_references, base)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as reference_error:
            raise HTTPException(status_code=404, detail=str(reference_error)) from reference_error

    async def _git_compare(self, request: GitCompareRequest) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(request.root, "")
            return await asyncio.to_thread(self.git_history.compare_revisions, base, request.base, request.target)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as compare_error:
            raise HTTPException(status_code=404, detail=str(compare_error)) from compare_error

    async def _git_compare_review(self, request: GitCompareRequest) -> dict[str, str]:
        try:
            base = self.files.resolve_confined(request.root, "")
            return await asyncio.to_thread(self.git_history.review_comparison_file, base, request.path,
                                           request.previous_path, request.base, request.target)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as review_error:
            raise HTTPException(status_code=404, detail=str(review_error)) from review_error

    async def _git_divergence(self, root: str, remote: str = "", branch: str = "") -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_history.incoming_outgoing, base, remote, branch)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as divergence_error:
            raise HTTPException(status_code=404, detail=str(divergence_error)) from divergence_error

    async def _git_hunks(self, root: str, path: str) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_hunks.file_hunks, base, path)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as hunk_error:
            raise HTTPException(status_code=404, detail=str(hunk_error)) from hunk_error

    async def _git_hunk_action(self, request: GitHunkActionRequest) -> dict[str, object]:
        if request.action == "revert":
            try:
                current = self.files.read_file(request.root, request.path)
                self.file_history.observe_file(request.root, request.path, str(current["content"]))
            except (ValueError, FileNotFoundError, IsADirectoryError, PermissionError, OSError) as history_error:
                raise HTTPException(status_code=409, detail=str(history_error)) from history_error
        result = await self._run_git_workflow_mutation(self.git_hunks.apply_hunk_action, request.root, request.path,
                                                       request.scope, request.hunk_id, request.action)
        return dict(result)

    async def _git_commit_action(self, request: GitCommitActionRequest) -> dict[str, object]:
        result = await self._run_git_workflow_mutation(self.git_mutations.commit_action, request.root,
                                                       request.commit_id, request.action)
        return dict(result)

    async def _git_rebase_plan(self, root: str, limit: int = 12) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_mutations.rebase_plan, base, limit)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as rebase_error:
            raise HTTPException(status_code=404, detail=str(rebase_error)) from rebase_error

    async def _git_rebase(self, request: GitRebaseRequest) -> dict[str, object]:
        entries = [{"commit_id": entry.commit_id, "action": entry.action} for entry in request.entries]
        result = await self._run_git_workflow_mutation(self.git_mutations.interactive_rebase, request.root,
                                                       request.base, entries)
        return dict(result)

    async def _git_operation(self, root: str) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.git_mutations.operation_state, base)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as operation_error:
            raise HTTPException(status_code=404, detail=str(operation_error)) from operation_error

    async def _git_operation_action(self, request: GitOperationActionRequest) -> dict[str, object]:
        result = await self._run_git_workflow_mutation(self.git_mutations.operation_action, request.root, request.action)
        return dict(result)

    async def _git_ignore(self, request: GitIgnoreRequest) -> dict[str, str]:
        pattern = await self._run_git_workflow_mutation(self.git_mutations.update_gitignore, request.root,
                                                        request.path, request.mode, request.directory)
        return {"pattern": str(pattern)}

    async def _github_pull_request_list(self, root: str, state: str = "open", limit: int = 30) -> list[dict[str, object]]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.github_pull_requests.list_pull_requests, base, state, limit)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as pull_request_error:
            raise HTTPException(status_code=404, detail=str(pull_request_error)) from pull_request_error

    async def _github_pull_request_detail(self, root: str, number: int) -> dict[str, object]:
        try:
            base = self.files.resolve_confined(root, "")
            return await asyncio.to_thread(self.github_pull_requests.pull_request_detail, base, number)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as pull_request_error:
            raise HTTPException(status_code=404, detail=str(pull_request_error)) from pull_request_error

    async def _github_pull_request_patch(self, root: str, number: int) -> dict[str, str]:
        try:
            base = self.files.resolve_confined(root, "")
            patch = await asyncio.to_thread(self.github_pull_requests.pull_request_patch, base, number)
            return {"patch": patch}
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as pull_request_error:
            raise HTTPException(status_code=404, detail=str(pull_request_error)) from pull_request_error

    async def _github_pull_request_review(self, request: GitHubPullRequestReviewRequest) -> dict[str, bool]:
        await self._run_git_workflow_mutation(self.github_pull_requests.submit_review, request.root, request.number,
                                              request.action, request.body)
        return {"submitted": True}

    async def _run_git_workflow_mutation(self, operation: Callable[..., object], *arguments: object) -> object:
        try:
            base = self.files.resolve_confined(str(arguments[0]), "")
            result = await asyncio.to_thread(operation, base, *arguments[1:])
            self.files.invalidate_git_status(str(base))
            return result
        except (ValueError, FileNotFoundError, FileExistsError, NotADirectoryError, PermissionError, OSError,
                subprocess.SubprocessError) as git_error:
            raise HTTPException(status_code=409, detail=str(git_error)) from git_error

    async def _read_file(self, root: str, path: str) -> dict[str, object]:
        try:
            result = self.files.read_file(root, path)
            self.file_history.observe_file(root, path, str(result["content"]))
            return result
        except (ValueError, FileNotFoundError, IsADirectoryError, PermissionError) as read_error:
            raise HTTPException(status_code=404, detail=str(read_error)) from read_error

    # Raw bytes, so the headers matter as much as the allowlist behind it. nosniff keeps the browser from
    # re-deciding the type; the CSP and sandbox neutralise the one allowed type that can carry script
    # (SVG) if someone opens the URL directly instead of letting an <img> render it.
    MEDIA_RESPONSE_HEADERS = {
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; sandbox",
        "Cache-Control": "no-cache",
    }

    async def _read_media_file(self, root: str, path: str) -> FileResponse:
        try:
            target, content_type = self.files.media_file(root, path)
        except (FileNotFoundError, IsADirectoryError) as missing:
            raise HTTPException(status_code=404, detail=str(missing)) from missing
        except PermissionError as forbidden:
            raise HTTPException(status_code=403, detail=str(forbidden)) from forbidden
        except ValueError as unsupported:
            raise HTTPException(status_code=415, detail=str(unsupported)) from unsupported
        return FileResponse(target, media_type=content_type, headers=dict(self.MEDIA_RESPONSE_HEADERS),
                            content_disposition_type="inline")

    async def _file_exists(self, root: str, path: str) -> dict[str, bool]:
        try:
            return {"exists": self.files.file_exists(root, path)}
        except (ValueError, PermissionError):
            return {"exists": False}

    async def _open_file_external(self, request: FileOpRequest) -> dict[str, str]:
        try:
            path = await asyncio.to_thread(self.files.open_file_external, request.root, request.path)
            return {"path": path}
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as open_error:
            raise HTTPException(status_code=404, detail=str(open_error)) from open_error

    async def _search_files(self, root: str, q: str, glob: str = "", ignore: str = "", word: bool = False,
                            case_sensitive: bool = False, regex: bool = False, include_hidden: bool = False) -> list[dict[str, str | int]]:
        if not q.strip():
            return []
        try:
            return await self.search.search(root, q, glob, ignore, word, case_sensitive, regex, include_hidden)
        except (ValueError, FileNotFoundError, PermissionError) as search_error:
            raise HTTPException(status_code=404, detail=str(search_error)) from search_error

    async def _find_files(self, root: str, q: str, glob: str = "", ignore: str = "", case_sensitive: bool = False,
                          include_hidden: bool = False) -> list[dict[str, str | bool | int]]:
        try:
            return await self.search.find_files(root, q, ignore, glob, case_sensitive, include_hidden)
        except (ValueError, FileNotFoundError, PermissionError) as find_error:
            raise HTTPException(status_code=404, detail=str(find_error)) from find_error

    async def _resource_stats(self, session_id: str = "") -> dict[str, object]:
        sockets = self.manager.session_dtach_sockets()
        if session_id:
            socket = sockets.get(session_id)
            sockets = {session_id: socket} if socket else {}
        return await self.stats.sample(sockets)

    def _lsp_enabled(self) -> bool:
        return UiSettings(**self.settings_store.load()).lsp_enabled

    def _lsp_command_overrides(self) -> dict[str, dict[str, str]]:
        return UiSettings(**self.settings_store.load()).lsp_command_overrides

    async def _lsp_status(self, root: str = "") -> dict[str, object]:
        return self.language_servers.status(root)

    async def _put_lsp_enabled(self, request: LspEnabledRequest) -> dict[str, object]:
        settings = UiSettings(**self.settings_store.load())
        settings.lsp_enabled = request.enabled
        self.settings_store.save(settings.model_dump())
        if not request.enabled:
            await self.language_servers.shutdown()
        return self.language_servers.status()

    async def _put_lsp_config(self, request: LspCommandOverrideRequest) -> dict[str, object]:
        spec = LanguageServerRegistry.spec_for_setting_key(request.language)
        if spec is None:
            raise HTTPException(status_code=400, detail=f"unsupported language server: {request.language}")
        try:
            root = str(self.files.resolve_confined(request.root, "")) if request.root.strip() else ""
            if request.command.strip() and not shlex.split(request.command):
                raise ValueError("language server command cannot be empty")
        except (ValueError, FileNotFoundError, PermissionError, OSError) as config_error:
            raise HTTPException(status_code=400, detail=str(config_error)) from config_error
        settings = UiSettings(**self.settings_store.load())
        scope = root or LanguageServerRegistry.DEFAULT_OVERRIDE_SCOPE
        overrides = {key: dict(value) for key, value in settings.lsp_command_overrides.items()}
        scoped = dict(overrides.get(scope, {}))
        setting_key = LanguageServerRegistry.setting_key(spec)
        if request.command.strip():
            scoped[setting_key] = request.command.strip()
        else:
            scoped.pop(setting_key, None)
        if scoped:
            overrides[scope] = scoped
        else:
            overrides.pop(scope, None)
        settings.lsp_command_overrides = overrides
        self.settings_store.save(settings.model_dump())
        await self.language_servers.reload(root)
        return self.language_servers.status(root)

    async def _apply_lsp_workspace_edit(self, request: LspWorkspaceEditRequest) -> dict[str, object]:
        if not self._lsp_enabled():
            raise HTTPException(status_code=409, detail="language servers are disabled in settings")
        try:
            changed = self.lsp_workspace_edits.apply(request.root, request.edit)
            return {"changed": changed}
        except (ValueError, FileNotFoundError, IsADirectoryError, PermissionError, OSError, UnicodeDecodeError) as edit_error:
            raise HTTPException(status_code=400, detail=str(edit_error)) from edit_error

    async def _write_file(self, request: FileWriteRequest) -> dict[str, int]:
        try:
            current = self.files.read_file(request.root, request.path)
            self.file_history.observe_file(request.root, request.path, str(current["content"]))
            result = self.files.write_file(request.root, request.path, request.content)
            self.file_history.record_snapshot(request.root, request.path, request.content, "manual")
            return result
        except (ValueError, FileNotFoundError, PermissionError, OSError) as write_error:
            raise HTTPException(status_code=400, detail=str(write_error)) from write_error

    async def _create_file(self, request: FileCreateRequest) -> dict[str, str | bool]:
        try:
            return self.files.create_path(request.root, request.path, request.directory)
        except (ValueError, FileNotFoundError, FileExistsError, PermissionError, OSError) as create_error:
            raise HTTPException(status_code=400, detail=str(create_error)) from create_error

    async def _duplicate_file(self, request: FileOpRequest) -> dict[str, str]:
        try:
            return {"rel": self.files.duplicate_path(request.root, request.path, request.destination)}
        except (ValueError, FileNotFoundError, FileExistsError, PermissionError, OSError) as duplicate_error:
            raise HTTPException(status_code=400, detail=str(duplicate_error)) from duplicate_error

    async def _file_history(self, root: str, path: str) -> list[dict[str, object]]:
        try:
            return self.file_history.list_versions(root, path)
        except (ValueError, OSError) as history_error:
            raise HTTPException(status_code=400, detail=str(history_error)) from history_error

    async def _file_history_version(self, version_id: int, root: str) -> dict[str, object]:
        version = self.file_history.get_version(version_id, root)
        if version is None:
            raise HTTPException(status_code=404, detail="file history version not found")
        return version

    async def _file_history_files(self, root: str, q: str = "", offset: int = 0, limit: int = 50) -> dict[str, object]:
        try:
            return await asyncio.to_thread(self.file_history.list_files, root, q, offset, limit)
        except (ValueError, OSError) as history_error:
            raise HTTPException(status_code=400, detail=str(history_error)) from history_error

    async def _git_file_history(self, root: str, path: str, limit: int = 50) -> list[dict[str, str]]:
        try:
            base = self.files.resolve_confined(root, "")
            result = await asyncio.to_thread(self._run_git_history_log, base, path, max(1, min(limit, 100)))
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as history_error:
            raise HTTPException(status_code=400, detail=str(history_error)) from history_error
        return result

    @staticmethod
    def _run_git_history_log(base: Path, path: str, limit: int) -> list[dict[str, str]]:
        result = subprocess.run(
            ["git", "-C", str(base), "log", "--follow", "--format=%H%x00%h%x00%an%x00%ad%x00%s",
             "--date=iso-strict", "-n", str(limit), "--", path],
            capture_output=True, text=True, timeout=10, check=False,
        )
        if result.returncode != 0:
            raise OSError(result.stderr.strip() or "git history unavailable")
        commits = []
        for line in result.stdout.splitlines():
            fields = line.split("\x00", 4)
            if len(fields) != 5:
                continue
            commits.append({"commit_id": fields[0], "short_id": fields[1], "author": fields[2],
                            "committed_at": fields[3], "message": fields[4]})
        return commits

    async def _git_file_history_version(self, commit_id: str, root: str, path: str) -> dict[str, str]:
        if not re.fullmatch(r"[0-9a-fA-F]{7,64}", commit_id):
            raise HTTPException(status_code=400, detail="invalid git commit id")
        try:
            base = self.files.resolve_confined(root, "")
            content = await asyncio.to_thread(self._run_git_history_version, base, path, commit_id)
        except (ValueError, FileNotFoundError, PermissionError, OSError, subprocess.SubprocessError) as version_error:
            raise HTTPException(status_code=404, detail=str(version_error)) from version_error
        return {"commit_id": commit_id, "root": str(base), "path": path, "content": content}

    @staticmethod
    def _run_git_history_version(base: Path, path: str, commit_id: str) -> str:
        result = subprocess.run(["git", "-C", str(base), "show", f"{commit_id}:{path}"],
                                capture_output=True, timeout=10, check=False)
        if result.returncode != 0:
            raise FileNotFoundError(result.stderr.decode(errors="replace").strip() or "git file version unavailable")
        return result.stdout.decode("utf-8", errors="replace")

    async def _restore_file_history(self, request: FileHistoryRestoreRequest) -> dict[str, object]:
        try:
            version = self.file_history.get_version(request.version_id, request.root)
            if version is None or not self.file_history.version_belongs_to_file(request.version_id, request.root, request.path):
                raise FileNotFoundError(f"file history version not found: {request.version_id}")
            current = self.files.read_file(request.root, request.path)
            self.file_history.observe_file(request.root, request.path, str(current["content"]))
            result = self.files.write_file(request.root, request.path, str(version["content"]))
            self.file_history.record_snapshot(request.root, request.path, str(version["content"]), "restore")
            return {**result, "version_id": request.version_id}
        except (ValueError, FileNotFoundError, PermissionError, OSError) as restore_error:
            raise HTTPException(status_code=400, detail=str(restore_error)) from restore_error

    async def _replace_in_files(self, request: ReplaceRequest) -> dict[str, int]:
        if not request.q.strip():
            raise HTTPException(status_code=400, detail="empty query")
        try:
            return await self.search.replace_all(request.root, request.q, request.glob, request.ignore,
                                                 request.word, request.case_sensitive, request.regex,
                                                 request.replacement, request.paths, request.include_hidden)
        except (ValueError, FileNotFoundError, PermissionError, re.error) as replace_error:
            raise HTTPException(status_code=400, detail=str(replace_error)) from replace_error

    async def _upload_file(self, file: UploadFile) -> dict[str, str]:
        data = await file.read()
        try:
            return {"path": self.files.save_upload(file.filename or "", data)}
        except (ValueError, OSError) as upload_error:
            raise HTTPException(status_code=400, detail=str(upload_error)) from upload_error

    async def _rename_file(self, request: FileOpRequest) -> dict[str, str]:
        try:
            return {"new_name": self.files.rename_path(request.root, request.path, request.new_name)}
        except (ValueError, FileNotFoundError, PermissionError, OSError) as rename_error:
            raise HTTPException(status_code=400, detail=str(rename_error)) from rename_error

    async def _move_file(self, request: FileOpRequest) -> dict[str, str]:
        try:
            return {"rel": self.files.move_path(request.root, request.path, request.destination)}
        except (ValueError, FileNotFoundError, PermissionError, OSError) as move_error:
            raise HTTPException(status_code=400, detail=str(move_error)) from move_error

    async def _delete_file(self, request: FileOpRequest) -> dict[str, str]:
        try:
            return {"trashed_to": self.files.move_to_trash(request.root, request.path)}
        except (ValueError, FileNotFoundError, PermissionError, OSError) as delete_error:
            raise HTTPException(status_code=400, detail=str(delete_error)) from delete_error

    async def _no_cache_middleware(self, request: Request, call_next: Callable) -> Response:
        response = await call_next(request)
        if not request.url.path.startswith("/static/vendor/"):
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        return response

    async def _access_page(self, request: Request, next: str = "/") -> Response:
        return_path = self.access_control.safe_return_path(next)
        if not self.access_control.authentication_enabled or self.access_control.scope_is_authenticated(request.scope):
            return RedirectResponse(return_path, status_code=303)
        return self.access_control.login_page(return_path)

    async def _health(self) -> dict[str, str]:
        """Liveness for the freeze watchdog: cheap, and only meaningful if the event loop still turns.

        It deliberately touches nothing that can block -- no disk, no subprocess, no session lock. A
        wedged deck fails this by never answering at all, which is the whole signal; a handler that could
        itself hang on the thing that wedged the server would report the freeze as a healthy 200 or hang
        alongside it. The body is a constant for the same reason it is exempt from access control: the
        answer is that a reply arrived, so there is nothing here worth telling an unauthenticated caller.
        """
        return {"status": "ok"}

    async def _access_status(self, request: Request) -> dict[str, bool]:
        return {"authentication_enabled": self.access_control.authentication_enabled,
                "authenticated": self.access_control.scope_is_authenticated(request.scope),
                "read_only": self.access_control.read_only}

    async def _access_login(self, request: Request, next: str = "/") -> Response:
        return_path = self.access_control.safe_return_path(next)
        json_request = request.headers.get("content-type", "").split(";", 1)[0].strip() == "application/json"
        if json_request:
            try:
                payload = await request.json()
            except json.JSONDecodeError as error:
                raise HTTPException(status_code=400, detail="access login body must be JSON") from error
            token = str(payload.get("token") or "") if isinstance(payload, dict) else ""
        else:
            form = await request.form()
            token = str(form.get("token") or "")
        if not self.access_control.token_matches(token):
            if json_request:
                return JSONResponse({"detail": "invalid TermDeck access token"}, status_code=401)
            response = self.access_control.login_page(return_path, invalid_token=True)
            response.status_code = 401
            return response
        response = JSONResponse({"authenticated": True, "read_only": self.access_control.read_only}) \
            if json_request else RedirectResponse(return_path, status_code=303)
        self.access_control.set_browser_cookie(response)
        return response

    async def _access_logout(self) -> Response:
        response = RedirectResponse(TermdeckConfig.ACCESS_PAGE_ROUTE, status_code=303)
        self.access_control.delete_browser_cookie(response)
        return response

    async def _update_status(self, force: bool = False) -> dict[str, object]:
        from termdeck import __version__

        status = await self.update_check.status(__version__, force)
        status["installation"] = UpdateInstallService.installation_plan()
        return status

    async def _update_install_status(self) -> dict[str, str | int | None]:
        return self.update_install.status()

    async def _start_update_install(self, request: Request) -> dict[str, str | int | None]:
        if self.access_control.read_only:
            raise HTTPException(status_code=403, detail="TermDeck is running in read-only mode")
        if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise HTTPException(status_code=415, detail="Update requests require application/json")
        try:
            return self.update_install.start()
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    async def _index(self) -> FileResponse:
        index_file = "recovery.html" if self.recovery_mode else TermdeckConfig.INDEX_FILE
        return FileResponse(TermdeckConfig.STATIC_DIR / index_file)

    async def _llms_document(self) -> FileResponse:
        return FileResponse(TermdeckConfig.LLMS_FILE, media_type="text/plain; charset=utf-8")

    async def _project_page(self, project_name: str) -> FileResponse | RedirectResponse:
        if self.recovery_mode:
            return FileResponse(TermdeckConfig.STATIC_DIR / "recovery.html")
        if self.manager.registry.root_for(project_name) is None:
            return self._all_projects_redirect()
        return FileResponse(TermdeckConfig.STATIC_DIR / TermdeckConfig.INDEX_FILE)

    @staticmethod
    def _all_projects_redirect() -> RedirectResponse:
        # An address naming a project this deck does not have -- a stale bookmark, a link from another
        # machine, a typo -- lands on the all-projects root rather than a JSON 404 the reader cannot act
        # on. The path is relative on purpose: through the remote relay the browser's origin is the
        # relay's, and a relative Location keeps it there.
        return RedirectResponse("/", status_code=302)

    async def _project_navigation_page(self, project_name: str, navigation_path: str) -> FileResponse:
        return await self._project_page(project_name)

    async def _filedeck_page(self, project_name: str) -> FileResponse | RedirectResponse:
        if self.recovery_mode:
            return FileResponse(TermdeckConfig.STATIC_DIR / "recovery.html")
        if self.manager.registry.root_for(project_name) is None:
            return self._all_projects_redirect()
        return FileResponse(TermdeckConfig.STATIC_DIR / TermdeckConfig.INDEX_FILE)

    async def _filedeck_navigation_page(self, project_name: str, navigation_path: str) -> FileResponse:
        return await self._filedeck_page(project_name)

    async def _state_recovery_status(self) -> dict[str, object]:
        return self.state_backup.recovery_status()

    async def _restore_state_recovery(self, request: StateRecoveryRestoreRequest) -> dict[str, object]:
        if not self.recovery_mode:
            raise HTTPException(status_code=409, detail="state recovery is not required")
        try:
            restored = self.state_backup.restore_snapshot(request.snapshot)
        except ValueError as restore_error:
            raise HTTPException(status_code=400, detail=str(restore_error)) from restore_error
        asyncio.create_task(self._restart_after_state_recovery())
        return {"restored": [path.name for path in restored], "restart_scheduled": True}

    @staticmethod
    async def _restart_after_state_recovery() -> None:
        await asyncio.sleep(0.25)
        os.kill(os.getpid(), signal.SIGTERM)

    async def _list_projects(self) -> list[dict[str, str]]:
        return self.manager.registry.list_projects()

    async def _add_project(self, request: ProjectRegistrationRequest) -> dict[str, str]:
        try:
            return self.manager.registry.add_project(request.root, request.name)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    async def _list_worktrees(self, project: str = "") -> list[dict[str, str | bool]]:
        project_name = project.strip()
        if not project_name:
            return []
        root = self.manager.registry.root_for(project_name)
        if root is None:
            raise HTTPException(status_code=404, detail=project_name)
        try:
            return [record.to_dict() for record in self.worktree_registry.list_for_project(project_name, root)]
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    async def _list_worktree_branches(self, project: str = "") -> dict[str, str | list[str]]:
        project_name = project.strip()
        if not project_name:
            return {"current": "", "branches": [], "default_location": ""}
        root = self.manager.registry.root_for(project_name)
        if root is None:
            raise HTTPException(status_code=404, detail=project_name)
        try:
            current, branches = self.worktrees.list_local_branch_names(root)
            return {"current": current, "branches": branches,
                    "default_location": str(self.worktrees.default_project_worktree_parent(root))}
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    async def _add_worktree(self, request: WorktreeCreateRequest) -> dict[str, str | bool]:
        project = request.project.strip()
        root = self.manager.registry.root_for(project)
        if root is None:
            raise HTTPException(status_code=404, detail=project)
        try:
            self.worktrees.repository_root(root)
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409,
                                detail=f"project '{project}' is not a Git repository; select the folder containing .git") from error
        title = request.name.strip() or request.branch.strip() or request.base_ref.strip() or "worktree"
        commands: list[str] = []
        try:
            record = self.worktree_registry.create(project, root, title, request.branch, request.base_ref,
                                                   request.location, commands)
            return {**record.to_dict(), "commands": commands}
        except WorktreeFolderExists as error:
            # Structured so the dialog can offer the folder that is in the way, when it is already a
            # worktree of this repository, instead of only reporting the clash.
            existing = next((record for record in self.worktree_registry.list_for_project(project, root)
                             if record.path == error.path), None)
            raise HTTPException(status_code=409, detail={
                "error": "worktree_folder_exists", "message": str(error), "path": error.path,
                "worktree_id": existing.worktree_id if existing else "",
                "worktree_name": existing.name if existing else "",
                "worktree_branch": existing.branch if existing else "",
                "commands": commands,
            }) from error
        except (ValueError, OSError) as error:
            # A bad folder, a taken branch name or a bad base ref each explain themselves; only the
            # probe above means "this project is not a repository".
            raise HTTPException(status_code=409,
                                detail={"error": "worktree_failed", "message": str(error),
                                        "commands": commands}) from error

    async def _delete_worktree(self, worktree_id: str, request: WorktreeDeleteRequest) -> dict[str, object]:
        project = request.project.strip()
        root = self.manager.registry.root_for(project)
        if root is None:
            raise HTTPException(status_code=404, detail=project)
        open_sessions = [session for session in self.manager.list_sessions(project, worktree_id)
                         if str(session.get("worktree_id") or "root") == worktree_id]
        closed_sessions = [session for session in self.manager.list_closed_sessions(project, worktree_id)
                           if str(session.get("worktree_id") or "root") == worktree_id]
        if open_sessions or closed_sessions:
            raise HTTPException(status_code=409, detail="close or purge terminals in this worktree before deleting it")
        try:
            return self.worktree_registry.delete(project, root, worktree_id, request.move_to_trash)
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @staticmethod
    async def _choose_folder(prompt: str) -> str | None:
        """Native folder chooser. None means the person cancelled."""
        if not PlatformPaths.IS_MACOS:
            raise HTTPException(status_code=501, detail="native folder selection is only available on macOS desktop mode")
        picker_script = f'POSIX path of (choose folder with prompt "{prompt}")'
        try:
            result = await asyncio.to_thread(
                subprocess.run,
                ["/usr/bin/osascript", "-e", picker_script],
                capture_output=True, text=True, timeout=120, check=False,
            )
        except subprocess.TimeoutExpired as error:
            raise HTTPException(status_code=504, detail="native folder selection timed out") from error
        except OSError as error:
            raise HTTPException(status_code=500, detail=f"native folder selection failed: {error}") from error
        if result.returncode != 0:
            if "User canceled" in result.stderr or "User canceled" in result.stdout:
                return None
            detail = result.stderr.strip() or "native folder selection failed"
            raise HTTPException(status_code=500, detail=detail)
        return result.stdout.strip() or None

    async def _pick_project_folder(self) -> dict[str, object]:
        root = await self._choose_folder("Choose TermDeck project folder")
        if root is None:
            return {"cancelled": True}
        try:
            project = self.manager.registry.add_project(root)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        return {"cancelled": False, "project": project}

    async def _pick_worktree_folder(self) -> dict[str, object]:
        folder = await self._choose_folder("Choose the folder to create the worktree in")
        if folder is None:
            return {"cancelled": True}
        return {"cancelled": False, "location": folder.rstrip("/") or folder}

    @staticmethod
    async def _list_agent_clis() -> dict[str, dict[str, object]]:
        return {kind: agent.client_descriptor() for kind, agent in agents.AGENT_CLIS.items() if agent.launcher_visible}

    async def _list_agent_sessions(self, model: str = "", cwd: str = "") -> list[dict[str, str]]:
        """Named sessions the given agent could resume in this directory.

        Feeds the create dialog, which offers these beside TermDeck's own terminals and resolves a
        typed name against them. Only Claude answers here: Codex resolves a name to its saved thread
        itself when the command is built, and the other agents take an id only.
        """
        directory = cwd.strip()
        if not directory or agents.resolve_model_alias(model.strip().strip("\"'").lower()) != agents.ClaudeCli.kind:
            return []
        return await asyncio.to_thread(self.manager._tracker.claude_resumable_sessions, Path(directory).expanduser())

    async def _list_sessions(self, project: str = "", worktree_id: str = "") -> list[dict[str, object]]:
        return self.manager.list_sessions(project or None, worktree_id or None)

    async def _get_session(self, session_id: str) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        return self.manager.session_summary_by_id(session_id)

    async def _inspect_import_archive(self, file: UploadFile) -> dict[str, object]:
        archive_bytes = await file.read(TermdeckConfig.PROJECT_BUNDLE_MAX_BYTES + 1)
        try:
            archive_format = await asyncio.to_thread(self.project_bundles.archive_format, archive_bytes)
            if archive_format == self.project_bundles.FORMAT:
                bundle = await asyncio.to_thread(self.project_bundles.read, archive_bytes)
                return {"archive_type": "sessions", "sessions": len(bundle.sessions),
                        "source_project": bundle.project_name, "worktrees": len(bundle.worktrees)}
            bundle = await asyncio.to_thread(self.session_bundles.read, archive_bytes)
            return {"archive_type": "legacy-session", "sessions": 1,
                    "title": str(bundle.session.get("title") or "session"), "worktrees": 1}
        except (ValueError, OSError) as inspect_error:
            raise HTTPException(status_code=400, detail=str(inspect_error)) from inspect_error

    @staticmethod
    def _single_session_export_state(state: ProjectUiState, session_id: str) -> ProjectUiState:
        group_id = state.session_groups.get(session_id, "")
        groups = [group for group in state.terminal_groups if str(group.get("id") or "") == group_id]
        layout = [f"group:{group_id}" if group_id else f"session:{session_id}"]
        return ProjectUiState(
            active_session_id=session_id, color=state.color, root_worktree_color=state.root_worktree_color,
            recently_opened_terminal_ids=[session_id], session_order=[session_id],
            unread_sessions=[session_id] if session_id in state.unread_sessions else [], terminal_groups=groups,
            session_groups={session_id: group_id} if group_id else {}, terminal_layout=layout,
            session_view_modes={session_id: state.session_view_modes[session_id]}
            if session_id in state.session_view_modes else {})

    async def _export_session(self, session_id: str) -> Response:
        from termdeck import __version__

        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        record, replay_kind, replay = self.manager.session_bundle_state(session_id)
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        turns = await asyncio.to_thread(self.transcripts.transcript_for, agent_kind, cwd, agent_session_id)
        project_root = record.get("worktree_path") or self.manager.registry.root_for(str(record.get("project") or "")) \
            or record.get("cwd") or TermdeckConfig.DEFAULT_CWD
        _session_filename, session_archive = await asyncio.to_thread(
            self.session_bundles.build, __version__, record, Path(str(project_root)), turns, replay_kind, replay)
        project_name = str(record.get("project") or "session")
        worktree_id = str(record.get("worktree_id") or "root")
        root = self.manager.registry.root_for(project_name) or str(project_root)
        try:
            worktrees = self.worktree_registry.list_for_project(project_name, root)
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        selected_worktree = next((worktree for worktree in worktrees if worktree.worktree_id == worktree_id), None)
        exported_worktrees = [{"id": worktree_id,
                               "name": selected_worktree.name if selected_worktree else worktree_id,
                               "branch": selected_worktree.branch if selected_worktree else str(record.get("worktree_branch") or ""),
                               "base_ref": selected_worktree.base_ref if selected_worktree else "",
                               "base_commit": selected_worktree.base_commit if selected_worktree else "",
                               "is_root": worktree_id == "root"}]
        settings = UiSettings(**self.settings_store.load())
        state = settings.project_state.get(self._project_state_key(project_name, worktree_id), ProjectUiState())
        export_state = self._single_session_export_state(state, session_id)
        filename, archive = await asyncio.to_thread(
            self.project_bundles.build, __version__, project_name, exported_worktrees,
            {worktree_id: export_state.model_dump()}, [ProjectBundleSession(session_id, worktree_id, session_archive)],
            str(record.get("title") or "session"))
        return Response(archive, media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})

    async def _import_session(self, file: UploadFile, project: str = "", worktree_id: str = "root",
                              trusted: bool = False) -> dict[str, object]:
        if not trusted:
            raise HTTPException(status_code=400, detail="trusted=true is required because opening an imported session may run its saved command")
        archive_bytes = await file.read(TermdeckConfig.SESSION_BUNDLE_MAX_BYTES + 1)
        imported_transcript_id: str | None = None
        session_id = uuid.uuid4().hex[:12]
        try:
            bundle = await asyncio.to_thread(self.session_bundles.read, archive_bytes)
            project_name, selected = self._selected_worktree(project, "", worktree_id)
            root = Path(selected.path if selected else self.manager.registry.root_for(project_name) or "").resolve()
            relative_cwd = Path(str(bundle.session.get("cwd_relative") or "."))
            candidate_cwd = (root / relative_cwd).resolve()
            cwd = candidate_cwd if candidate_cwd.is_relative_to(root) and candidate_cwd.is_dir() else root
            imported_transcript_id = await asyncio.to_thread(
                self.session_bundles.store_imported_transcript, session_id, bundle.transcript)
            worktree = selected.metadata() if selected else None
            ms = self.manager.import_session_bundle(
                session_id, bundle.session, cwd, project_name, worktree, worktree_id,
                imported_transcript_id, bundle.replay_kind, bundle.replay)
        except (ValueError, OSError) as import_error:
            if imported_transcript_id:
                self.session_bundles.remove_imported_transcript(session_id)
            raise HTTPException(status_code=400, detail=str(import_error)) from import_error
        return {"imported": True, "starts_when_opened": True, "session": self.manager.session_summary(ms)}

    async def _export_project(self, project: str) -> Response:
        from termdeck import __version__

        project_name = project.strip()
        root = self.manager.registry.root_for(project_name)
        if not project_name or root is None:
            raise HTTPException(status_code=404, detail=project_name or "project")
        try:
            worktrees = self.worktree_registry.list_for_project(project_name, root)
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        settings = UiSettings(**self.settings_store.load())
        states = {record.worktree_id: settings.project_state.get(
            self._project_state_key(project_name, record.worktree_id), ProjectUiState()).model_dump() for record in worktrees}
        exported_worktrees = [{"id": record.worktree_id, "name": record.name, "branch": record.branch,
                               "base_ref": record.base_ref, "base_commit": record.base_commit,
                               "is_root": record.is_root} for record in worktrees]
        archives: list[ProjectBundleSession] = []
        for summary in self.manager.list_sessions(project_name):
            session_id = str(summary["session_id"])
            record, replay_kind, replay = self.manager.session_bundle_state(session_id)
            agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
            turns = await asyncio.to_thread(self.transcripts.transcript_for, agent_kind, cwd, agent_session_id)
            project_root = record.get("worktree_path") or root or record.get("cwd") or TermdeckConfig.DEFAULT_CWD
            _filename, archive = await asyncio.to_thread(
                self.session_bundles.build, __version__, record, Path(str(project_root)), turns, replay_kind, replay)
            archives.append(ProjectBundleSession(session_id, str(record.get("worktree_id") or "root"), archive))
        try:
            filename, archive = await asyncio.to_thread(
                self.project_bundles.build, __version__, project_name, exported_worktrees, states, archives)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        return Response(archive, media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})

    async def _import_project(self, file: UploadFile, project: str = "", trusted: bool = False,
                              import_mode: str = "merge") -> dict[str, object]:
        if not trusted:
            raise HTTPException(status_code=400, detail="trusted=true is required because opening an imported session may run its saved command")
        if import_mode not in {"merge", "new"}:
            raise HTTPException(status_code=422, detail="import_mode must be merge or new")
        archive_bytes = await file.read(TermdeckConfig.PROJECT_BUNDLE_MAX_BYTES + 1)
        try:
            bundle = await asyncio.to_thread(self.project_bundles.read, archive_bytes)
            parsed_sessions = [(entry, await asyncio.to_thread(self.session_bundles.read, entry.archive))
                               for entry in bundle.sessions]
            parsed_states = {worktree_id: ProjectUiState(**payload) for worktree_id, payload in bundle.project_states.items()}
            if import_mode == "new":
                imported_project = self._register_imported_project(bundle.project_name)
                project_name, root = imported_project["name"], imported_project["root"]
            else:
                project_name = project.strip()
                root = self.manager.registry.root_for(project_name)
                if not project_name or root is None:
                    raise ValueError(project_name or "select a project before merging")
            target_worktrees = self._project_bundle_worktree_map(project_name, root, bundle.worktrees)
        except (ValueError, OSError) as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        session_ids: dict[str, str] = {}
        source_worktree_by_session: dict[str, str] = {}
        for entry, session_bundle in parsed_sessions:
            target_worktree_id, worktree = target_worktrees.get(entry.source_worktree_id, ("root", None))
            destination_root = Path(worktree.path if worktree else root).resolve()
            cwd = self._imported_bundle_working_directory(session_bundle.session, destination_root)
            session_id = uuid.uuid4().hex[:12]
            imported_transcript_id = await asyncio.to_thread(
                self.session_bundles.store_imported_transcript, session_id, session_bundle.transcript)
            try:
                self.manager.import_session_bundle(
                    session_id, session_bundle.session, cwd, project_name,
                    worktree.metadata() if worktree else None, target_worktree_id, imported_transcript_id,
                    session_bundle.replay_kind, session_bundle.replay)
            except (OSError, ValueError):
                self.session_bundles.remove_imported_transcript(session_id)
                raise
            session_ids[entry.source_session_id] = session_id
            source_worktree_by_session[entry.source_session_id] = entry.source_worktree_id
        settings = UiSettings(**self.settings_store.load())
        self._merge_imported_project_layout(settings, project_name, parsed_states, session_ids,
                                            source_worktree_by_session, target_worktrees)
        self.settings_store.save(settings.model_dump())
        for target_worktree_id in {target_id for target_id, _ in target_worktrees.values()}:
            self._broadcast_project_state_snapshot(project_name, target_worktree_id)
        unmatched_worktrees = sorted({source_id for source_id, (target_id, _record) in target_worktrees.items()
                                      if source_id != "root" and target_id == "root"})
        return {"imported": True, "starts_when_opened": True, "sessions": len(session_ids),
                "source_project": bundle.project_name, "target_project": project_name, "project_root": root,
                "created_project": import_mode == "new", "unmatched_worktrees": unmatched_worktrees}

    def _register_imported_project(self, source_project: str) -> dict[str, str]:
        TermdeckConfig.IMPORTED_PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
        folder_name = re.sub(r"[^0-9A-Za-z._-]+", "-", source_project).strip("-.").lower() or "sessions"
        candidate = TermdeckConfig.IMPORTED_PROJECTS_DIR / f"{folder_name}-import"
        counter = 2
        while candidate.exists():
            candidate = TermdeckConfig.IMPORTED_PROJECTS_DIR / f"{folder_name}-import-{counter}"
            counter += 1
        candidate.mkdir()
        try:
            return self.manager.registry.add_project(candidate, source_project)
        except (OSError, ValueError):
            candidate.rmdir()
            raise

    @staticmethod
    def _imported_bundle_working_directory(payload: dict[str, object], root: Path) -> Path:
        relative_cwd = Path(str(payload.get("cwd_relative") or "."))
        candidate = (root / relative_cwd).resolve()
        return candidate if candidate.is_relative_to(root) and candidate.is_dir() else root

    def _project_bundle_worktree_map(self, project: str, root: str,
                                     source_worktrees: list[dict[str, object]]) -> dict[str, tuple[str, ProjectWorktree | None]]:
        targets = self.worktree_registry.list_for_project(project, root)
        available = [record for record in targets if record.available]
        mapping: dict[str, tuple[str, ProjectWorktree | None]] = {"root": ("root", None)}
        for source in source_worktrees:
            source_id = str(source.get("id") or "")
            if not source_id or source_id == "root":
                continue
            match = next((record for record in available if record.worktree_id == source_id), None)
            branch = str(source.get("branch") or "")
            if match is None and branch:
                match = next((record for record in available if record.branch == branch), None)
            name = str(source.get("name") or "")
            if match is None and name:
                match = next((record for record in available if record.name == name), None)
            mapping[source_id] = (match.worktree_id, match) if match and not match.is_root else ("root", None)
        return mapping

    def _merge_imported_project_layout(self, settings: UiSettings, project: str,
                                       source_states: dict[str, ProjectUiState], session_ids: dict[str, str],
                                       source_worktree_by_session: dict[str, str],
                                       worktree_map: dict[str, tuple[str, ProjectWorktree | None]]) -> None:
        group_ids_by_target: dict[str, set[str]] = {}
        for source_worktree_id, imported_state in source_states.items():
            target_worktree_id = worktree_map.get(source_worktree_id, ("root", None))[0]
            session_id_map = {source_id: target_id for source_id, target_id in session_ids.items()
                              if source_worktree_by_session.get(source_id, "root") == source_worktree_id}
            key = self._project_state_key(project, target_worktree_id)
            current = settings.project_state.get(key, ProjectUiState())
            used_group_ids = group_ids_by_target.setdefault(target_worktree_id, {
                str(group.get("id") or "") for group in current.terminal_groups})
            remapped = self._remap_imported_project_state(imported_state, session_id_map, used_group_ids)
            settings.project_state[key] = self._merge_project_ui_states(current, remapped)

    @staticmethod
    def _remap_imported_project_state(state: ProjectUiState, session_ids: dict[str, str],
                                      used_group_ids: set[str]) -> ProjectUiState:
        group_ids: dict[str, str] = {}
        groups: list[dict[str, str | bool]] = []
        for group in state.terminal_groups:
            source_id = str(group.get("id") or "")
            if not source_id:
                continue
            target_id = source_id
            while target_id in used_group_ids:
                target_id = f"import-{uuid.uuid4().hex[:8]}-{source_id}"
            used_group_ids.add(target_id)
            group_ids[source_id] = target_id
            groups.append({**group, "id": target_id})

        def mapped_ids(values: list[str]) -> list[str]:
            return [session_ids[value] for value in values if value in session_ids]

        layout: list[str] = []
        for token in state.terminal_layout:
            kind, separator, identifier = token.partition(":")
            if not separator:
                continue
            if kind == "session" and identifier in session_ids:
                layout.append(f"session:{session_ids[identifier]}")
            elif kind == "group" and identifier in group_ids:
                layout.append(f"group:{group_ids[identifier]}")
        assignments = {session_ids[session_id]: group_ids[group_id] for session_id, group_id in state.session_groups.items()
                       if session_id in session_ids and group_id in group_ids}
        return ProjectUiState(
            color=state.color, root_worktree_color=state.root_worktree_color, open_files=state.open_files,
            open_files_collapsed=state.open_files_collapsed,
            recent_files_collapsed=state.recent_files_collapsed, recent_file_exclude_glob=state.recent_file_exclude_glob,
            recently_opened_terminal_ids=mapped_ids(state.recently_opened_terminal_ids),
            session_order=mapped_ids(state.session_order), unread_sessions=mapped_ids(state.unread_sessions),
            terminal_groups=groups, session_groups=assignments, terminal_layout=layout,
            session_view_modes={session_ids[session_id]: mode for session_id, mode in state.session_view_modes.items()
                                if session_id in session_ids}, notebook_notes=state.notebook_notes,
            notebook_active_note_id=state.notebook_active_note_id, notebook_notes_initialized=state.notebook_notes_initialized,
            notebook_text=state.notebook_text, selection_copy_history=state.selection_copy_history,
            selection_copy_history_initialized=state.selection_copy_history_initialized)

    @staticmethod
    def _merge_project_ui_states(current: ProjectUiState, imported: ProjectUiState) -> ProjectUiState:
        return current.model_copy(update={
            "color": current.color or imported.color,
            "root_worktree_color": current.root_worktree_color or imported.root_worktree_color,
            "open_files": current.open_files or imported.open_files,
            "open_files_collapsed": current.open_files_collapsed if current.open_files else imported.open_files_collapsed,
            "recent_files_collapsed": current.recent_files_collapsed if current.open_files else imported.recent_files_collapsed,
            "recent_file_exclude_glob": current.recent_file_exclude_glob or imported.recent_file_exclude_glob,
            "recently_opened_terminal_ids": list(dict.fromkeys([*current.recently_opened_terminal_ids,
                                                                   *imported.recently_opened_terminal_ids]))[:100],
            "session_order": list(dict.fromkeys([*current.session_order, *imported.session_order])),
            "unread_sessions": list(dict.fromkeys([*current.unread_sessions, *imported.unread_sessions])),
            "terminal_groups": [*current.terminal_groups, *imported.terminal_groups],
            "session_groups": {**current.session_groups, **imported.session_groups},
            "terminal_layout": list(dict.fromkeys([*current.terminal_layout, *imported.terminal_layout])),
            "session_view_modes": {**current.session_view_modes, **imported.session_view_modes},
            "notebook_notes": list({note.note_id: note for note in [*imported.notebook_notes,
                                                                     *current.notebook_notes]}.values()),
            "notebook_active_note_id": current.notebook_active_note_id or imported.notebook_active_note_id,
            "notebook_notes_initialized": current.notebook_notes_initialized or imported.notebook_notes_initialized,
            "notebook_text": current.notebook_text or imported.notebook_text,
            "selection_copy_history": list({copy.text: copy for copy in [*imported.selection_copy_history,
                                                                         *current.selection_copy_history]}.values())[:50],
            "selection_copy_history_initialized": current.selection_copy_history_initialized or
                                                  imported.selection_copy_history_initialized,
        })

    @staticmethod
    def _project_state_key(project: str, worktree_id: str) -> str:
        base = project or "__all__"
        return f"{base}::worktree:{worktree_id}" if worktree_id and worktree_id != "root" else base

    def _terminal_layout_payload(self, project: str, settings: UiSettings, worktree_id: str = "") -> dict[str, object]:
        key = self._project_state_key(project, worktree_id)
        state = settings.project_state.get(key, ProjectUiState())
        selected_worktree_id = worktree_id or ("root" if project else None)
        return {"project": project, "worktree_id": worktree_id or "root",
                "sessions": self.manager.list_sessions(project or None, selected_worktree_id), **state.model_dump()}

    async def _get_terminal_layout(self, project: str = "", worktree_id: str = "") -> dict[str, object]:
        settings = UiSettings(**self.settings_store.load())
        return self._terminal_layout_payload(project, settings, worktree_id)

    def _project_state_context(self, project: str, worktree_id: str) -> tuple[UiSettings, str, ProjectUiState]:
        settings = UiSettings(**self.settings_store.load())
        key = self._project_state_key(project, worktree_id)
        return settings, key, settings.project_state.get(key, ProjectUiState())

    def _save_project_state(self, settings: UiSettings, key: str, state: ProjectUiState,
                            project: str, worktree_id: str) -> dict[str, object]:
        settings.project_state[key] = state
        payload = settings.model_dump()
        self.settings_store.save(payload)
        layout_payload = self._terminal_layout_payload(project, UiSettings(**payload), worktree_id)
        self._broadcast_project_state(layout_payload)
        return layout_payload

    def _broadcast_project_state(self, payload: dict[str, object]) -> None:
        if self.manager is None:
            return
        state = {field: payload[field] for field in ProjectUiState.model_fields}
        project = str(payload[WsMessageFields.PROJECT])
        worktree_id = str(payload[WsMessageFields.WORKTREE_ID])
        self.manager.broadcast_status_event({WsMessageFields.TYPE: WsMessageFields.PROJECT_STATE,
                                              WsMessageFields.PROJECT: project,
                                              WsMessageFields.WORKTREE_ID: worktree_id,
                                              WsMessageFields.STATE: state,
                                              WsMessageFields.SESSIONS: payload[WsMessageFields.SESSIONS],
                                              WsMessageFields.CLOSED_SESSIONS:
                                                  self.manager.list_closed_sessions(project or None, worktree_id)})

    def _broadcast_project_state_snapshot(self, project: str, worktree_id: str) -> None:
        settings = UiSettings(**self.settings_store.load())
        self._broadcast_project_state(self._terminal_layout_payload(project, settings, worktree_id))

    def _current_project_session_ids(self, project: str, worktree_id: str) -> list[str]:
        selected_worktree_id = worktree_id or ("root" if project else None)
        return [str(session["session_id"])
                for session in self.manager.list_sessions(project or None, selected_worktree_id)]

    def _materialized_terminal_layout(self, state: ProjectUiState, project: str, worktree_id: str) -> list[str]:
        group_ids = [str(group.get("id", "")) for group in state.terminal_groups if str(group.get("id", ""))]
        session_ids = self._current_project_session_ids(project, worktree_id)
        valid_group_ids = set(group_ids)
        valid_session_ids = set(session_ids)
        layout: list[str] = []
        for token in state.terminal_layout:
            kind, separator, identifier = token.partition(":")
            if not separator or token in layout:
                continue
            if kind == "group" and identifier in valid_group_ids:
                layout.append(token)
            elif kind == "session" and identifier in valid_session_ids and identifier not in state.session_groups:
                layout.append(token)
        for session_id in session_ids:
            token = f"session:{session_id}"
            if session_id not in state.session_groups and token not in layout:
                layout.append(token)
        for group_id in group_ids:
            token = f"group:{group_id}"
            if token not in layout:
                layout.append(token)
        return layout

    def _moved_session_order(self, state: ProjectUiState, project: str, worktree_id: str,
                             session_ids: list[str], target_session_id: str, after: bool) -> list[str]:
        available_ids = self._current_project_session_ids(project, worktree_id)
        available_set = set(available_ids)
        selected_ids = [session_id for session_id in dict.fromkeys(session_ids)
                        if session_id in available_set and session_id != target_session_id]
        selected_set = set(selected_ids)
        order = [session_id for session_id in state.session_order if session_id in available_set and session_id not in selected_set]
        order.extend(session_id for session_id in available_ids if session_id not in order and session_id not in selected_set)
        target_index = order.index(target_session_id) if target_session_id in order else -1
        insert_at = target_index + (1 if after else 0) if target_index >= 0 else len(order)
        order[insert_at:insert_at] = selected_ids
        return order

    async def _get_terminal_groups(self, project: str = "", worktree_id: str = "") -> dict[str, object]:
        _, _, state = self._project_state_context(project, worktree_id)
        return {"project": project, "worktree_id": worktree_id or "root",
                "terminal_groups": state.terminal_groups, "session_groups": state.session_groups,
                "terminal_layout": self._materialized_terminal_layout(state, project, worktree_id),
                "session_order": state.session_order}

    async def _create_terminal_group(self, request: TerminalGroupCreateRequest, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        group_id = request.group_id.strip()
        name = request.name.strip()
        if not group_id or not name:
            raise HTTPException(status_code=422, detail="group_id and name are required")
        settings, key, state = self._project_state_context(project, worktree_id)
        if any(str(group.get("id", "")) == group_id for group in state.terminal_groups):
            raise HTTPException(status_code=409, detail=f"terminal group already exists: {group_id}")
        session_ids = [session_id for session_id in dict.fromkeys(request.session_ids) if session_id]
        available_ids = set(self._current_project_session_ids(project, worktree_id))
        unknown_ids = [session_id for session_id in session_ids if session_id not in available_ids]
        if unknown_ids:
            raise HTTPException(status_code=404, detail=f"unknown sessions: {', '.join(unknown_ids)}")
        original_layout = self._materialized_terminal_layout(state, project, worktree_id)
        anchor_index = original_layout.index(request.anchor_token) if request.anchor_token in original_layout else len(original_layout)
        removed_tokens = {f"session:{session_id}" for session_id in session_ids}
        layout = [token for token in original_layout if token not in removed_tokens]
        retained_before_anchor = [token for token in original_layout[:anchor_index] if token not in removed_tokens]
        insert_at = len(retained_before_anchor)
        if request.after and request.anchor_token in layout:
            insert_at += 1
        layout.insert(min(insert_at, len(layout)), f"group:{group_id}")
        state.terminal_groups = [*state.terminal_groups, {"id": group_id, "name": name, "collapsed": request.collapsed}]
        state.terminal_layout = layout
        assignments = dict(state.session_groups)
        for session_id in session_ids:
            assignments[session_id] = group_id
        state.session_groups = assignments
        if session_ids and request.anchor_token.startswith("session:"):
            target_session_id = request.anchor_token[8:]
            state.session_order = self._moved_session_order(
                state, project, worktree_id, [session_id for session_id in session_ids if session_id != target_session_id],
                target_session_id, request.after)
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _update_terminal_group(self, request: TerminalGroupUpdateRequest, group_id: str, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        index = next((index for index, group in enumerate(state.terminal_groups)
                      if str(group.get("id", "")) == group_id), -1)
        if index < 0:
            raise HTTPException(status_code=404, detail=group_id)
        group = dict(state.terminal_groups[index])
        if request.name is not None:
            name = request.name.strip()
            if not name:
                raise HTTPException(status_code=422, detail="group name is required")
            group["name"] = name
        if request.collapsed is not None:
            group["collapsed"] = request.collapsed
        groups = list(state.terminal_groups)
        groups[index] = group
        state.terminal_groups = groups
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _delete_terminal_group(self, group_id: str, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        if not any(str(group.get("id", "")) == group_id for group in state.terminal_groups):
            raise HTTPException(status_code=404, detail=group_id)
        layout = self._materialized_terminal_layout(state, project, worktree_id)
        group_token = f"group:{group_id}"
        group_index = layout.index(group_token) if group_token in layout else len(layout)
        layout = [token for token in layout if token != group_token]
        available_ids = set(self._current_project_session_ids(project, worktree_id))
        members = [session_id for session_id in state.session_order
                   if session_id in available_ids and state.session_groups.get(session_id) == group_id]
        members.extend(session_id for session_id, assigned_group_id in state.session_groups.items()
                       if assigned_group_id == group_id and session_id in available_ids and session_id not in members)
        member_tokens = [f"session:{session_id}" for session_id in members]
        layout[group_index:group_index] = [token for token in member_tokens if token not in layout]
        state.terminal_groups = [group for group in state.terminal_groups if str(group.get("id", "")) != group_id]
        state.session_groups = {session_id: assigned_group_id for session_id, assigned_group_id in state.session_groups.items()
                                if assigned_group_id != group_id}
        state.terminal_layout = layout
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _merge_terminal_group(self, request: TerminalGroupMergeRequest, group_id: str, project: str = "",
                                    worktree_id: str = "") -> dict[str, object]:
        target_group_id = request.target_group_id.strip()
        if not target_group_id or target_group_id == group_id:
            raise HTTPException(status_code=422, detail="a different target_group_id is required")
        settings, key, state = self._project_state_context(project, worktree_id)
        group_ids = {str(group.get("id", "")) for group in state.terminal_groups}
        if group_id not in group_ids or target_group_id not in group_ids:
            raise HTTPException(status_code=404, detail="source or target terminal group not found")
        state.session_groups = {session_id: target_group_id if assigned_group_id == group_id else assigned_group_id
                                for session_id, assigned_group_id in state.session_groups.items()}
        state.terminal_groups = [group for group in state.terminal_groups if str(group.get("id", "")) != group_id]
        state.terminal_layout = [token for token in self._materialized_terminal_layout(state, project, worktree_id)
                                 if token != f"group:{group_id}"]
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _put_session_group_assignments(self, request: SessionGroupAssignmentsRequest, project: str = "",
                                             worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        group_ids = {str(group.get("id", "")) for group in state.terminal_groups}
        available_ids = set(self._current_project_session_ids(project, worktree_id))
        unknown_sessions = [session_id for session_id in request.assignments if session_id not in available_ids]
        if unknown_sessions:
            raise HTTPException(status_code=404, detail=f"unknown sessions: {', '.join(unknown_sessions)}")
        unknown_groups = sorted({group_id for group_id in request.assignments.values()
                                 if group_id is not None and group_id not in group_ids})
        if unknown_groups:
            raise HTTPException(status_code=404, detail=f"unknown groups: {', '.join(unknown_groups)}")
        layout = self._materialized_terminal_layout(state, project, worktree_id)
        assignments = dict(state.session_groups)
        previous_groups = {session_id: assignments.get(session_id) for session_id in request.assignments}
        insertion_offsets: dict[str, int] = {}
        targeted_ungrouped_session_ids: list[str] = []
        for session_id, group_id in request.assignments.items():
            token = f"session:{session_id}"
            if group_id:
                assignments[session_id] = group_id
                layout = [entry for entry in layout if entry != token]
            else:
                assignments.pop(session_id, None)
                if request.target_session_id:
                    targeted_ungrouped_session_ids.append(session_id)
                    layout = [entry for entry in layout if entry != token]
                    continue
                if token in layout:
                    continue
                target_token = f"session:{request.target_session_id}" if request.target_session_id else ""
                if target_token in layout:
                    insertion_key = target_token
                    base_index = layout.index(target_token) + (1 if request.after else 0)
                else:
                    previous_group_token = f"group:{previous_groups[session_id]}" if previous_groups[session_id] else ""
                    insertion_key = previous_group_token or "__end__"
                    base_index = layout.index(previous_group_token) + 1 if previous_group_token in layout else len(layout)
                insert_at = base_index + insertion_offsets.get(insertion_key, 0)
                layout.insert(insert_at, token)
                insertion_offsets[insertion_key] = insertion_offsets.get(insertion_key, 0) + 1
        if targeted_ungrouped_session_ids:
            target_token = f"session:{request.target_session_id}"
            insert_at = layout.index(target_token) + (1 if request.after else 0) if target_token in layout else len(layout)
            layout[insert_at:insert_at] = [f"session:{session_id}" for session_id in targeted_ungrouped_session_ids]
        state.session_groups = assignments
        state.terminal_layout = layout
        if request.target_session_id:
            state.session_order = self._moved_session_order(
                state, project, worktree_id, list(request.assignments), request.target_session_id, request.after)
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _move_terminal_layout_item(self, request: TerminalLayoutMoveRequest, project: str = "",
                                         worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        layout = self._materialized_terminal_layout(state, project, worktree_id)
        if request.token not in layout:
            raise HTTPException(status_code=404, detail=request.token)
        layout.remove(request.token)
        if request.to_top:
            layout.insert(0, request.token)
        elif request.target_token in layout:
            target_index = layout.index(request.target_token)
            layout.insert(target_index + (1 if request.after else 0), request.token)
        else:
            raise HTTPException(status_code=404, detail=request.target_token)
        state.terminal_layout = layout
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _move_session_order_items(self, request: SessionOrderMoveRequest, project: str = "",
                                        worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        state.session_order = self._moved_session_order(
            state, project, worktree_id, request.session_ids, request.target_session_id, request.after)
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _put_session_unread(self, request: SessionUnreadRequest, project: str = "",
                                  worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        if request.unread:
            available_ids = set(self._current_project_session_ids(project, worktree_id))
            unknown_ids = [session_id for session_id in request.session_ids if session_id not in available_ids]
            if unknown_ids:
                raise HTTPException(status_code=404, detail=f"unknown sessions: {', '.join(unknown_ids)}")
        unread = set(state.unread_sessions)
        if request.unread:
            unread.update(request.session_ids)
        else:
            unread.difference_update(request.session_ids)
        state.unread_sessions = list(dict.fromkeys([*state.unread_sessions, *request.session_ids])) if request.unread \
            else [session_id for session_id in state.unread_sessions if session_id in unread]
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _record_recently_opened_terminal(self, session_id: str, project: str = "",
                                               worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        if session_id not in set(self._current_project_session_ids(project, worktree_id)):
            raise HTTPException(status_code=404, detail=session_id)
        state.recently_opened_terminal_ids = [session_id, *[existing for existing in state.recently_opened_terminal_ids
                                                            if existing != session_id]][:100]
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _put_session_view_mode(self, request: SessionViewModeRequest, session_id: str, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        if request.mode not in {"terminal", "markdown"}:
            raise HTTPException(status_code=422, detail="mode must be terminal or markdown")
        if session_id not in set(self._current_project_session_ids(project, worktree_id)):
            raise HTTPException(status_code=404, detail=session_id)
        settings, key, state = self._project_state_context(project, worktree_id)
        modes = dict(state.session_view_modes)
        modes[session_id] = request.mode
        state.session_view_modes = modes
        return self._save_project_state(settings, key, state, project, worktree_id)

    # Reading any of these is fine; writing one means replacing a whole list that several windows
    # share, which is how notes went missing. Each has calls of its own that write one entry.
    WRITE_THROUGH_TARGETED_API = {
        "terminal_groups", "session_groups", "terminal_layout", "session_order", "unread_sessions",
        "recently_opened_terminal_ids", "session_view_modes", "notebook_notes", "selection_copy_history",
        "open_files",
    }

    def _project_state_field_names(self) -> set[str]:
        return set(ProjectUiState.model_fields) - self.WRITE_THROUGH_TARGETED_API

    async def _get_project_state_field(self, field_name: str, project: str = "",
                                       worktree_id: str = "") -> dict[str, object]:
        if field_name not in self._project_state_field_names() and field_name not in self.WRITE_THROUGH_TARGETED_API:
            raise HTTPException(status_code=404, detail=f"unknown project state field: {field_name}")
        _, _, state = self._project_state_context(project, worktree_id)
        return {"field": field_name, "value": getattr(state, field_name)}

    async def _put_project_state_field(self, request: StoredValueRequest, field_name: str, project: str = "",
                                       worktree_id: str = "") -> dict[str, object]:
        """Write one field of the project state and nothing else.

        Every write is one field now: pinning a terminal writes the pins, opening the notebook on
        another note writes which note, and neither carries the rest of the state along with it. A
        write that carried everything was a write made from whatever the sending window happened to
        be holding, so a stale window put its whole copy back over what another one had just saved.
        """
        if field_name in self.WRITE_THROUGH_TARGETED_API:
            raise HTTPException(status_code=409, detail=f"project resources require targeted APIs: {field_name}")
        if field_name not in self._project_state_field_names():
            raise HTTPException(status_code=404, detail=f"unknown project state field: {field_name}")
        settings, key, state = self._project_state_context(project, worktree_id)
        updated = state.model_dump()
        updated[field_name] = request.value
        try:
            state = ProjectUiState(**updated)
        except ValidationError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _list_open_files(self, project: str = "", worktree_id: str = "") -> dict[str, object]:
        _, _, state = self._project_state_context(project, worktree_id)
        return {"project": project, "worktree_id": worktree_id or "root", "open_files": state.open_files}

    async def _open_project_file(self, request: OpenFileRequest, project: str = "",
                                 worktree_id: str = "") -> dict[str, object]:
        """Open one file for the project.

        The open files are the project's, and every window of the deck opens and closes its own. A
        window that wrote the whole list back wrote the files it knew about over the ones opened
        elsewhere, so a file opened in one window was closed by the next save anywhere else. Opening a
        file already open leaves it where it is and takes its newer mtime and status.
        """
        if not request.path.strip():
            raise HTTPException(status_code=422, detail="path is required")
        settings, key, state = self._project_state_context(project, worktree_id)
        opened = {"root": request.root, "path": request.path, "mtime": request.mtime,
                  "git_status": request.git_status}
        known = [entry for entry in state.open_files
                 if (entry.get("root"), entry.get("path")) == (request.root, request.path)]
        state.open_files = [opened if (entry.get("root"), entry.get("path")) == (request.root, request.path)
                            else entry for entry in state.open_files] if known else [*state.open_files, opened]
        payload = self._save_project_state(settings, key, state, project, worktree_id)
        return {**payload, "opened": opened}

    async def _close_project_file(self, request: OpenFileRequest, project: str = "",
                                  worktree_id: str = "") -> dict[str, object]:
        """Close one file, and leave every other window's files alone."""
        settings, key, state = self._project_state_context(project, worktree_id)
        remaining = [entry for entry in state.open_files
                     if (entry.get("root"), entry.get("path")) != (request.root, request.path)]
        if len(remaining) == len(state.open_files):
            raise HTTPException(status_code=404, detail=request.path)
        state.open_files = remaining
        return self._save_project_state(settings, key, state, project, worktree_id)

    async def _list_selection_copies(self, project: str = "", worktree_id: str = "") -> dict[str, object]:
        _, _, state = self._project_state_context(project, worktree_id)
        return {"project": project, "worktree_id": worktree_id or "root",
                "copies": [copy.model_dump() for copy in state.selection_copy_history]}

    async def _record_selection_copy(self, request: SelectionCopyRequest, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        """Add one copy to the front of the list.

        Copies are collected by every window of the deck, and the list used to be written back whole by
        whichever window saved last -- so a copy made in one window disappeared when another saved its
        own older list. One call adds one copy; the list itself belongs to the server.
        """
        text = request.text
        if not text.strip():
            raise HTTPException(status_code=422, detail="text is required")
        settings, key, state = self._project_state_context(project, worktree_id)
        copied_at_ms = request.copied_at_ms or int(time.time() * 1000)
        kept = [copy for copy in state.selection_copy_history if copy.text != text]
        state.selection_copy_history = [SelectionCopy(text=text, copied_at_ms=copied_at_ms),
                                        *kept][:TermdeckConfig.SELECTION_COPY_HISTORY_MAX]
        state.selection_copy_history_initialized = True
        payload = self._save_project_state(settings, key, state, project, worktree_id)
        return {**payload, "copy": state.selection_copy_history[0].model_dump()}

    async def _list_notebook_notes(self, project: str = "", worktree_id: str = "") -> dict[str, object]:
        _, _, state = self._project_state_context(project, worktree_id)
        return {"project": project, "worktree_id": worktree_id or "root",
                "active_note_id": state.notebook_active_note_id,
                "notes": [note.model_dump() for note in state.notebook_notes]}

    async def _read_notebook_note(self, note_id: str, project: str = "", worktree_id: str = "") -> dict[str, object]:
        _, _, state = self._project_state_context(project, worktree_id)
        for note in state.notebook_notes:
            if note.note_id == note_id:
                return note.model_dump()
        raise HTTPException(status_code=404, detail=note_id)

    async def _create_notebook_note(self, request: NotebookNoteCreateRequest, project: str = "",
                                    worktree_id: str = "") -> dict[str, object]:
        """Add one note and report the id it lives at from now on.

        The id is what keeps a note safe: nothing else in the deck ever reuses it, so no later write --
        from another window, another device, or automation -- can land on top of the note. A caller may
        bring its own id, and the UI does, because it has to show the note the moment it is made rather
        than when the request comes back; a caller with nothing to name it by leaves ``note_id`` out and
        gets a fresh one. Creating an id that is already here is not an error and changes nothing: the
        note stays as it is, so a retried create cannot undo what was typed in between.
        """
        note_id = request.note_id.strip() or f"note-{uuid.uuid4()}"
        settings, key, state = self._project_state_context(project, worktree_id)
        note = next((entry for entry in state.notebook_notes if entry.note_id == note_id), None)
        created = note is None
        if note is None:
            note = NotebookNote(note_id=note_id, text=request.text, revision=1)
            state.notebook_notes = [*state.notebook_notes, note]
            state.notebook_notes_initialized = True
            self._record_notebook_history(key, note_id, None, request.text)
            payload = self._save_project_state(settings, key, state, project, worktree_id)
        else:
            payload = self._terminal_layout_payload(project, settings, worktree_id)
        return {**payload, "note": note.model_dump(), "created": created}

    async def _save_notebook_note(self, request: NotebookNoteSaveRequest, note_id: str, project: str = "",
                                  worktree_id: str = "") -> dict[str, object]:
        """Write the text of one note, leaving every other note alone.

        Each open deck page holds its own copy of the note list. A page that sent the whole list back
        deleted the notes other pages had added since it loaded, so a note added in one window
        vanished as soon as any other window saved.

        The write stands on its own: a note at an id this server has not seen is written rather than
        refused, so text does not get thrown away because the create never arrived.
        """
        if not note_id.strip():
            raise HTTPException(status_code=422, detail="note_id is required")
        settings, key, state = self._project_state_context(project, worktree_id)
        existing = next((note for note in state.notebook_notes if note.note_id == note_id), None)
        self._require_current_revision(existing, request.base_revision)
        revision = (existing.revision if existing else 0) + 1
        written = NotebookNote(note_id=note_id, text=request.text, revision=revision)
        notes = [written if note.note_id == note_id else note for note in state.notebook_notes]
        if existing is None:
            notes.append(written)
        state.notebook_notes = notes
        state.notebook_notes_initialized = True
        self._record_notebook_history(key, note_id, existing.text if existing else None, request.text)
        payload = self._save_project_state(settings, key, state, project, worktree_id)
        return {**payload, "note": written.model_dump()}

    def _require_current_revision(self, existing: NotebookNote | None, base_revision: int | None) -> None:
        """Refuse a write made from a copy of the note that is no longer the current one.

        Every window keeps its own copy of a note and writes the whole text back. A window holding an
        older copy -- one left open on a phone while the note was edited on a laptop -- would write its
        copy over the newer one on its next save, and the newer text was gone with no trace of it
        anywhere. The write is refused instead, and the window that made it is told to catch up.
        """
        # A note this server has never written has no version to be behind: settings files predating
        # revisions hold notes at 0, and their first write is taken as it always was.
        if existing is None or existing.revision == 0 or existing.revision == base_revision:
            return
        # A caller that says nothing about the version it wrote from cannot be told it is behind, and
        # taking such a write anyway is exactly how a stale window overwrote newer text. A note with
        # no version yet -- one this server has never written -- is still written freely.
        raise HTTPException(status_code=409, detail={
            "reason": "note_changed_elsewhere",
            "note": existing.model_dump(),
            "message": "This note was changed somewhere else. Read it again and write from that version.",
        })

    def _record_notebook_history(self, key: str, note_id: str, previous_text: str | None, text: str) -> None:
        """Every version of a note that was ever saved, kept the way a file's versions are kept.

        The text a note held before a write is recorded as well as the text after it, so a version
        written by a window that never told this server about it -- or one this server only learns of
        because it is about to be overwritten -- is still in the history rather than lost.
        """
        root = f"/notebook/{key}"
        path = f"{note_id}.md"
        if previous_text is not None:
            self.notebook_history.observe_file(root, path, previous_text)
        self.notebook_history.record_snapshot(root, path, text, "manual")

    async def _notebook_note_history(self, note_id: str, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        key = self._project_state_key(project, worktree_id)
        versions = self.notebook_history.list_versions(f"/notebook/{key}", f"{note_id}.md")
        # Wall-clock EST is what the store keeps; a page that wants to say "12m ago" needs the instant,
        # and working the offset out in a browser that may be in another zone is how it gets it wrong.
        for version in versions:
            version["captured_at_ms"] = int(TimeUtil.est_naive_iso_timestamp(str(version["captured_at_est"])) * 1000)
        return {"note_id": note_id, "versions": versions}

    async def _notebook_note_version(self, note_id: str, version_id: int, project: str = "",
                                     worktree_id: str = "") -> dict[str, object]:
        key = self._project_state_key(project, worktree_id)
        if not self.notebook_history.version_belongs_to_file(version_id, f"/notebook/{key}", f"{note_id}.md"):
            raise HTTPException(status_code=404, detail=f"unknown version for {note_id}: {version_id}")
        return self.notebook_history.get_version(version_id)

    async def _draft_history(self, session_id: str) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        versions = self.manager.draft_history.list_versions("/drafts", f"{session_id}.md")
        for version in versions:
            version["captured_at_ms"] = int(TimeUtil.est_naive_iso_timestamp(str(version["captured_at_est"])) * 1000)
        return {"session_id": session_id, "versions": versions}

    async def _draft_version(self, session_id: str, version_id: int) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        if not self.manager.draft_history.version_belongs_to_file(version_id, "/drafts", f"{session_id}.md"):
            raise HTTPException(status_code=404, detail=f"unknown version for {session_id}: {version_id}")
        return self.manager.draft_history.get_version(version_id)

    async def _delete_notebook_note(self, note_id: str, project: str = "", worktree_id: str = "") -> dict[str, object]:
        settings, key, state = self._project_state_context(project, worktree_id)
        if all(note.note_id != note_id for note in state.notebook_notes):
            raise HTTPException(status_code=404, detail=note_id)
        state.notebook_notes = [note for note in state.notebook_notes if note.note_id != note_id]
        return self._save_project_state(settings, key, state, project, worktree_id)

    def _place_session_after(self, project: str, session_id: str, after: str,
                             anchor_token: str | None = None, worktree_id: str = "root") -> dict[str, object]:
        """Insert a newly-created session after a visible session or group.

        The UI persists layout entries as ``session:<id>`` and ``group:<id>``.
        Automation callers can use either one of those stable tokens or the
        exact display name of a session/group. Name matching is case-insensitive
        but deliberately rejects ambiguous matches.
        """
        requested = after.strip()
        if not requested:
            return {"after": requested, "token": f"session:{session_id}"}

        settings = UiSettings(**self.settings_store.load())
        selected_worktree_id = worktree_id.strip() or "root"
        key = self._project_state_key(project, selected_worktree_id)
        state = settings.project_state.get(key, ProjectUiState())
        sessions = self.manager.list_session_keys(project or None, selected_worktree_id)
        groups = [group for group in state.terminal_groups
                  if str(group.get("id", "")).strip() and str(group.get("name", "")).strip()]
        session_ids = {str(session.get("session_id", "")) for session in sessions}
        group_ids = {str(group.get("id", "")) for group in groups}

        layout = list(state.terminal_layout)
        session_groups = dict(state.session_groups)
        anchor_session_id: str | None = None
        if anchor_token is None:
            if requested.startswith("session:"):
                anchor_session_id = requested[8:]
                if anchor_session_id not in session_ids:
                    raise ValueError(f"placement session not found: {anchor_session_id}")
                anchor_token = requested
            elif requested.startswith("group:"):
                if requested[6:] not in group_ids:
                    raise ValueError(f"placement group not found: {requested[6:]}")
                anchor_token = requested
            else:
                normalized = requested.casefold()
                session_matches = [session for session in sessions
                                   if normalized in self._placement_names(session)]
                group_matches = [group for group in groups
                                 if str(group.get("name", "")).strip().casefold() == normalized]
                if len(session_matches) + len(group_matches) != 1:
                    if len(session_matches) + len(group_matches) > 1:
                        raise ValueError(f"placement target is ambiguous: {requested}")
                    raise ValueError(f"placement target not found: {requested}")
                if session_matches:
                    anchor_session_id = str(session_matches[0]["session_id"])
                    anchor_token = f"session:{anchor_session_id}"
                else:
                    anchor_token = f"group:{group_matches[0]['id']}"
        elif anchor_token.startswith("session:"):
            anchor_session_id = anchor_token[8:]
            if anchor_session_id not in session_ids:
                raise ValueError(f"placement anchor is no longer present: {anchor_token}")
        elif anchor_token.startswith("group:") and anchor_token[6:] in group_ids:
            # The group may be valid but absent from a legacy/incomplete
            # top-level layout; the materialization below will restore it.
            pass
        elif anchor_token not in layout:
            raise ValueError(f"placement anchor is no longer present: {anchor_token}")

        # Group members are ordered by session_order; terminal_layout only
        # contains the group's top-level token. Keep a new API terminal in
        # that group and insert it immediately after the requested member.
        if anchor_session_id and session_groups.get(anchor_session_id) in group_ids:
            group_id = session_groups[anchor_session_id]
            ordered_session_ids = [str(session.get("session_id", "")) for session in sessions]
            order = [str(item) for item in state.session_order if str(item) in session_ids]
            order.extend(item for item in ordered_session_ids if item not in order)
            order = [item for item in order if item != session_id]
            anchor_index = order.index(anchor_session_id)
            order.insert(anchor_index + 1, session_id)
            session_groups[session_id] = group_id
            state.session_groups = session_groups
            state.session_order = order
            settings.project_state[key] = state
            self.settings_store.save(settings.model_dump())
            # No broadcast here: every placement caller broadcasts right after. A second full
            # layout build per create/fork doubled the request's loop block on large workspaces.
            return {"after": requested, "anchor": anchor_token, "token": f"session:{session_id}",
                    "group": f"group:{group_id}", "position": "after"}

        # A legacy settings file may have no explicit layout yet. Preserve the
        # requested relationship by materializing the resolved anchor first;
        # the frontend will append any other missing entries in its normal
        # migration path.
        if anchor_token not in layout:
            layout.append(anchor_token)
        new_token = f"session:{session_id}"
        layout = [entry for entry in layout if entry != new_token]
        anchor_index = layout.index(anchor_token)
        layout.insert(anchor_index + 1, new_token)
        state.terminal_layout = layout
        state.session_groups = session_groups
        settings.project_state[key] = state
        self.settings_store.save(settings.model_dump())
        # No broadcast here: every placement caller broadcasts right after (see above).
        return {"after": requested, "anchor": anchor_token, "token": new_token, "position": "after"}

    @staticmethod
    def _placement_names(session: dict[str, object]) -> set[str]:
        names: set[str] = set()
        for value in (session.get("title"), session.get("cli_title")):
            name = str(value or "").strip()
            if not name:
                continue
            names.add(name.casefold())
            visible = re.sub(r"^[\u2800-\u28ff○-◗⏳⚡✳]\s+", "", name).strip()
            if visible:
                names.add(visible.casefold())
        return names

    def _resolve_project_from_after_anchor(self, after: str | None, fallback_project: str) -> str:
        requested = after.strip() if after else ""
        if not requested:
            return fallback_project
        if requested.startswith("session:"):
            target_session = requested[8:].strip()
            if target_session:
                for session in self.manager.list_sessions(None):
                    if str(session.get("session_id", "")).strip() == target_session:
                        return str(session.get("project", fallback_project) or fallback_project)
            return fallback_project
        if requested.startswith("group:"):
            target_group = requested[6:].strip()
            if target_group:
                try:
                    settings = UiSettings(**self.settings_store.load())
                except ValueError:
                    return fallback_project
                for key, state in settings.project_state.items():
                    for group in state.terminal_groups:
                        if str(group.get("id", "")).strip() == target_group:
                            return "" if key == "__all__" else key
            return fallback_project
        normalized = requested.casefold()
        projects = set[str]()
        for session in self.manager.list_sessions(None):
            if normalized in self._placement_names(session):
                projects.add(str(session.get("project", fallback_project) or fallback_project))
        try:
            settings = UiSettings(**self.settings_store.load())
        except ValueError:
            settings = UiSettings()
        for key, state in settings.project_state.items():
            if not str(key) or key == "":
                continue
            for group in state.terminal_groups:
                if normalized == str(group.get("name", "")).strip().casefold():
                    projects.add("" if key == "__all__" else key)
        if len(projects) != 1:
            return fallback_project
        return projects.pop()

    def _raise_if_model_dependency_missing(self, model: str) -> None:
        from termdeck.environment_check import EnvironmentCheck

        missing = EnvironmentCheck.missing_model_dependency(model)
        if not missing:
            return
        normalized_model = EnvironmentCheck.normalize_model(model)
        display_name = {"codex": "Codex", "claude": "Claude", "agy": "AGY"}.get(normalized_model, normalized_model)
        raise HTTPException(status_code=424, detail={
            "code": "model_dependency_missing",
            "program": missing.program,
            "display_name": display_name,
            "message": f"{display_name} is not available in the TermDeck server environment.",
            "install_command": EnvironmentCheck.model_install_command(normalized_model),
        })

    def _worktree_repository_root(self, cwd: str, project: str) -> str:
        candidate = Path(cwd).expanduser() if cwd.strip() else None
        if candidate is None or not candidate.is_dir():
            registered_root = self.manager.registry.root_for(project)
            candidate = Path(registered_root).expanduser() if registered_root else None
        if candidate is None or not candidate.is_dir():
            raise ValueError("an existing Git project folder is required for an isolated worktree")
        return str(candidate.resolve())

    @staticmethod
    def _worktree_metadata_from_summary(summary: dict[str, object]) -> WorktreeMetadata:
        fields = (summary.get("worktree_path"), summary.get("worktree_repository"),
                  summary.get("worktree_branch"), summary.get("worktree_base_ref"),
                  summary.get("worktree_base_commit"))
        if not all(isinstance(field, str) and field.strip() for field in fields):
            raise ValueError("session does not have an isolated worktree")
        return WorktreeMetadata(str(fields[0]), str(fields[1]), str(fields[2]), str(fields[3]), str(fields[4]),
                                bool(summary.get("worktree_managed", False)), str(summary.get("worktree_id") or ""))

    def _create_worktree(self, cwd: str, project: str, title: str, branch: str, base_ref: str) -> WorktreeMetadata:
        repository_root = self._worktree_repository_root(cwd, project)
        metadata = self.worktrees.create(repository_root, title, branch, base_ref)
        record = self.worktree_registry.register_legacy(project, metadata, title)
        return replace(metadata, worktree_id=record.worktree_id)

    def _selected_worktree(self, project: str, cwd: str, worktree_id: str) -> tuple[str, ProjectWorktree | None]:
        project_name = project.strip()
        if not project_name:
            candidate = Path(cwd).expanduser() if cwd.strip() else TermdeckConfig.DEFAULT_CWD
            project_name = self.manager.registry.ensure_project_for_cwd(candidate)
        root = self.manager.registry.root_for(project_name)
        if root is None:
            raise ValueError(f"unknown project: {project_name}")
        selected_id = worktree_id.strip() or "root"
        if selected_id == "root":
            return project_name, None
        return project_name, self.worktree_registry.get(project_name, root, selected_id)

    async def _create_project_session(self, project: str, request: CreateSessionRequest) -> dict[str, object]:
        if request.project.strip() and request.project.strip() != project:
            raise HTTPException(status_code=400, detail="project in path and body must agree")
        return await self._create_session(request.model_copy(update={"project": project}))

    def _resolve_creation_scope(self, request: CreateSessionRequest | RunTerminalTaskRequest
                                ) -> CreateSessionRequest | RunTerminalTaskRequest:
        origin_id = self._resolve_origin_session(request.origin_session) if request.origin_session.strip() else None
        origin = self.manager.session_summary_by_id(origin_id) if origin_id else {}
        explicit_project = request.project.strip()
        project = explicit_project or str(origin.get("project", ""))
        worktree_id = request.worktree_id.strip() or (
            "root" if explicit_project else str(origin.get("worktree_id") or "root"))
        cwd = request.cwd.strip() or ("" if explicit_project else str(origin.get("cwd", "")))
        if explicit_project and request.fork and explicit_project != origin.get("project"):
            raise ValueError("fork must stay in the originating project")
        if request.fork and not request.worktree and worktree_id == "root" and origin.get("worktree_id", "root") != "root":
            raise ValueError("forking into root from another worktree is not supported; omit project to inherit")
        if project:
            root = self.manager.registry.root_for(project)
            if root is None:
                raise ValueError(f"unknown project: {project}")
            selected = self.worktree_registry.get(project, root, worktree_id) if worktree_id != "root" else None
            scope_root = Path(selected.path if selected else root).expanduser().resolve()
            if request.cwd.strip() and not Path(request.cwd).expanduser().resolve().is_relative_to(scope_root):
                raise ValueError("cwd conflicts with the selected project/worktree")
            if explicit_project or request.worktree_id.strip():
                cwd = request.cwd.strip() or str(scope_root)
        return request.model_copy(update={"project": project, "worktree_id": worktree_id, "cwd": cwd})

    async def _create_session(self, request: CreateSessionRequest) -> dict[str, object]:
        """Make a terminal, and start it on a prompt when one is given.

        A prompt is the only thing the older task call added, so it is a field here rather than a
        route of its own: one call makes a session, whatever the session is for.
        """
        if request.prompt.strip():
            return await self._run_terminal_task(RunTerminalTaskRequest(
                **{field: getattr(request, field) for field in RunTerminalTaskRequest.model_fields
                   if hasattr(request, field)}))
        try:
            request = self._resolve_creation_scope(request)
        except ValueError as scope_error:
            raise HTTPException(status_code=400, detail=str(scope_error)) from scope_error
        worktree: WorktreeMetadata | None = None
        worktree_id = request.worktree_id.strip() or "root"
        try:
            command = request.command
            if request.model.strip():
                command = self.manager.command_for_new_session(
                    request.model, request.permission, request.session_ref, request.model_name,
                    request.additional_args, request.disable_effects)
                self._raise_if_model_dependency_missing(request.model)
            elif request.additional_args.strip():
                command = self.manager.append_additional_start_arguments(command, request.additional_args)
            if request.worktree and request.session_ref.strip():
                raise ValueError("an existing agent session cannot be resumed in a new worktree")
            project = self._resolve_project_from_after_anchor(request.after, request.project)
            if request.worktree:
                worktree = self._create_worktree(request.cwd, project, request.title, request.worktree_branch, request.worktree_base)
                project = project or self.manager.registry.ensure_project_for_cwd(Path(worktree.repository))
                worktree_id = worktree.worktree_id
                cwd = worktree.path
            else:
                project, selected = self._selected_worktree(project, request.cwd, request.worktree_id)
                cwd = selected.path if selected else request.cwd or self.manager.registry.root_for(project) or str(TermdeckConfig.DEFAULT_CWD)
                worktree = selected.metadata() if selected else None
            ms = self.manager.create_session(
                command, cwd, request.title, project,
                description=request.description,
                agent_rename=request.title if not request.session_ref.strip() else None,
                worktree=worktree,
                worktree_id=worktree_id,
            )
        except (ValueError, OSError) as bad_request:
            if request.worktree and worktree is not None:
                self.worktrees.finish(worktree, "discard")
            raise HTTPException(status_code=400, detail=str(bad_request)) from bad_request
        result = self.manager.session_summary(ms)
        if request.after and request.after.strip():
            try:
                result["placement"] = self._place_session_after(
                    ms.record.project, ms.record.session_id, request.after, worktree_id=ms.record.worktree_id)
            except (ValueError, OSError) as placement_error:
                result["placement_error"] = str(placement_error)
        self._broadcast_project_state_snapshot(ms.record.project, ms.record.worktree_id)
        return result

    async def _run_terminal_task(self, request: RunTerminalTaskRequest) -> dict[str, object]:
        prompt = request.prompt.strip() or request.command.strip()
        if not prompt:
            raise HTTPException(status_code=400, detail="prompt is required")
        worktree: WorktreeMetadata | None = None
        created_session_id: str | None = None
        try:
            request = self._resolve_creation_scope(request)
            origin_session_id = self._resolve_origin_session(request.origin_session) if request.origin_session.strip() else None
            if request.fork and not origin_session_id:
                raise ValueError("fork requires origin_session")
            if request.worktree and request.session_ref.strip() and not request.fork:
                raise ValueError("an existing agent session cannot be resumed in a new worktree")
            placement_after = f"session:{origin_session_id}" if origin_session_id else request.after
            origin_summary = self.manager.session_summary_by_id(origin_session_id) if origin_session_id else {}
            if request.fork:
                if request.worktree:
                    worktree = self._create_worktree(str(origin_summary.get("cwd", "")),
                                                      str(origin_summary.get("project", "")), request.title,
                                                      request.worktree_branch, request.worktree_base)
                elif request.worktree_id.strip() and request.worktree_id.strip() != "root":
                    project = str(origin_summary.get("project", ""))
                    root = self.manager.registry.root_for(project)
                    if root is None:
                        raise ValueError(f"unknown project: {project}")
                    worktree = self.worktree_registry.get(project, root, request.worktree_id).metadata()
                ms = await self.manager.afork_session(origin_session_id, request.title, worktree)
                if request.description.strip():
                    self.manager.set_session_description(ms.record.session_id, request.description)
            else:
                self._raise_if_model_dependency_missing(request.model)
                base_command = self.manager.command_for_new_session(
                    request.model, request.permission, request.session_ref, request.model_name, request.additional_args)
                cwd = request.cwd or str(origin_summary.get("cwd", ""))
                project = self._resolve_project_from_after_anchor(placement_after, request.project or str(origin_summary.get("project", "")))
                if request.worktree:
                    worktree = self._create_worktree(cwd, project, request.title, request.worktree_branch, request.worktree_base)
                    cwd = worktree.path
                    project = project or self.manager.registry.ensure_project_for_cwd(Path(worktree.repository))
                    worktree_id = worktree.worktree_id
                else:
                    requested_worktree_id = request.worktree_id.strip() or str(origin_summary.get("worktree_id") or "root")
                    project, selected = self._selected_worktree(project, cwd, requested_worktree_id)
                    cwd = selected.path if selected else cwd or self.manager.registry.root_for(project) or str(TermdeckConfig.DEFAULT_CWD)
                    worktree = selected.metadata() if selected else None
                    worktree_id = requested_worktree_id
                ms = self.manager.create_session(
                    base_command,
                    cwd,
                    request.title,
                    project,
                    output_path=request.output_path,
                    description=request.description,
                    agent_rename=request.title if request.title.strip() and not request.session_ref.strip() else None,
                    worktree=worktree,
                    worktree_id=worktree_id,
                )
            created_session_id = ms.record.session_id
            if origin_session_id:
                self.manager.set_spawned_by(ms.record.session_id, origin_session_id)
            summary = self.manager.session_summary(ms)
            self.manager.ensure_session_running(ms.record.session_id)
            if placement_after and placement_after.strip():
                try:
                    summary["placement"] = self._place_session_after(
                        ms.record.project,
                        ms.record.session_id,
                        placement_after,
                        worktree_id=ms.record.worktree_id,
                    )
                except (ValueError, OSError) as placement_error:
                    summary["placement_error"] = str(placement_error)
            self._broadcast_project_state_snapshot(ms.record.project, ms.record.worktree_id)
            # Taken before the prompt goes in: an answer can beat the reply to this call, and a boundary
            # taken afterwards would leave that answer behind it.
            since = self._now_stamp(prompt)
            delivery = await self.manager.submit_prompt(ms.record.session_id, prompt, request.bracketed)
            latest = self.manager.session_summary(ms)
            latest["placement"] = summary.get("placement")
            latest["placement_error"] = summary.get("placement_error")
            summary = latest
            summary.update(self._delivery_fields(delivery, since))
            if delivery.submitted and origin_session_id and request.write_back:
                self._schedule_task_result_delivery(ms.record.session_id, origin_session_id, since)
            return summary
        except (ValueError, OSError) as task_error:
            if request.worktree and worktree is not None and created_session_id is None:
                self.worktrees.finish(worktree, "discard")
            raise HTTPException(status_code=400, detail=str(task_error)) from task_error

    def _resolve_origin_session(self, reference: str) -> str | None:
        resolved_session_id = self._find_open_session_id_by_reference(reference)
        if resolved_session_id is None:
            raise ValueError(f"no open originating session found: {reference}")
        return resolved_session_id

    def _find_open_session_id_by_reference(self, reference: str) -> str | None:
        requested = reference.strip()
        if not requested:
            return None
        matches = [session for session in self.manager.list_sessions(None)
                   if str(session.get("session_id", "")) == requested or requested.casefold() in self._placement_names(session)]
        if len(matches) > 1:
            raise ValueError(f"session name is ambiguous: {reference}")
        return str(matches[0]["session_id"]) if matches else None

    def _schedule_task_result_delivery(self, child_session_id: str, origin_session_id: str,
                                       since: str = "") -> None:
        job = asyncio.create_task(self._deliver_task_result(child_session_id, origin_session_id, since))
        self._task_delivery_jobs.add(job)
        job.add_done_callback(self._forget_task_delivery_job)

    def _forget_task_delivery_job(self, job: asyncio.Task) -> None:
        self._task_delivery_jobs.discard(job)

    async def _deliver_task_result(self, child_session_id: str, origin_session_id: str,
                                   since: str = "") -> None:
        """Send the child's result back to the agent that asked for it, once there is a result.

        What the child says while it works is not a result: "I will look at the files now" delivered as
        one ends the job, and the answer that follows is never sent. The child has answered when the
        prompt this job was started for has an answer after it in the transcript and the child is not
        working on anything -- and what the child said before that prompt answers the request before.
        """
        started_at = time.monotonic()
        last_turn: dict[str, object] | None = None
        status = "error"
        settled = 0
        while self.manager.has_session(child_session_id):
            summary = self.manager.session_summary_by_id(child_session_id)
            working = summary.get("processing") or summary.get("needs_attention")
            candidate = None if working else \
                await self._read_last_turn_once(child_session_id, final_only=True, since=since)
            if candidate is not None and candidate == last_turn:
                settled += 1
            else:
                settled = 0
            last_turn = candidate
            # An agent that says which message ended its turn has said so; one that does not is taken
            # at its word only once it has stopped adding to it, because "I will look at the files now"
            # is an assistant message like any other and delivering it ends this job. An agent waiting
            # to be let through has stopped for a reason of its own, and says the same thing all the
            # while, so quiet is not evidence there either.
            if candidate is not None and (candidate.get("final") is True or
                                          settled >= TermdeckConfig.TASK_RESULT_SETTLE_POLLS):
                status = "error" if summary.get(ApiFields.EXIT_CODE) not in (None, 0) else "completed"
                break
            if not summary.get(ApiFields.RUNNING):
                break
            if time.monotonic() - started_at >= TermdeckConfig.TASK_RESULT_MAX_WAIT_SECONDS:
                break
            await asyncio.sleep(0.5)
        if not self.manager.has_session(origin_session_id):
            return
        if last_turn is None and self.manager.has_session(child_session_id):
            last_turn = await self._read_last_turn(child_session_id, final_only=True, since=since)
        response_text = self._format_task_result(child_session_id, status, last_turn)
        delivery_locks = getattr(self, "_origin_delivery_locks", {})
        lock = delivery_locks.setdefault(origin_session_id, asyncio.Lock())
        self._origin_delivery_locks = delivery_locks
        async with lock:
            origin_summary = self.manager.session_summary_by_id(origin_session_id)
            delivery = await self.manager.submit_prompt(origin_session_id, response_text, True,
                                                        bool(origin_summary.get("processing")))
            if not delivery.submitted:
                print(f"termdeck could not hand {child_session_id}'s result to {origin_session_id}: "
                      f"{delivery.detail}", flush=True)

    async def _read_last_turn(self, session_id: str, final_only: bool = False,
                              since: str = "") -> dict[str, object] | None:
        for attempt in range(12):
            turn = await self._read_last_turn_once(session_id, final_only, since)
            if turn is not None:
                return turn
            if attempt < 11:
                await asyncio.sleep(0.25)
        return None

    async def _read_last_turn_once(self, session_id: str, final_only: bool = False,
                                   since: str = "") -> dict[str, object] | None:
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        responses = await asyncio.to_thread(self._recent_assistant_turns, agent_kind, cwd, agent_session_id,
                                            1, final_only, self._parse_since(since))
        return responses[-1] if responses else None

    @staticmethod
    def _is_assistant_turn(turn: dict[str, object], final_only: bool = False) -> bool:
        """Is this something the agent said, and of the kind asked for?

        Only Codex says which of its messages ended a turn, so an agent that says nothing about it has
        every message taken as a response: read as "not final", a Claude terminal had no responses at
        all and a caller waiting on one waited forever.
        """
        return str(turn.get("role", "")) == "assistant" and (not final_only or bool(turn.get("final", True)))

    @staticmethod
    def _turn_time(turn: dict[str, object]) -> datetime | None:
        try:
            stamped = datetime.fromisoformat(str(turn.get("timestamp", "")).replace("Z", "+00:00"))
        except ValueError:
            return None
        return stamped if stamped.tzinfo else stamped.replace(tzinfo=timezone.utc)

    @classmethod
    def _latest_assistant_turn(cls, turns: list[dict[str, object]],
                               final_only: bool = False) -> dict[str, object] | None:
        return next((turn for turn in reversed(turns) if cls._is_assistant_turn(turn, final_only)), None)

    @staticmethod
    def _format_task_result(session_id: str, status: str, last_turn: dict[str, object] | None) -> str:
        if last_turn is None:
            return f"[TermDeck task {session_id} {status}] No agent response was produced."
        text = str(last_turn.get("text", "")).strip()
        return f"[TermDeck task {session_id} {status}]\n{text}" if text else f"[TermDeck task {session_id} {status}]\n{json.dumps(last_turn, ensure_ascii=False)}"

    async def _session_children_status(self, session_id: str) -> dict[str, object]:
        """How every child of a session is doing, each in the shape of its own status call."""
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        children = self.manager.child_session_ids(session_id)
        return {"session_id": session_id,
                "children": [await self._session_status(child) for child in children]}

    async def _session_status(self, session_id: str) -> dict[str, object]:
        """Everything about how a session is doing: the process, the agent, and the transcript tail."""
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        summary = self.manager.session_summary_by_id(session_id)
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        transcript = await asyncio.to_thread(
            self.transcripts.history_page,
            agent_kind,
            cwd,
            agent_session_id,
            None,
            max(20, min(TranscriptService.HISTORY_PAGE_TURNS, 160)),
        )
        turns = transcript.get("turns", [])
        latest_turn = self._latest_assistant_turn(turns)
        return {
            "session_id": session_id,
            "completed": not bool(summary.get(ApiFields.RUNNING)) and summary.get(ApiFields.EXIT_CODE) is not None,
            "output_path": summary.get("output_path"),
            "transcript": {
                "tail": transcript.get("turns", []),
                "before": transcript.get("before"),
                "has_more": transcript.get("has_more", False),
            },
            "latest_turn": latest_turn,
            "agent_session_id": agent_session_id,
            "monitoring_url": f"/api/sessions/{session_id}/response",
            **summary,
        }

    async def _session_response(self, session_id: str, limit: int = 1, since: str = "") -> dict[str, object]:
        """What an agent said back, most recent last.

        ``limit`` counts responses, not transcript entries, so a caller asking for five gets five
        things the agent said rather than five entries of which four are thinking and a command.

        ``since`` is what ties a response to a prompt, and a caller waiting on one wants it: submitting
        a prompt hands back the instant it went in, and a response stamped after that instant is a
        response to it. Nothing else establishes that. A terminal runs for as long as it is open, so
        its status says nothing about responses; an agent that has not started is not processing, and
        one waiting on a person is not either -- in both cases the newest response in the transcript
        belongs to the request before. That one is what ``since`` leaves out.
        """
        return await self._session_responses(session_id, limit, False, since)

    async def _session_final_response(self, session_id: str, limit: int = 1,
                                      since: str = "") -> dict[str, object]:
        """The same, with what an agent said on its way through the work left out.

        Only Codex marks which of its messages ended a turn; an agent that marks nothing has every
        response taken as one, so this never comes back empty merely because an agent says nothing
        about it.
        """
        return await self._session_responses(session_id, limit, True, since)

    async def _session_responses(self, session_id: str, limit: int, final: bool,
                                 since: str) -> dict[str, object]:
        resolved_session_id = session_id if self.manager.has_session(session_id) else None
        if resolved_session_id is None:
            try:
                resolved_session_id = self._find_open_session_id_by_reference(session_id)
            except ValueError as ambiguous_error:
                raise HTTPException(status_code=409, detail=str(ambiguous_error)) from ambiguous_error
        if resolved_session_id is None:
            raise HTTPException(status_code=404, detail=session_id)
        if limit < 1:
            raise HTTPException(status_code=422, detail="limit must be at least 1")
        after = self._parse_since(since)
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(resolved_session_id)
        responses = await asyncio.to_thread(self._recent_assistant_turns, agent_kind, cwd, agent_session_id,
                                            min(limit, TermdeckConfig.LAST_TURNS_MAX), final, after)
        # Read after the transcript, not before it: a summary taken first can say an agent is working
        # while the response it produced meanwhile is already in hand, which reads as one still to come.
        summary = self.manager.session_summary_by_id(resolved_session_id)
        running = bool(summary.get(ApiFields.RUNNING))
        exit_code = summary.get(ApiFields.EXIT_CODE)
        status = "running" if running else "error" if exit_code is not None and exit_code != 0 else "completed"
        return {"session_id": resolved_session_id, "status": status,
                "processing": bool(summary.get("processing")),
                "needs_attention": bool(summary.get("needs_attention")), "responses": responses}

    @classmethod
    def _now_stamp(cls, text: str = "") -> str:
        """What a caller gets back for the prompt it just sent, and hands to ``response?since=``.

        The instant, in the shape the transcripts stamp their turns with and one a query string takes
        as it is: a `+00:00` offset has to be escaped, and a caller pasting back what it was given
        should not have to know that. With the prompt comes a mark of what was said, because the
        instant alone cannot tell two waiting prompts apart -- a second prompt sent while the first
        still waits is recorded after it, and the first one's answer arrives after the second was sent.
        """
        stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return f"{stamp}~{cls._prompt_mark(text)}" if text.strip() else stamp

    @staticmethod
    def _prompt_mark(text: str) -> str:
        """Enough of the prompt to recognise it in the transcript, and nothing anyone has to read."""
        return hashlib.sha256(" ".join(text.split()).encode("utf-8")).hexdigest()[:12]

    @classmethod
    def _parse_since(cls, since: str) -> tuple[datetime, str] | None:
        if not since.strip():
            return None
        stamp, _, mark = since.strip().partition("~")
        try:
            stamped = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        except ValueError as error:
            raise HTTPException(status_code=422,
                                detail=f"since must be what the prompt call returned: {since}") from error
        return (stamped if stamped.tzinfo else stamped.replace(tzinfo=timezone.utc)), mark

    async def _session_last_turn(self, session_id: str, final: bool = False) -> dict[str, object]:
        """The latest response, in the shape the call that used to serve it returned.

        Undocumented: it is here so a script written against the old call keeps working, not to be
        written against. New callers ask ``response``, which can say how many it wants and which
        prompt it is waiting on.
        """
        result = await self._session_responses(session_id, 1, final, "")
        responses = result["responses"]
        return {"session_id": result["session_id"], "status": result["status"],
                "processing": result["processing"], "needs_attention": result["needs_attention"],
                "last_turn": responses[-1] if responses else None}

    def _recent_assistant_turns(self, agent_kind: str, cwd: str, agent_session_id: str | None, limit: int,
                                final_only: bool, since: datetime | None = None) -> list[dict[str, object]]:
        """The last ``limit`` responses from a transcript, oldest first.

        Most of a transcript is not responses -- thinking, commands, their output -- so one page of it
        can hold a single one. Pages are read backwards from the end until enough have been found, the
        transcript runs out, or the walk hits its bound; that bound can return fewer than were asked
        for while older responses are still there.

        With ``since``, the boundary is the prompt itself rather than the instant it was sent: the
        prompt the transcript recorded for it, and everything the agent said after that. A prompt sent
        while the agent was busy waits its turn, and the one ahead of it can be answered in between;
        that answer is before this prompt in the transcript, so it is not this prompt's. Until the
        transcript has the prompt, nothing has answered it.
        """
        collected: list[dict[str, object]] = []
        before: int | None = None
        for _ in range(TermdeckConfig.LAST_TURNS_MAX_PAGES):
            page = self.transcripts.history_page(agent_kind, cwd, agent_session_id, before,
                                                 TranscriptService.HISTORY_PAGE_TURNS)
            turns = page.get("turns", [])
            collected = [*turns, *collected]
            before = page.get("before")
            if since is not None:
                # A page holding the prompt can still begin after it, and the prompt the boundary wants
                # is the first one -- so reading stops when this page reaches back past the instant
                # asked about, not at the first prompt that turns up on the newest page.
                if self._page_precedes(turns, since[0]):
                    break
            elif len([turn for turn in collected if self._is_assistant_turn(turn, final_only)]) >= limit:
                break
            if not page.get("has_more") or before is None:
                break
        if since is not None:
            index = self._prompt_index(collected, since)
            if index is None:
                return []
            collected = collected[index + 1:]
            # Asked about one prompt, answer for that prompt: what the agent said after the next one
            # went in answers that one. A bare instant names no prompt, so it keeps everything since.
            if since[1]:
                ends = next((at for at, turn in enumerate(collected) if str(turn.get("role", "")) == "user"),
                            len(collected))
                collected = collected[:ends]
        return [turn for turn in collected if self._is_assistant_turn(turn, final_only)][-limit:]

    @classmethod
    def _prompt_index(cls, turns: list[dict[str, object]], since: tuple[datetime, str]) -> int | None:
        """Where in these turns the prompt this caller sent was recorded.

        The instant narrows it down and what was said settles it: two prompts can be waiting at once,
        and then the instant alone picks whichever was recorded first, which is the other one.
        """
        stamped_after, mark = since
        for index, turn in enumerate(turns):
            stamped = cls._turn_time(turn)
            if str(turn.get("role", "")) != "user" or stamped is None or stamped < stamped_after:
                continue
            if not mark or cls._prompt_mark(str(turn.get("text", ""))) == mark:
                return index
        return None

    @classmethod
    def _page_precedes(cls, turns: list[dict[str, object]], since: datetime) -> bool:
        stamps = [stamped for stamped in (cls._turn_time(turn) for turn in turns) if stamped is not None]
        return bool(stamps) and max(stamps) <= since

    async def _submit_prompt(self, session_id: str, request: SubmitPromptRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        if not request.text.strip():
            raise HTTPException(status_code=400, detail="prompt text cannot be empty")
        try:
            self.manager.ensure_session_running(session_id)
            # Taken before the prompt goes in: an answer can beat the reply to this call, and a boundary
            # taken afterwards would leave that answer behind it.
            since = self._now_stamp(request.text)
            delivery = await self.manager.submit_prompt(session_id, request.text, request.bracketed)
        except ValueError as prompt_error:
            raise HTTPException(status_code=409, detail=str(prompt_error)) from prompt_error
        return {"session": self.manager.session_summary_by_id(session_id), **self._delivery_fields(delivery, since)}

    @staticmethod
    def _delivery_fields(delivery: PromptDelivery, since: str) -> dict[str, object]:
        """What a caller is told about a prompt it sent: whether it went in, and where its answer starts.

        `delivery` says what is known. Only a prompt that did not go in is reported as not submitted,
        since that is the one it is safe to send again; one that went in unseen may well have arrived,
        and sending it again would give the agent it twice. A prompt that did not go in has no answer
        coming, so it has no `since` to wait from.
        """
        fields: dict[str, object] = {"prompt_submitted": delivery.submitted, "queued": delivery.queued,
                                     "delivery": delivery.outcome, "delivery_detail": delivery.detail}
        if delivery.submitted:
            # Where this prompt starts. What answered it is what the agent said after the transcript
            # recorded the prompt itself, which is the only thing that ties an answer to a request.
            fields["since"] = since
        return fields

    async def _interrupt_session(self, session_id: str) -> dict[str, object]:
        # One Escape is often swallowed; two in quick succession read as a double-press with its own
        # meaning. Three spaced presses stop reliably without either failure.
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        self.manager.ensure_session_running(session_id)
        summary = self.manager.session_summary_by_id(session_id)
        key = agents.agent_cli(str(summary.get("agent_kind", "none"))).interrupt_input
        for press in range(3):
            self.manager.write_input(session_id, key)
            if press < 2:
                await asyncio.sleep(0.75)
        return self.manager.session_summary_by_id(session_id)

    async def _escape_session(self, session_id: str) -> dict[str, object]:
        # One Esc, as a key press: closes whatever the agent has open over its composer. Not an interrupt,
        # whose three presses would go on to act on the composer once that is shut.
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        self.manager.ensure_session_running(session_id)
        self.manager.write_input(session_id, "\x1b")
        return self.manager.session_summary_by_id(session_id)

    async def _agent_hook(self, request: AgentHookRequest, state: str = "") -> dict[str, object]:
        """Receive a Claude Code hook payload and flag the matching terminal as waiting on the user.

        Claude posts its own hook JSON verbatim, so the body carries `session_id` (the agent session,
        not the TermDeck one). Hooks run for every Claude Code session on the machine; one that does not
        belong to a terminal here is a normal no-op.
        """
        if state == TermdeckConfig.AGENT_HOOK_COMPACT_STATE:
            matched = self.manager.apply_agent_compaction_hook(request.session_id)
            return {"matched_session_id": matched, "compacting": True}
        attention = state == TermdeckConfig.AGENT_HOOK_ATTENTION_STATE
        matched = self.manager.apply_agent_attention_hook(request.session_id, attention)
        return {"matched_session_id": matched, "attention": attention}

    async def _follow_up_task_prompt(self, session_id: str, request: FollowUpTaskPromptRequest) -> dict[str, object]:
        return await self._submit_prompt(session_id, SubmitPromptRequest(
            text=request.prompt, bracketed=request.bracketed))

    async def _launch_terminal_batch(self, request: BatchTerminalsRequest) -> dict[str, object]:
        if not request.terminals:
            raise HTTPException(status_code=400, detail="terminals cannot be empty")
        if len(request.terminals) > TermdeckConfig.TERMINAL_BATCH_MAX_ITEMS:
            raise HTTPException(status_code=400,
                                detail=f"at most {TermdeckConfig.TERMINAL_BATCH_MAX_ITEMS} terminals per request")
        if not request.prompt.strip() and not any(item.prompt and item.prompt.strip() for item in request.terminals):
            raise HTTPException(status_code=400, detail="a shared prompt or per-terminal prompt is required")
        # The same defaults a single spawn takes from its origin (_resolve_creation_scope): its project,
        # worktree and cwd unless a project is named, and a place right after it.
        try:
            origin_session_id = self._resolve_origin_session(request.origin_session) if request.origin_session.strip() else None
        except ValueError as origin_error:
            raise HTTPException(status_code=400, detail=str(origin_error)) from origin_error
        origin = self.manager.session_summary_by_id(origin_session_id) if origin_session_id else {}
        explicit_project = request.project.strip()
        shared_project = explicit_project or str(origin.get("project", ""))
        shared_worktree_id = request.worktree_id.strip() or (
            "root" if explicit_project else str(origin.get("worktree_id") or "root"))
        shared_cwd = request.cwd.strip() or ("" if explicit_project else str(origin.get("cwd", "")))
        shared_after = f"session:{origin_session_id}" if origin_session_id else request.after

        results: list[dict[str, object]] = []
        placement_cursors: dict[tuple[str, str, str], str] = {}
        for item in request.terminals:
            result: dict[str, object] = {"name": item.name}
            worktree: WorktreeMetadata | None = None
            try:
                name = item.name.strip()
                if not name:
                    raise ValueError("terminal name cannot be empty")
                prompt = request.prompt if item.prompt is None else item.prompt
                if not prompt.strip():
                    raise ValueError(f"prompt is empty for terminal {name}")
                model = request.model if item.model is None else item.model
                model_name = request.model_name if item.model_name is None else item.model_name
                additional_args = request.additional_args if item.additional_args is None else item.additional_args
                permission = request.permission if item.permission is None else item.permission
                cwd = shared_cwd if item.cwd is None else item.cwd
                project = shared_project if item.project is None else item.project
                session_ref = item.session_ref or ""
                bracketed = request.bracketed if item.bracketed is None else item.bracketed
                placement_after = shared_after if item.after is None else item.after
                worktree_enabled = request.worktree if item.worktree is None else item.worktree
                worktree_branch = request.worktree_branch if item.worktree_branch is None else item.worktree_branch
                worktree_base = request.worktree_base if item.worktree_base is None else item.worktree_base
                requested_worktree_id = shared_worktree_id if item.worktree_id is None else item.worktree_id
                if worktree_enabled and session_ref.strip():
                    raise ValueError("an existing agent session cannot be resumed in a new worktree")
                project = self._resolve_project_from_after_anchor(placement_after, project)
                command = self.manager.command_for_new_session(
                    model, permission, session_ref, model_name or "", additional_args or "")
                worktree_id = requested_worktree_id.strip() or "root"
                if worktree_enabled:
                    worktree = self._create_worktree(cwd, project, name, worktree_branch, worktree_base)
                    project = project or self.manager.registry.ensure_project_for_cwd(Path(worktree.repository))
                    cwd = worktree.path
                    worktree_id = worktree.worktree_id
                else:
                    project, selected = self._selected_worktree(project, cwd, worktree_id)
                    cwd = selected.path if selected else cwd or self.manager.registry.root_for(project) or str(TermdeckConfig.DEFAULT_CWD)
                    worktree = selected.metadata() if selected else None
                ms = self.manager.create_session(
                    command, worktree.path if worktree else cwd, name, project,
                    description=item.description,
                    agent_rename=name if not session_ref.strip() else None,
                    worktree=worktree,
                    worktree_id=worktree_id,
                )
                if origin_session_id:
                    self.manager.set_spawned_by(ms.record.session_id, origin_session_id)
                result["session"] = self.manager.session_summary(ms)

                if placement_after and placement_after.strip():
                    actual_project = ms.record.project
                    placement_key = (actual_project, ms.record.worktree_id, placement_after.strip().casefold())
                    try:
                        placement = self._place_session_after(
                            actual_project,
                            ms.record.session_id,
                            placement_after,
                            placement_cursors.get(placement_key),
                            worktree_id=ms.record.worktree_id,
                        )
                        placement_cursors[placement_key] = placement["token"]
                        result["placement"] = placement
                    except (ValueError, OSError) as placement_error:
                        result["placement_error"] = str(placement_error)

                self._broadcast_project_state_snapshot(ms.record.project, ms.record.worktree_id)
                self.manager.ensure_session_running(ms.record.session_id)
                since = self._now_stamp(prompt)
                delivery = await self.manager.submit_prompt(ms.record.session_id, prompt, bracketed)
                result.update(self._delivery_fields(delivery, since))
                result["session"] = self.manager.session_summary(ms)
            except (ValueError, OSError) as batch_error:
                if worktree is not None and "session" not in result:
                    self.worktrees.finish(worktree, "discard")
                result["error"] = str(batch_error)
            results.append(result)
        created = sum(1 for result in results if "session" in result)
        submitted = sum(1 for result in results if result.get("prompt_submitted"))
        placement_failed = sum(1 for result in results if "placement_error" in result)
        return {"requested": len(results), "created": created, "prompt_submitted": submitted,
                "failed": len(results) - submitted, "placement_failed": placement_failed, "items": results}

    async def _session_usage(self, session_id: str) -> dict[str, int | str | None]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        return await asyncio.to_thread(self.manager.session_usage, session_id)

    async def _list_agent_models(self, agent_kind: str) -> dict[str, object]:
        """The models an agent takes. Codex publishes a catalog over its app server; anything else is
        asked through its own adapter, and an agent that does not say answers with nothing."""
        if agent_kind == agents.CodexCli.kind:
            return await self._list_codex_models()
        try:
            agent = agents.agent_cli(agent_kind)
        except ValueError:
            raise HTTPException(status_code=404, detail=f"unknown agent: {agent_kind}") from None
        try:
            return {"models": await agent.list_models()}
        except (FileNotFoundError, OSError, RuntimeError, TimeoutError) as catalog_error:
            raise HTTPException(status_code=503, detail=str(catalog_error)) from catalog_error

    async def _list_codex_models(self) -> dict[str, object]:
        try:
            return {"models": await self.codex_models.list_models()}
        except (FileNotFoundError, OSError, RuntimeError, TimeoutError) as catalog_error:
            raise HTTPException(status_code=503, detail=str(catalog_error)) from catalog_error

    async def _change_session_model(self, session_id: str, request: SessionModelRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        try:
            models = await self.codex_models.list_models()
        except (FileNotFoundError, OSError, RuntimeError, TimeoutError) as catalog_error:
            raise HTTPException(status_code=503, detail=str(catalog_error)) from catalog_error
        model_index = next((index for index, item in enumerate(models) if item["id"] == request.model_id), -1)
        if model_index < 0:
            raise HTTPException(status_code=400, detail=f"unknown Codex model: {request.model_id}")
        efforts = models[model_index]["reasoning_efforts"]
        effort_index = next((index for index, item in enumerate(efforts)
                             if item["value"] == request.reasoning_effort), -1)
        if effort_index < 0:
            raise HTTPException(status_code=400, detail=f"unsupported reasoning effort: {request.reasoning_effort}")
        try:
            await self.manager.change_codex_model(session_id, model_index + 1, request.reasoning_effort)
        except RuntimeError as model_error:
            raise HTTPException(status_code=409, detail=str(model_error)) from model_error
        except ValueError as model_error:
            raise HTTPException(status_code=400, detail=str(model_error)) from model_error
        return {"model": request.model_id, "reasoning_effort": request.reasoning_effort,
                "session": self.manager.session_summary_by_id(session_id)}

    async def _session_history(self, session_id: str) -> list[dict[str, object]]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        return self.transcripts.transcript_for(agent_kind, cwd, agent_session_id)

    async def _session_history_page(self, session_id: str, before: int | None = None,
                                    limit: int = TranscriptService.HISTORY_PAGE_TURNS) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        return await asyncio.to_thread(self.transcripts.history_page, agent_kind, cwd, agent_session_id, before, limit)

    async def _search_terminal_buffers(self, q: str, case_sensitive: bool = False, regex: bool = False) -> list[dict[str, object]]:
        if not q.strip():
            return []
        try:
            return self.manager.search_terminal_buffers(q, case_sensitive, regex)
        except re.error as search_error:
            raise HTTPException(status_code=400, detail=f"invalid regular expression: {search_error}") from search_error
        except ValueError as search_error:
            raise HTTPException(status_code=400, detail=str(search_error)) from search_error

    async def _search_history(self, q: str, include_operations: bool = False) -> dict[str, object]:
        if not q.strip():
            return {"indexing": self.history_index.indexing, "degraded": self.history_index.degraded,
                    "results": []}
        results = await asyncio.to_thread(self.history_index.search, q, include_operations)
        open_sessions = {(item.get("agent_kind"), item.get("agent_session_id")): item
                         for item in self.manager.list_sessions(None) if item.get("agent_session_id")}
        closed_sessions = {(item.get("agent_kind"), item.get("agent_session_id")): item
                           for item in self.manager.list_closed_sessions(None) if item.get("agent_session_id")}
        enriched: list[dict[str, object]] = []
        for result in results:
            key = (result.get("agent_kind"), result.get("agent_session_id"))
            open_session = open_sessions.get(key)
            closed_session = closed_sessions.get(key)
            parent_key = (result.get("agent_kind"), result.get("parent_agent_session_id"))
            parent_open_session = open_sessions.get(parent_key) if result.get("is_subagent") else None
            parent_closed_session = closed_sessions.get(parent_key) if result.get("is_subagent") else None
            result["parent_open_session_id"] = parent_open_session.get("session_id") if parent_open_session else None
            result["parent_closed_session_id"] = parent_closed_session.get("session_id") if parent_closed_session else None
            result["parent_status"] = (("open" if parent_open_session else
                                         "closed" if parent_closed_session else "not_open")
                                        if result.get("is_subagent") else None)
            result["parent_title"] = ((parent_open_session or parent_closed_session or {}).get("title")
                                       or result.get("parent_title") if result.get("is_subagent") else None)
            result["parent_cwd"] = ((parent_open_session or parent_closed_session or {}).get("cwd")
                                     or result.get("parent_cwd") if result.get("is_subagent") else None)
            result["status"] = "open" if open_session else "closed" if closed_session else "not_open"
            result["open_session_id"] = open_session.get("session_id") if open_session else None
            result["closed_session_id"] = closed_session.get("session_id") if closed_session else None
            if open_session:
                result["title"] = open_session.get("title") or result.get("title")
                result["cwd"] = open_session.get("cwd") or result.get("cwd")
            elif closed_session:
                result["title"] = closed_session.get("title") or result.get("title")
                result["cwd"] = closed_session.get("cwd") or result.get("cwd")
            if str(result.get("title", "")).startswith(("<user_instructions>", "<INSTRUCTIONS>", "# AGENTS.md")):
                result["title"] = f"{result.get('agent_kind', 'agent')} · {Path(str(result.get('cwd', ''))).name or 'session'}"
            enriched.append(result)
        return {"indexing": self.history_index.indexing, "degraded": self.history_index.degraded,
                "results": enriched}

    async def _history_context(self, source: str, line: int, radius: int = 4, q: str = "",
                               include_operations: bool = False) -> dict[str, object]:
        try:
            return await asyncio.to_thread(self.history_index.context, source, line, radius, q, include_operations)
        except (FileNotFoundError, OSError, ValueError) as context_error:
            raise HTTPException(status_code=404, detail=str(context_error)) from context_error

    async def _restart_session(self, session_id: str, permission: str = "",
                               request: RestartSessionRequest | None = None) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        try:
            request_permission = request.permission.strip() if request else ""
            permission = permission.strip() or request_permission
            await self.manager.restart_session(session_id, permission,
                                               request.additional_args if request else "",
                                               request.model_name if request else "",
                                               bool(request.disable_effects) if request else False)
        except RuntimeError as restart_error:
            raise HTTPException(status_code=409, detail=str(restart_error)) from restart_error
        except ValueError as restart_error:
            raise HTTPException(status_code=400, detail=str(restart_error)) from restart_error
        return self.manager.session_summary_by_id(session_id)

    async def _stop_session(self, session_id: str) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        if not await self.manager.stop_session(session_id):
            raise HTTPException(status_code=409, detail="could not terminate the detached terminal process tree")
        return self.manager.session_summary_by_id(session_id)

    async def _dismiss_session_attention(self, session_id: str) -> dict[str, object]:
        """Drop a terminal's attention badge without answering its prompt."""
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        self.manager.dismiss_attention(session_id)
        return self.manager.session_summary_by_id(session_id)

    async def _fork_session(self, session_id: str, request: ForkSessionRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        source = self.manager.session_summary_by_id(session_id)
        worktree = None
        try:
            if request.worktree:
                worktree = self._create_worktree(str(source.get("cwd", "")), str(source.get("project", "")),
                                                  request.title, request.worktree_branch, request.worktree_base)
            elif request.worktree_id.strip() and request.worktree_id.strip() != "root":
                project = str(source.get("project", ""))
                root = self.manager.registry.root_for(project)
                if root is None:
                    raise ValueError(f"unknown project: {project}")
                worktree = self.worktree_registry.get(project, root, request.worktree_id).metadata()
            forked = await self.manager.afork_session(session_id, request.title, worktree)
        except (ValueError, OSError) as fork_error:
            if worktree is not None:
                self.worktrees.finish(worktree, "discard")
            raise HTTPException(status_code=400, detail=str(fork_error)) from fork_error
        result = self.manager.session_summary(forked)
        result["placement"] = self._place_session_after(
            forked.record.project, forked.record.session_id, f"session:{session_id}",
            worktree_id=forked.record.worktree_id)
        self._broadcast_project_state_snapshot(forked.record.project, forked.record.worktree_id)
        return result

    async def _review_worktree(self, session_id: str) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        try:
            metadata = self._worktree_metadata_from_summary(self.manager.session_summary_by_id(session_id))
            return self.worktrees.review(metadata)
        except (ValueError, OSError) as review_error:
            raise HTTPException(status_code=409, detail=str(review_error)) from review_error

    async def _finish_worktree(self, session_id: str, request: WorktreeFinishRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        try:
            metadata = self._worktree_metadata_from_summary(self.manager.session_summary_by_id(session_id))
            action = request.action.strip().lower()
            if action == "keep":
                result = self.worktrees.finish(metadata, action, request.target_branch)
                self.manager.mark_worktree_unmanaged(session_id)
                result["session"] = self.manager.session_summary_by_id(session_id)
                return result
            if not await self.manager.stop_session_process_for_worktree(session_id):
                raise ValueError("could not stop the terminal before changing its worktree")
            result = self.worktrees.finish(metadata, action, request.target_branch)
            if not await self.manager.remove_session_after_worktree_finish(session_id):
                raise ValueError("worktree finished but the terminal record could not be removed")
            result["session_id"] = session_id
            return result
        except (ValueError, OSError) as finish_error:
            raise HTTPException(status_code=409, detail=str(finish_error)) from finish_error

    async def _rename_session(self, session_id: str, request: RenameSessionRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        self.manager.rename_session(session_id, request.title)
        return self.manager.session_summary_by_id(session_id)

    async def _set_session_description(self, session_id: str, request: SessionDescriptionRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        self.manager.set_session_description(session_id, request.description, request.append)
        return self.manager.session_summary_by_id(session_id)

    async def _set_session_spawned_by(self, session_id: str, request: SessionSpawnedByRequest) -> dict[str, object]:
        """File a terminal under another one by hand.

        The task API records this for agents it spawns, but only from the moment it started doing so,
        and a terminal started from the UI has no origin to record. This is how an existing deck gets
        its stacks, and how a wrong parent is undone.
        """
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        parent_session_id = request.parent_session_id.strip()
        if not parent_session_id:
            self.manager.clear_spawned_by(session_id)
        elif parent_session_id == session_id:
            raise HTTPException(status_code=400, detail="a terminal cannot be filed under itself")
        elif not self.manager.has_session(parent_session_id):
            raise HTTPException(status_code=404, detail=parent_session_id)
        elif self.manager.would_cycle_spawned_by(session_id, parent_session_id):
            raise HTTPException(status_code=400, detail="that parent is already filed under this terminal")
        else:
            self.manager.set_spawned_by(session_id, parent_session_id)
        summary = self.manager.session_summary_by_id(session_id)
        # The session list each window holds comes from these snapshots. Without one here, a snapshot sent
        # just before (say, by the create this terminal came from) was the last word, and arriving behind
        # the window's own refresh it put the terminal back out of its parent's stack until a reload.
        self._broadcast_project_state_snapshot(str(summary.get("project", "")), str(summary.get("worktree_id") or ""))
        return summary

    async def _move_session_to_project(self, session_id: str, request: MoveSessionProjectRequest) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        previous = self.manager.session_summary_by_id(session_id)
        try:
            self.manager.move_session_to_project(session_id, request.project)
        except ValueError as project_error:
            raise HTTPException(status_code=400, detail=str(project_error)) from project_error
        self._broadcast_project_state_snapshot(str(previous.get("project", "")),
                                                str(previous.get("worktree_id") or "root"))
        current = self.manager.session_summary_by_id(session_id)
        self._broadcast_project_state_snapshot(str(current.get("project", "")),
                                                str(current.get("worktree_id") or "root"))
        return current

    async def _delete_session(self, session_id: str, request: CloseSessionRequest | None = None) -> dict[str, object]:
        if not self.manager.has_session(session_id):
            raise HTTPException(status_code=404, detail=session_id)
        previous = self.manager.session_summary_by_id(session_id)
        group_name = request.group_name if request else ""
        ancestor_session_ids: list[str] = []
        parent_id = previous.get("spawned_by_session_id")
        seen = {session_id}
        while parent_id and str(parent_id) not in seen and self.manager.has_session(str(parent_id)):
            parent_id = str(parent_id)
            seen.add(parent_id)
            parent = self.manager.session_summary_by_id(parent_id)
            if parent["project"] != previous["project"] or parent.get("worktree_id", "root") != previous.get("worktree_id", "root"):
                break
            ancestor_session_ids.append(parent_id)
            parent_id = parent.get("spawned_by_session_id")
        child_session_ids: list[str] = []
        for child_id in self.manager.child_session_ids(session_id):
            child = self.manager.session_summary_by_id(child_id)
            if child["project"] == previous["project"] and child.get("worktree_id", "root") == previous.get("worktree_id", "root"):
                child_session_ids.append(child_id)
        released_name, released_id = self._release_session_group(session_id, ancestor_session_ids, child_session_ids, persist=False)
        group_name = group_name or released_name
        socket_removed = await self.manager.delete_session(session_id, group_name, released_id)
        if not socket_removed:
            raise HTTPException(status_code=409, detail="could not terminate the detached terminal process tree")
        self._release_session_group(session_id, ancestor_session_ids, child_session_ids)
        self._broadcast_project_state_snapshot(str(previous.get("project", "")),
                                                str(previous.get("worktree_id") or "root"))
        return {ApiFields.DELETED: session_id, "socket_removed": True, "group_name": group_name}

    def _release_session_group(self, session_id: str, ancestor_session_ids: list[str] | None = None,
                               child_session_ids: list[str] | None = None, persist: bool = True) -> tuple[str, str]:
        settings = UiSettings(**self.settings_store.load())
        name, group = "", ""
        changed = False
        for key, state in settings.project_state.items():
            group_id = next((state.session_groups[member] for member in [session_id, *(ancestor_session_ids or [])]
                             if member in state.session_groups), None)
            if group_id is None:
                continue
            group = group or str(group_id)
            name = name or next((entry.get("name", "") for entry in state.terminal_groups
                                 if entry.get("id") == group_id), "")
            if session_id in state.session_groups:
                del state.session_groups[session_id]
                changed = True
            for child_id in child_session_ids or []:
                if child_id not in state.session_groups:
                    state.session_groups[child_id] = group_id
                    changed = True
            settings.project_state[key] = state
        if changed and persist:
            self.settings_store.save(settings.model_dump())
        return name, group

    async def _kill_all_terminals(self) -> dict[str, int]:
        return {"killed": await self.manager.kill_all_running_sessions()}

    async def _kill_stale_terminals(self) -> dict[str, object]:
        return await self.manager.kill_stale_running_sessions(TermdeckConfig.STALE_TERMINAL_AGE_SECONDS)

    async def _restart_server(self) -> dict[str, bool]:
        asyncio.create_task(self._restart_server_with_ownership_fallback())
        return {"restart_scheduled": True}

    async def _restart_server_with_ownership_fallback(self) -> None:
        service_manager_owns_process = await asyncio.to_thread(self._assume_service_manager_when_ownership_unknown)
        if service_manager_owns_process:
            await self._force_restart_server()
            return
        try:
            from termdeck.service_installer import ServiceInstaller

            ServiceInstaller.launch_replacement_after_process_exit(os.getpid())
        except (ImportError, OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            await self._force_restart_server()
            return
        await self._force_restart_server()

    @staticmethod
    def _assume_service_manager_when_ownership_unknown() -> bool:
        try:
            from termdeck.service_installer import ServiceInstaller

            ownership = ServiceInstaller.is_current_process_owned_by_service_manager(os.getpid())
        except (ImportError, OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return True
        return ownership is not False

    @staticmethod
    async def _force_restart_server() -> None:
        await asyncio.sleep(0.25)
        os.kill(os.getpid(), signal.SIGKILL)

    async def _terminal_process_report(self) -> dict[str, object]:
        return await self.manager.terminal_process_report()

    async def _reclaim_orphan_terminals(self) -> dict[str, object]:
        return await self.manager.reclaim_orphan_dtach_sessions()

    async def _record_diagnostics(self, batch: dict) -> dict[str, object]:
        """Append one batch of client diagnostic events to this recording's file.

        The faults being chased here are intermittent, live in the browser rather than the server, and
        are described in prose long after the state that caused them is gone. A recording is the whole
        session instead -- what was done, what the app decided, and the geometry throughout -- written
        as JSONL so it can be read with grep and handed over with a bug report.

        The recording id comes from the client and becomes the filename, so it is reduced to safe
        characters here rather than trusted: an id is not a path.
        """
        recording = re.sub(r"[^0-9A-Za-z._-]", "-", str(batch.get("id") or ""))[:64]
        events = batch.get("events")
        if not recording or not isinstance(events, list):
            return {"ok": False}
        directory = TermdeckConfig.DATA_DIR / TermdeckConfig.DIAGNOSTICS_DIR_NAME
        path = directory / f"{recording}.jsonl"
        try:
            directory.mkdir(parents=True, exist_ok=True)
            # A runaway recorder must not fill the disk; the cap ends the file rather than the session.
            current_size = path.stat().st_size if path.exists() else 0
            if current_size >= TermdeckConfig.DIAGNOSTICS_MAX_BYTES:
                return {"ok": False, "full": True}
            remaining = TermdeckConfig.DIAGNOSTICS_MAX_BYTES - current_size
            full = False
            with path.open("ab") as handle:
                for event in events:
                    line = (json.dumps(event, separators=(",", ":"), default=str)[:100_000] + "\n").encode()
                    if len(line) > remaining:
                        full = True
                        break
                    handle.write(line)
                    remaining -= len(line)
        except OSError:
            return {"ok": False}
        return {"ok": True, "path": str(path), "full": full}

    async def _download_support_bundle(self) -> Response:
        from termdeck import __version__
        from termdeck.environment_check import EnvironmentCheck
        from termdeck.service_installer import ServiceInstaller

        dependency_reports, process_report, lsp_status = await asyncio.gather(
            asyncio.to_thread(EnvironmentCheck.collect_reports), self.manager.terminal_process_report(),
            asyncio.to_thread(self.language_servers.status))
        dependencies = [asdict(report) for report in dependency_reports]
        builder = SupportBundleBuilder(TermdeckConfig.DATA_DIR, ServiceInstaller.log_file())
        remote_status = dict(self.remote_access.status()) | {
            "direct_authentication": self.access_control.authentication_enabled,
            "read_only": self.access_control.read_only,
        }
        archive = await asyncio.to_thread(
            builder.build, __version__, self.server_instance_id, self.settings_store.load(),
            self.manager.list_sessions(None), dependencies, process_report, lsp_status,
            remote_status, len(self.manager.registry.list_projects()))
        timestamp = TimeUtil.now_est_naive().strftime("%Y%m%d-%H%M%S")
        return Response(archive, media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="termdeck-diagnostics-{timestamp}.zip"'})

    async def _ws_terminal(self, websocket: WebSocket, session_id: str) -> None:
        await self._serve_terminal_websocket(websocket, session_id, debug_preview=False)

    async def _ws_terminal_debug(self, websocket: WebSocket, session_id: str) -> None:
        await self._serve_terminal_websocket(websocket, session_id, debug_preview=True)

    async def _serve_terminal_websocket(self, websocket: WebSocket, session_id: str, debug_preview: bool) -> None:
        if not self.manager.has_session(session_id):
            await websocket.close(code=TermdeckConfig.WS_CODE_UNKNOWN_SESSION)
            return
        read_only = bool(websocket.scope.get("state", {}).get("termdeck_read_only"))
        if read_only and not debug_preview and self.manager.session_summary_by_id(session_id).get("dormant"):
            await websocket.close(code=4403, reason="read-only mode cannot start a dormant terminal")
            return
        await websocket.accept()
        screen_repaint = websocket.query_params.get("screen_repaint", "1").lower() not in {"0", "false", "no", "off"}
        have_buffer = websocket.query_params.get("have_buffer", "0").lower() not in {"0", "false", "no", "off"}
        repaint_preserved_buffer = websocket.query_params.get("repaint_preserved_buffer", "0").lower() not in {"0", "false", "no", "off"}
        full_claude_raw_replay = websocket.query_params.get("full_claude_raw_replay", "0").lower() not in {"0", "false", "no", "off"}
        if debug_preview:
            scrollback, queue = self.manager.attach_debug_client(session_id)
        else:
            scrollback, queue = self.manager.attach_client(
                session_id, screen_repaint, have_buffer, repaint_preserved_buffer, full_claude_raw_replay)
        try:
            if debug_preview:
                summary = self.manager.session_summary_by_id(session_id)
                await websocket.send_json({"type": "debug_geometry", "cols": summary["cols"], "rows": summary["rows"],
                                           "running": summary["running"]})
            await asyncio.wait_for(websocket.send_bytes(scrollback), TerminalClientQueue.SEND_TIMEOUT_SECONDS)
            await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.DRAFT,
                                                   WsMessageFields.DRAFT: self.manager.session_draft(session_id),
                                                   WsMessageFields.DRAFT_REVISION:
                                                       self.manager.session_draft_revision(session_id)}))
            if read_only:
                await websocket.send_text(json.dumps({WsMessageFields.TYPE: "access_mode", "read_only": True}))
            client_pump = asyncio.create_task(self._pump_client_to_pty(
                websocket, session_id, read_only, typing_only=debug_preview and not read_only))
            output_pump = asyncio.create_task(self._pump_queue_to_client(websocket, queue))
            done, pending = await asyncio.wait({client_pump, output_pump}, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            for task in done:
                pump_error = task.exception()
                if pump_error is not None and not isinstance(pump_error, (WebSocketDisconnect, RuntimeError)):
                    raise pump_error
        finally:
            self.manager.detach_client(session_id, queue)

    async def _ws_lsp(self, websocket: WebSocket) -> None:
        await websocket.accept()
        send_lock = asyncio.Lock()
        read_only = bool(websocket.scope.get("state", {}).get("termdeck_read_only"))
        root = websocket.query_params.get("root", "")
        path = websocket.query_params.get("path", "")
        language = websocket.query_params.get("language", "")
        uri = ""
        connection: LanguageServerConnection | None = None
        events: asyncio.Queue[dict[str, object]] | None = None
        event_pump: asyncio.Task[None] | None = None
        try:
            open_message = json.loads(await websocket.receive_text())
            if not isinstance(open_message, dict) or open_message.get("type") != "open" or not isinstance(open_message.get("text"), str):
                await self._send_lsp_message(websocket, send_lock, {"type": "status", "available": False,
                                                                    "error": "first language-server message must open a document"})
                return
            connection, uri = await self.language_servers.open_document(root, path, language, open_message["text"])
            events = connection.subscribe()
            await self._send_lsp_message(websocket, send_lock, {"type": "status", "available": True,
                                                                "server": connection.server_name, "uri": uri,
                                                                "capabilities": connection.capabilities})
            event_pump = asyncio.create_task(self._pump_lsp_events(websocket, send_lock, events))
            while True:
                message = json.loads(await websocket.receive_text())
                if not isinstance(message, dict):
                    raise ValueError("language-server client message must be an object")
                message_type = message.get("type")
                if message_type == "change":
                    text = message.get("text")
                    if not isinstance(text, str):
                        raise ValueError("language-server change has no text")
                    await connection.open_document(uri, language, text)
                    continue
                if message_type == "save":
                    text = message.get("text")
                    if not isinstance(text, str):
                        raise ValueError("language-server save has no text")
                    if read_only:
                        continue
                    await connection.save_document(uri, text)
                    continue
                if message_type != "request":
                    raise ValueError(f"unsupported language-server client message: {message_type}")
                request_id = message.get("requestId")
                method = message.get("method")
                params = message.get("params", {})
                if not isinstance(request_id, int) or not isinstance(method, str) or not isinstance(params, dict):
                    raise ValueError("invalid language-server request")
                if read_only and method not in self.READ_ONLY_LSP_REQUEST_METHODS:
                    await self._send_lsp_message(
                        websocket, send_lock,
                        {"type": "response", "requestId": request_id,
                         "error": {"message": "TermDeck is running in read-only mode"}})
                    continue
                try:
                    result = await connection.request(method, params)
                    response = {"type": "response", "requestId": request_id, "result": result}
                except LanguageServerRequestError as request_error:
                    response = {"type": "response", "requestId": request_id, "error": request_error.error}
                except LanguageServerProtocolError as protocol_error:
                    response = {"type": "response", "requestId": request_id, "error": {"message": str(protocol_error)}}
                await self._send_lsp_message(websocket, send_lock, response)
        except LanguageServerUnavailableError as unavailable_error:
            unavailable_status: dict[str, object] = {"type": "status", "available": False,
                                                     "error": str(unavailable_error),
                                                     "disabled": not self.language_servers.enabled()}
            if self.language_servers.enabled():
                installation_status = self.language_servers.installation_status(language, root)
                if installation_status is not None:
                    unavailable_status.update(installation_status)
            await self._send_lsp_message(websocket, send_lock, unavailable_status)
        except WebSocketDisconnect:
            return
        except (ValueError, TypeError, json.JSONDecodeError, FileNotFoundError, PermissionError, OSError,
                LanguageServerProtocolError) as lsp_error:
            try:
                await self._send_lsp_message(websocket, send_lock, {"type": "status", "available": False,
                                                                    "error": str(lsp_error)})
            except (RuntimeError, WebSocketDisconnect):
                pass
        finally:
            if event_pump is not None:
                event_pump.cancel()
                try:
                    await event_pump
                except (asyncio.CancelledError, RuntimeError, WebSocketDisconnect):
                    pass
            if connection is not None and events is not None:
                connection.unsubscribe(events)
            if connection is not None and uri:
                await self.language_servers.close_document(connection, uri)

    @staticmethod
    async def _send_lsp_message(websocket: WebSocket, send_lock: asyncio.Lock, message: dict[str, object]) -> None:
        async with send_lock:
            await websocket.send_text(json.dumps(message))

    @classmethod
    async def _pump_lsp_events(cls, websocket: WebSocket, send_lock: asyncio.Lock,
                               events: asyncio.Queue[dict[str, object]]) -> None:
        while True:
            await cls._send_lsp_message(websocket, send_lock, await events.get())

    async def _ws_status(self, websocket: WebSocket) -> None:
        await websocket.accept()
        queue = self.manager.attach_status_client()
        try:
            # The version with the instance, so a page can tell a server that restarted from one that
            # was upgraded underneath it: after an upgrade the page itself is the old server's, and
            # only loading it again brings the new one's.
            from termdeck import __version__
            await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.SERVER_INSTANCE,
                                                  WsMessageFields.INSTANCE_ID: self.server_instance_id,
                                                  WsMessageFields.VERSION: __version__}))
            for status in self.manager.status_snapshot():
                await websocket.send_text(json.dumps(status))
            while True:
                try:
                    status = await asyncio.wait_for(queue.get(), timeout=TermdeckConfig.STATUS_WS_HEARTBEAT_SECONDS)
                except TimeoutError:
                    await websocket.send_text(json.dumps({WsMessageFields.TYPE: "status_heartbeat"}))
                else:
                    await websocket.send_text(json.dumps(status))
        except WebSocketDisconnect:
            return
        finally:
            self.manager.detach_status_client(queue)

    async def _ws_file_tree(self, websocket: WebSocket) -> None:
        root = websocket.query_params.get("root", "")
        try:
            canonical_root, queue = self.files.subscribe_file_tree(root, asyncio.get_running_loop())
        except (ValueError, FileNotFoundError, NotADirectoryError, PermissionError) as tree_error:
            await websocket.close(code=1008, reason=str(tree_error))
            return
        await websocket.accept()
        try:
            while True:
                try:
                    message = await asyncio.wait_for(queue.get(), timeout=TermdeckConfig.FILE_TREE_WS_HEARTBEAT_SECONDS)
                except TimeoutError:
                    message = {WsMessageFields.TYPE: WsMessageFields.FILE_TREE_PING}
                await websocket.send_text(json.dumps(message))
        except WebSocketDisconnect:
            return
        finally:
            self.files.unsubscribe_file_tree(canonical_root, queue)

    async def _ws_transcript(self, websocket: WebSocket, session_id: str) -> None:
        if not self.manager.has_session(session_id):
            await websocket.close(code=TermdeckConfig.WS_CODE_UNKNOWN_SESSION)
            return
        await websocket.accept()
        try:
            request = json.loads(await websocket.receive_text())
            since_revision = int(request.get(WsMessageFields.REVISION, 0))
            latest_first = request.get("latest_first") is True
            initial_limit = max(20, min(TranscriptService.HISTORY_PAGE_TURNS,
                                        int(request.get("initial_limit", TranscriptService.HISTORY_PAGE_TURNS))))
        except (WebSocketDisconnect, ValueError, TypeError, json.JSONDecodeError):
            return
        agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
        path, turns, revision, queue = self.transcripts.subscribe(agent_kind, cwd, agent_session_id)
        try:
            if since_revision <= 0:
                page = await asyncio.to_thread(self.transcripts.history_page, agent_kind, cwd, agent_session_id,
                                               None, initial_limit)
                await self._send_transcript_snapshot(websocket, session_id, revision, page["turns"],
                                                      before=page.get("before"), has_more=bool(page.get("has_more")),
                                                      latest_first=latest_first)
                if path is not None:
                    revision = await asyncio.to_thread(self.transcripts.prime_subscription, agent_kind, path)
                    await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.TRANSCRIPT_READY,
                                                           WsMessageFields.SESSION_ID: session_id,
                                                           WsMessageFields.REVISION: revision}))
            else:
                if path is not None:
                    revision = await asyncio.to_thread(self.transcripts.prime_subscription, agent_kind, path)
                updates = self.transcripts.updates_since(path, since_revision)
                if since_revision == revision:
                    await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.TRANSCRIPT_READY,
                                                           WsMessageFields.SESSION_ID: session_id,
                                                           WsMessageFields.REVISION: revision}))
                elif updates is not None:
                    for update in updates:
                        message = dict(update)
                        message[WsMessageFields.SESSION_ID] = session_id
                        await websocket.send_text(json.dumps(message))
                else:
                    page = await asyncio.to_thread(self.transcripts.history_page, agent_kind, cwd, agent_session_id,
                                                   None, initial_limit)
                    await self._send_transcript_snapshot(websocket, session_id, revision, page["turns"],
                                                          before=page.get("before"), has_more=bool(page.get("has_more")),
                                                          latest_first=latest_first)
            heartbeat_due = time.monotonic() + TermdeckConfig.TRANSCRIPT_WS_HEARTBEAT_SECONDS
            while True:
                try:
                    update = await asyncio.wait_for(queue.get(), timeout=TermdeckConfig.TRANSCRIPT_WS_SOURCE_CHECK_SECONDS)
                except TimeoutError:
                    # Subscribed to one file, a transcript went quiet for good once its session moved on
                    # to another: nothing said after that appeared, and every prompt stayed unconfirmed.
                    agent_kind, cwd, agent_session_id = self.manager.session_history_source(session_id)
                    moved_to = await asyncio.to_thread(self.transcripts.source_path, agent_kind, cwd, agent_session_id)
                    if moved_to != path:
                        self.transcripts.unsubscribe(path, queue)
                        path, _, revision, queue = self.transcripts.subscribe(agent_kind, cwd, agent_session_id)
                        page = await asyncio.to_thread(self.transcripts.history_page, agent_kind, cwd,
                                                       agent_session_id, None, initial_limit)
                        if path is not None:
                            revision = await asyncio.to_thread(self.transcripts.prime_subscription, agent_kind, path)
                        await self._send_transcript_snapshot(websocket, session_id, revision, page["turns"],
                                                              before=page.get("before"),
                                                              has_more=bool(page.get("has_more")),
                                                              latest_first=latest_first)
                    elif time.monotonic() >= heartbeat_due:
                        heartbeat_due = time.monotonic() + TermdeckConfig.TRANSCRIPT_WS_HEARTBEAT_SECONDS
                        await websocket.send_text(json.dumps({WsMessageFields.TYPE: "transcript_heartbeat",
                                                               WsMessageFields.SESSION_ID: session_id}))
                else:
                    update[WsMessageFields.SESSION_ID] = session_id
                    await websocket.send_text(json.dumps(update))
        except WebSocketDisconnect:
            return
        finally:
            self.transcripts.unsubscribe(path, queue)

    async def _send_transcript_snapshot(self, websocket: WebSocket, session_id: str,
                                        revision: int, turns: list[dict[str, object]],
                                        before: int | None = None, has_more: bool = False,
                                        latest_first: bool = False) -> None:
        """Send large transcript snapshots in browser-friendly frames.

        Long Codex sessions contain many collapsed tool/result blocks. Sending
        all of them as one JSON WebSocket message can exceed the browser's
        frame limit and leaves Markdown stuck on its previous partial render.
        Keep each frame comfortably below 1 MB; the client reassembles the
        ordered chunks before applying the authoritative snapshot.
        """
        chunk_limit = 64_000
        chunk_turn_limit = 12
        reverse_chunks: list[list[dict[str, object]]] = []
        current: list[dict[str, object]] = []
        current_size = 2
        for turn in reversed(turns):
            turn_size = len(json.dumps(turn, ensure_ascii=False, separators=(",", ":"))) + 1
            if current and (current_size + turn_size > chunk_limit or len(current) >= chunk_turn_limit):
                reverse_chunks.append(list(reversed(current)))
                current = []
                current_size = 2
            current.append(turn)
            current_size += turn_size
        if current or not reverse_chunks:
            reverse_chunks.append(list(reversed(current)))
        chunks = list(reversed(reverse_chunks))
        await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.TRANSCRIPT_SNAPSHOT_START,
                                               WsMessageFields.SESSION_ID: session_id,
                                               WsMessageFields.REVISION: revision,
                                               "before": before,
                                               "has_more": has_more,
                                               "latest_first": latest_first,
                                               "chunks": len(chunks)}))
        chunk_indexes = range(len(chunks) - 1, -1, -1) if latest_first else range(len(chunks))
        for index in chunk_indexes:
            chunk = chunks[index]
            await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.TRANSCRIPT_SNAPSHOT_CHUNK,
                                                   WsMessageFields.SESSION_ID: session_id,
                                                   "index": index,
                                                   WsMessageFields.TURNS: chunk},
                                                  ensure_ascii=False, separators=(",", ":")))
        await websocket.send_text(json.dumps({WsMessageFields.TYPE: WsMessageFields.TRANSCRIPT_SNAPSHOT_END,
                                               WsMessageFields.SESSION_ID: session_id,
                                               WsMessageFields.REVISION: revision,
                                               "before": before,
                                               "has_more": has_more,
                                               "chunks": len(chunks)}))

    async def _pump_client_to_pty(self, websocket: WebSocket, session_id: str, read_only: bool = False,
                                  typing_only: bool = False) -> None:
        while True:
            try:
                raw = await websocket.receive_text()
            except WebSocketDisconnect:
                return
            message = json.loads(raw)
            # The phone's debug preview types into the terminal but never resizes or repaints it.
            if typing_only and message.get(WsMessageFields.TYPE) == WsMessageFields.INPUT:
                self.manager.ensure_session_running(session_id)
                self.manager.write_user_input(session_id, message[WsMessageFields.DATA])
                continue
            if read_only or typing_only:
                if message.get(WsMessageFields.TYPE) == WsMessageFields.RESIZE:
                    summary = self.manager.session_summary_by_id(session_id)
                    await websocket.send_json({"type": "resize_rejected", "cols": summary[WsMessageFields.COLS],
                                               "rows": summary[WsMessageFields.ROWS]})
                continue
            message_type = message[WsMessageFields.TYPE]
            if message_type == WsMessageFields.INPUT:
                self.manager.write_user_input(session_id, message[WsMessageFields.DATA])
            elif message_type == WsMessageFields.RESIZE:
                applied, live_cols, live_rows = self.manager.resize(
                    session_id, int(message[WsMessageFields.COLS]), int(message[WsMessageFields.ROWS]),
                    force=bool(message.get("force", False)))
                if not applied:
                    # Another window owns this terminal's size. Tell this client what it actually is so it
                    # can render at the real width instead of its own, and offer to take it over.
                    await websocket.send_json({"type": "resize_rejected", "cols": live_cols, "rows": live_rows})
            elif message_type == WsMessageFields.REPAINT:
                self.manager.request_screen_repaint(session_id)
            elif message_type == WsMessageFields.DRAFT_SYNC:
                self.manager.set_draft(session_id, message.get(WsMessageFields.DRAFT, ""),
                                       message.get(WsMessageFields.BASE_REVISION))
            elif message_type == WsMessageFields.SUBMIT:
                # Delivered, not confirmed: this loop also reads the person's typing, which waiting out
                # the confirmation held back for as long as fifteen seconds. Like the HTTP prompt, it
                # always steers.
                await self.manager.deliver_prompt(
                    session_id, message.get(WsMessageFields.TEXT, ""), bool(message.get("bracketed", False)))
            elif message_type == WsMessageFields.QUEUE_EDIT:
                await self.manager.edit_queued_prompt(
                    session_id,
                    int(message.get(WsMessageFields.INDEX, -1)),
                    message.get(WsMessageFields.QUEUE, []),
                    message.get(WsMessageFields.TEXT, ""),
                    bool(message.get(WsMessageFields.REMOVE, False)),
                    bool(message.get("bracketed", False)),
                )

    async def _pump_queue_to_client(self, websocket: WebSocket, queue: asyncio.Queue) -> None:
        while True:
            item = await queue.get()
            if item is None:
                await websocket.close(code=1013, reason="Client output backlog exceeded; reconnect to resync")
                return
            try:
                if isinstance(item, bytes):
                    await asyncio.wait_for(websocket.send_bytes(item), TerminalClientQueue.SEND_TIMEOUT_SECONDS)
                else:
                    await asyncio.wait_for(websocket.send_text(json.dumps(item)), TerminalClientQueue.SEND_TIMEOUT_SECONDS)
            except TimeoutError:
                await websocket.close(code=1013, reason="Client output stalled; reconnect to resync")
                return

    def run(self) -> None:
        TermdeckConfig.DATA_DIR.mkdir(parents=True, exist_ok=True)
        uvicorn.run(self.build_app(), host=TermdeckConfig.HOST, port=TermdeckConfig.PORT,
                    log_level=TermdeckConfig.UVICORN_LOG_LEVEL, access_log=False,
                    timeout_graceful_shutdown=TermdeckConfig.UVICORN_GRACEFUL_SHUTDOWN_SECONDS)
