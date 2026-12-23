import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { SessionManager } from "./sessionManager";
import { reviewScopes, countAcceptedAcross, countRejectedAcross, pendingAcross } from "./reviewScopes";
import {
  FilteredTreeProvider,
  FileReviewItem,
  RecordReviewItem,
  FolderItem,
  WorktreeGroupItem,
  registerOpenDiff,
  closeDiffEditor,
  openFolderInNewWindow,
  samePath,
} from "./reviewPanel";
import { WorktreeSessionRegistry } from "./worktreeSessionRegistry";
import { HookInstaller } from "./hookInstaller";
import { SettingsTreeProvider, SettingsItem } from "./settingsPanel";
import { ClaudeGateContentProvider, SCHEME, openDiff, openReviewRecord, openHistoryRecord, originalUri, pendingCurrentUri, setPendingScopeProvider } from "./diffProvider";
import { HistoryTreeProvider, HistorySessionItem } from "./historyPanel";
import { formatBytes } from "./historyModel";
import { ClaudeGateDecorationProvider } from "./decorationProvider";
import { DocumentTracker } from "./documentTracker";
import { sessionFeedbackItems, buildFeedbackText } from "./reviewFeedback";
import { fileEntryFor } from "./reviewModel";
import { persistWorkspaceRoots } from "./workspaceRoots";
import { isInWorkspace, isExcluded, isProtected, setExcludeMatcher, setProtectedMatcher } from "./workspaceScope";
import { ExcludeMatcher, DEFAULT_EXCLUDES } from "./excludeMatcher";
import { activeGlobs, persistExcludes } from "./excludeSync";
import { saveDirtyPending } from "./saveEdits";
import { orderedPendingAcross } from "./pendingPaths";
import { failSoftLog } from "./safeLog";
import { createThrottle, createCoalescer } from "./scheduling";

// Minimum gap between window-focus sweeps. Focus fires on every alt-tab back
// into the window, and the sweep behind it (worktree rescan + reconcile of every
// attached session + hook health check) is real filesystem work. Sub-interval
// focus events are dropped entirely.
const FOCUS_SWEEP_MIN_INTERVAL_MS = 15_000;
// The same sweep, but paced for the Pending panel becoming visible rather than
// for alt-tab. Opening the panel is a deliberate act and far rarer than focus,
// so this can be short; it only has to stop a burst if a layout change toggles
// visibility repeatedly.
const PANEL_RECONCILE_MIN_INTERVAL_MS = 2_000;

// How long the badge/context/multi-diff fan-out waits before running once. Same
// burst problem as the tree panels: persist() fires a session change and the
// fs.watch reload fires a second one. This side is costlier than a repaint —
// pendingReviewPaths() reads every pending file off disk to test it for a real
// change — so it is worth collapsing.
const SESSION_FANOUT_COALESCE_MS = 60;
// How long a reveal-initiated tree selection stays recognisable as ours. Only a
// backstop: the matching selection event normally clears the mark the moment it
// arrives. Generous, because the event round-trips through the renderer.
const REVEAL_GUARD_MS = 2000;
import { stepPending, resolveCurrent } from "./reviewNav";
import { gcOrphanedSessions, gcStaleTempFiles } from "./sessionGc";
import { filterLabel, matchesFilter } from "./panelFilter";
import { extensionGlob, folderGlob, describeGlob } from "./excludeSuggest";
import { globToRegExp } from "./excludeMatcher";


function getActivePendingFilePath(managerFor: (p?: string) => SessionManager): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return undefined;
  const uri = editor.document.uri;
  const filePath =
    uri.scheme === "file"       ? uri.fsPath :
    uri.scheme === "claudegate" ? uri.path   :
    undefined;
  if (!filePath) return undefined;
  if (!isInWorkspace(filePath) || isExcluded(filePath)) return undefined;
  // Resolve the owning session (primary or the worktree the file belongs to).
  // Case-tolerant lookup: the editor URI's drive-letter case can differ from
  // the hook-stored session key on Windows (fileEntryFor handles it).
  const mgr = managerFor(filePath);
  const session = mgr.getSession();
  const entry = session ? fileEntryFor(session.files, filePath) : undefined;
  return entry?.reviewStatus === "pending" && mgr.hasRealPendingChange(filePath)
    ? filePath
    : undefined;
}

// Replaces the old yes/no reject confirm with an optional reason capture: the
// input box IS the confirmation (submit = reject, Esc = cancel). Empty reason
// is allowed. The reason feeds the "Feedback to AI" log via ReviewRecord.reason.
// ("Reject" = discard Claude's change and restore the original; distinct from the
// Accepted panel's "Revert to Pending", which un-accepts a kept file.)
async function promptRejectReason(basename: string): Promise<{ ok: boolean; reason?: string }> {
  const input = await vscode.window.showInputBox({
    title: `Reject "${basename}" — restore its original content`,
    prompt: "Reason to feed back to AI (optional) — leave blank to just reject. Press Esc to cancel.",
    placeHolder: "e.g. don't drop legacyDropoff — still called by the batch job",
  });
  if (input === undefined) return { ok: false };          // Esc / dismissed → cancel
  return { ok: true, reason: input.trim() || undefined }; // submitted (empty allowed) → reject
}

// Modal confirmation for a bulk action that clears history or rewrites many files
// on disk. Returns true only if the user picked the confirming action.
async function confirmBulk(message: string, action: string): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(message, { modal: true }, action);
  return answer === action;
}

// Is the focused tab one of our own diffs? Inside a ClaudeGate diff the ACTIVE
// editor is the right-hand (real, scheme "file") side, so activeFileIsPending is
// true there too — without this the "View Diff" title button would render in the
// diff it would only reopen. Accept/Reject still belong there, so only the new
// button is gated on it.
function activeTabIsClaudeGateDiff(): boolean {
  const input = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input;
  return (
    input instanceof vscode.TabInputTextDiff &&
    input.original.scheme === SCHEME
  );
}

function refreshActiveFilePendingContext(managerFor: (p?: string) => SessionManager): void {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const scheme = editor.document.uri.scheme;
    if (scheme !== "file" && scheme !== "claudegate") return;
  }
  const pending = getActivePendingFilePath(managerFor);
  vscode.commands.executeCommand("setContext", "claudegate.activeFileIsPending", pending !== undefined);
  vscode.commands.executeCommand("setContext", "claudegate.activeIsClaudeGateDiff", activeTabIsClaudeGateDiff());
}


export function activate(context: vscode.ExtensionContext): void {
  try {
    const channel = vscode.window.createOutputChannel("Claude Gate");
    context.subscriptions.push(channel);
    // Everything downstream logs through the fail-soft wrapper: the raw channel
    // throws "Channel has been closed" once the host starts tearing down, and a
    // log line must never be able to abort a dispose path (see safeLog.ts).
    const log = failSoftLog(channel);
    log.appendLine("[INFO] Claude Gate activating…");

    vscode.commands.executeCommand(
      "setContext",
      "claudegate.claudeContextAvailable",
      !!vscode.extensions.getExtension("lntvan166.claude-context")
    );

    const updateClaudegateConfig = async (key: string, value: unknown): Promise<void> => {
      const target =
        (vscode.workspace.workspaceFolders?.length ?? 0) > 0
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      try {
        await vscode.workspace.getConfiguration("claudegate").update(key, value, target);
      } catch (err) {
        log.appendLine(`[ERROR] Failed to update claudegate.${key}: ${(err as Error).message}`);
        vscode.window.showErrorMessage(
          `Claude Gate: could not update ${key} — ${(err as Error).message}`
        );
      }
    };

    const userExcludeMap = (): Record<string, boolean> => {
      const info = vscode.workspace.getConfiguration("claudegate").inspect<Record<string, boolean>>("exclude");
      const hasFolder = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
      const own = hasFolder ? info?.workspaceValue : info?.globalValue;
      return { ...(own ?? {}) };
    };

    vscode.commands.executeCommand("setContext", "claudegate.viewMode", "tree");

    persistWorkspaceRoots();
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => persistWorkspaceRoots())
    );

    // One-time sweep: drop session files whose workspace tree is gone from disk
    // (deleted projects, stray test fixtures). Fail-soft and never touches a
    // live workspace's session — see sessionGc.isOrphanedSession.
    //
    // Deferred off the first tick. VS Code counts everything activate() does
    // before it returns as the extension's activation time, and this reads and
    // parses EVERY session file in the directory — measured at 5-16 ms over 42
    // files / 2.45 MB. Nobody is waiting on the result: it deletes files for
    // workspaces that no longer exist. A setTimeout(0) takes it off the number
    // the user sees in Show Running Extensions without changing what it does.
    const gcTimer = setTimeout(() => {
      try {
        const removed = gcOrphanedSessions(
          path.join(os.homedir(), ".claudegate", "sessions"),
          { log: (m) => log.appendLine(m) }
        );
        if (removed.length > 0) {
          log.appendLine(`[INFO] GC removed ${removed.length} orphaned session file(s).`);
        }
        gcStaleTempFiles(path.join(os.homedir(), ".claudegate", "sessions"), {
          log: (m) => log.appendLine(m),
        });
      } catch (err) {
        log.appendLine(`[WARN] session GC failed: ${(err as Error).message}`);
      }
    }, 0);
    context.subscriptions.push({ dispose: () => clearTimeout(gcTimer) });

    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const excludeMatcher = new ExcludeMatcher();
    const loadExclude = () => {
      const excludeMap = vscode.workspace.getConfiguration("claudegate").get<Record<string, boolean>>("exclude");
      excludeMatcher.reload(excludeMap, workspacePath);
      // Hand the same set to hook.py so an excluded file is never captured, not
      // merely hidden (src/excludeSync.ts). Keyed by the root the matcher uses.
      if (workspacePath) {
        persistExcludes(path.join(os.homedir(), ".claudegate"), workspacePath, activeGlobs(excludeMap));
      }
    };
    loadExclude();
    setExcludeMatcher(excludeMatcher);
    const protectedMatcher = new ExcludeMatcher();
    const loadProtected = () =>
      protectedMatcher.reload(
        vscode.workspace.getConfiguration("claudegate").get<Record<string, boolean>>("protected"),
        workspacePath
      );
    loadProtected();
    setProtectedMatcher(protectedMatcher);
    const sessionManager = new SessionManager(log, workspacePath);
    const worktreeRegistry = new WorktreeSessionRegistry(log, workspacePath);
    // Route a file/folder path to its owning session: the worktree it falls under,
    // else the primary window session.
    const managerFor = (p?: string): SessionManager =>
      (p ? worktreeRegistry.managerFor(p) : null) ?? sessionManager;

    // ── "Review All Pending" — native multi-file diff editor ────────────────
    // Opens every pending change in VS Code's built-in multi-diff editor for a
    // one-pass review. Worktree-aware: aggregates pending files across the
    // primary session AND every attached nested worktree. Each resource is the
    // triple [file, original(read-only claudegate: doc), file] — the left side
    // resolves through managerFor(), so a worktree file shows ITS own baseline.
    const allManagers = (): SessionManager[] =>
      [sessionManager, ...worktreeRegistry.getManagers().values()];
    const pendingReviewPaths = (): string[] => {
      const paths: string[] = [];
      for (const mgr of allManagers()) {
        const s = mgr.getSession();
        if (!s) continue;
        for (const [fp, e] of Object.entries(s.files)) {
          if (e.reviewStatus === "pending" && isInWorkspace(fp) && !isExcluded(fp) && mgr.hasRealPendingChange(fp)) {
            paths.push(fp);
          }
        }
      }
      // Protected files first, then alphabetical — a stable, predictable order.
      return paths.sort((a, b) => (Number(isProtected(b)) - Number(isProtected(a))) || a.localeCompare(b));
    };
    const isPendingMultiDiffOpen = (): boolean =>
      vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label.startsWith("Claude Gate: Pending")));
    const closePendingMultiDiff = async (): Promise<void> => {
      const stale = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .filter((tab) => tab.label.startsWith("Claude Gate: Pending"));
      if (stale.length > 0) await vscode.window.tabGroups.close(stale);
    };
    const openPendingMultiDiff = async (paths: string[]): Promise<void> => {
      // A file deleted since capture gets the empty `deleted` side, not a
      // `file:` URI that no longer exists.
      const resourceList = paths.map((fp) => {
        const original = managerFor(fp).getSession()?.files[fp]?.originalContent ?? null;
        return [vscode.Uri.file(fp), originalUri(fp), pendingCurrentUri(fp, original)];
      });
      try {
        // No count in the title: VS Code appends its own "(N files)" to a
        // multi-diff label, so including one produced "Pending (11) (11 files)".
        await vscode.commands.executeCommand("vscode.changes", "Claude Gate: Pending", resourceList);
      } catch (err) {
        log.appendLine(`[WARN] reviewAllPending: vscode.changes failed: ${(err as Error).message}`);
        vscode.window.showWarningMessage(
          "Claude Gate: the multi-file diff view isn't available in this VS Code version."
        );
      }
    };

    const hookInstaller  = new HookInstaller(context, log);
    void hookInstaller
      .syncHookIfNeeded()
      .then(() => {
        // Before the repair: it may pick another interpreter to register.
        hookInstaller.checkPython();
        // Repair an EXISTING registration whose matcher or wrapper path has gone
        // stale (a widened tool list — Bash writes — reaches installed users only
        // this way; no user action would ever suggest re-running Setup Hook for
        // it). Bounded to one attempt per activation, and a no-op when settings
        // carry no claudegate entry at all — a first-time install stays the
        // explicit Setup Hook action, left to the warning below.
        // Silent by design: current Claude Code re-reads hook config on change,
        // so there is nothing for the user to do and nothing to restart.
        if (hookInstaller.syncSettingsIfNeeded()) {
          log.appendLine("[INFO] Repaired the claudegate hook registration in ~/.claude/settings.json.");
          hookInstaller.refreshHealth();
        }
        hookInstaller.warnIfHookNotRegisteredInSettings();
      })
      // Same unguarded-throw paths as the focus re-sync below. syncSettingsIfNeeded()
      // handles its own I/O errors, but a rejection from anything in this chain
      // must not take down activation or surface as an unhandled rejection.
      .catch((err) => log.appendLine(`[WARN] Hook sync failed: ${(err as Error).message}`));
    // Health signal: note if the hooks block of settings.json changes out from
    // under a running session (current Claude Code re-reads it; older versions
    // needed a session restart).
    context.subscriptions.push(hookInstaller.watchSettingsForTrustInvalidation());
    const documentTracker = new DocumentTracker(sessionManager, workspacePath, log);

    // Keep the hook.py sentinel file in sync with the hookLog.enabled setting
    // (the hook only checks a file on disk, not VS Code config, on each fire).
    const syncHookLogSentinel = () =>
      hookInstaller.setHookLogEnabled(
        vscode.workspace.getConfiguration("claudegate").get<boolean>("hookLog.enabled", false)
      );
    syncHookLogSentinel();
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("claudegate.hookLog.enabled")) syncHookLogSentinel();
        // The provider caches this for a second to avoid a config read per row on
        // a large backlog, so a settings change needs an explicit repaint to show.
        if (e.affectsConfiguration("claudegate.pendingAge.minDays")) pendingProvider.refresh();
      })
    );

    const badgeBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    badgeBar.text    = "$(shield) 0";
    badgeBar.tooltip = "Claude Gate: 0 pending file(s) — click to open review panel";
    badgeBar.command = "claudegate.pendingPanel.focus";
    badgeBar.show();
    context.subscriptions.push(badgeBar);

    // Hook-health status chip: hidden when healthy, surfaces a warning with a
    // one-click fix (Setup Hook / Verify Setup) when the hook needs attention.
    const hookHealthBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    context.subscriptions.push(hookHealthBar);
    const HEALTH_TEXT: Record<string, string> = {
      "not-installed": "hook not installed",
      "not-registered": "hook not registered",
      "no-python": "Python 3 not found, changes are not captured",
      "stale": "hook update available",
      "trust-invalidated": "hook config changed",
    };
    const renderHookHealth = (health: string) => {
      if (health === "ok") { hookHealthBar.hide(); return; }
      hookHealthBar.text = `$(warning) Claude Gate`;
      hookHealthBar.tooltip = `Claude Gate: ${HEALTH_TEXT[health] ?? health} — click for details`;
      hookHealthBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      hookHealthBar.command = health === "not-installed" || health === "not-registered"
        ? "claudegate.setupHook" : "claudegate.verifyHook";
      hookHealthBar.show();
    };
    context.subscriptions.push(hookInstaller.onHealthChange(renderHookHealth));
    renderHookHealth(hookInstaller.getHealth());

    // All three get the registry: a worktree holds its own pending files AND its
    // own accepted/rejected records, so every panel needs it to surface them.
    // Omitting it on the record panels made them render empty for a worktree
    // decision — the view appeared (its count includes worktrees) with nothing in it.
    const pendingProvider  = new FilteredTreeProvider(sessionManager, "pending",  "tree", worktreeRegistry);
    const acceptedProvider = new FilteredTreeProvider(sessionManager, "accepted", "tree", worktreeRegistry);
    const rejectedProvider = new FilteredTreeProvider(sessionManager, "rejected", "tree", worktreeRegistry);
    // Each holds a coalescing timer; without this a reload leaves three pending
    // timers pointing at a disposed emitter.
    context.subscriptions.push(pendingProvider, acceptedProvider, rejectedProvider);

    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        SCHEME,
        new ClaudeGateContentProvider(sessionManager, managerFor)
      )
    );

    const decorationProvider = new ClaudeGateDecorationProvider(sessionManager, worktreeRegistry);
    context.subscriptions.push(
      vscode.window.registerFileDecorationProvider(decorationProvider),
      // The registration disposable only UNREGISTERS the provider; it does not
      // dispose the instance. The provider now holds a coalescing timer, so
      // without this it survives a window reload — the same leak shape that once
      // left an fs.watch and a reconcile timer behind per worktree.
      decorationProvider
    );
    // ── Three sidebar panels ───────────────────────────────────────────────
    const pendingView = vscode.window.createTreeView("claudegate.pendingPanel", {
      treeDataProvider: pendingProvider,
      showCollapseAll:  true,
    });
    // Open the diff when a pending file row is selected. This deliberately does
    // NOT go through a TreeItem.command: dispatching a command via the tree's own
    // click path fails intermittently with "Actual command not found, wanted to
    // execute claudegate.openDiff/<handle>" when the clicked node is stale mid-
    // refresh — e.g. right after accepting another file (microsoft/vscode#173233).
    // The selection event hands us the live element, so we call openDiff directly
    // with the row's own (possibly worktree) SessionManager — no fragile dispatch.
    //
    // A selection this window MADE (by revealing the active editor's row, below)
    // must not be mistaken for a click: it would pop a diff open every time the
    // user merely switched to a pending file's tab. `revealingPath` marks that
    // window. It is cleared by the matching event rather than by a timer, because
    // reveal() crosses the ext-host/renderer boundary and the selection can arrive
    // after reveal()'s promise has already resolved; the timeout is only a
    // backstop for a reveal whose event never comes.
    let revealingPath: string | null = null;
    let revealGuardTimer: ReturnType<typeof setTimeout> | undefined;
    const markRevealing = (filePath: string): void => {
      revealingPath = filePath;
      clearTimeout(revealGuardTimer);
      revealGuardTimer = setTimeout(() => { revealingPath = null; }, REVEAL_GUARD_MS);
    };

    context.subscriptions.push(
      { dispose: () => clearTimeout(revealGuardTimer) },
      pendingView.onDidChangeSelection((e) => {
        const item = e.selection[0];
        if (item instanceof FileReviewItem) {
          if (revealingPath && samePath(item.filePath, revealingPath)) {
            revealingPath = null;   // our own reveal, not a click — consume it
            return;
          }
          void openDiff(item.filePath, item.sessionManager);
        }
      })
    );
    // Keeps the Pending view's description in step with the filter and with the
    // pending set, which moves under it as files are accepted.
    const refreshPendingFilterUi = (): void => {
      const filter = pendingProvider.getFilter();
      pendingView.description = filterLabel(
        filter,
        pendingProvider.shownPendingInScope(),
        pendingProvider.totalPendingInScope()
      );
      void vscode.commands.executeCommand("setContext", "claudegate.hasPendingFilter", filter !== null);
      // Accept/Reject-matching only make sense while the filter is actually
      // narrowing something. When everything matches they would be a confusing
      // duplicate of Accept All / Reject All, so the buttons stay hidden.
      void vscode.commands.executeCommand(
        "setContext",
        "claudegate.filterNarrows",
        filter !== null &&
          pendingProvider.shownPendingInScope() < pendingProvider.totalPendingInScope()
      );
    };

    // ── Keep the Pending panel in step with the editor ─────────────────────
    //
    // Open a pending file in a normal editor (or step into its diff) and the
    // matching row is selected, with its parent folders expanded.
    //
    // `select: true` is what makes the row visibly the current one. An earlier
    // version used { select: false, focus: false } to break the reveal → selection
    // → openDiff → active-editor-change → reveal cycle structurally; that does
    // work, but it also draws NOTHING — reveal with both flags off only scrolls,
    // so a row already on screen got no indication at all and the feature looked
    // dead. The cycle is broken by `revealingPath` instead (see above).
    //
    // `focus: true` moves the tree's FOCUS element, which is distinct from its
    // selection. A row shows its inline Accept/Reject actions when it is focused
    // OR selected, so revealing with focus:false left the previously clicked row
    // focused and every revealed row merely selected — two rows wearing ✓/✗ at
    // once, the buttons apparently stuck on a file the user had moved off.
    //
    // Measured in a real host before adopting it: focus:true sets the row focus
    // WITHOUT taking keyboard focus from the editor — activeTextEditor is
    // unchanged across the reveal. (The opposite was assumed when this was first
    // written, which is why it shipped as focus:false.)
    // Reveal always scrolls: "reveal" IS "scroll into view" in the TreeView API,
    // and there is no option to set the selection without it. So following the
    // active file and never moving the panel are mutually exclusive, and which
    // one you want is a preference rather than a bug — hence the setting. Off,
    // the panel only ever moves when you move it; the explicit
    // claudegate.revealActiveFile command still works on demand.
    const autoRevealEnabled = (): boolean =>
      vscode.workspace.getConfiguration("claudegate").get<boolean>("autoRevealPending", true);

    // Counts actual reveal() calls. Read through the test seam to prove the
    // no-op reveal after a click is skipped — the thing that moved the scroll.
    let revealCount = 0;

    /** Already the selected row? Then there is nothing to reveal, and revealing
     *  anyway is what made the panel nudge itself after every click.
     *
     *  reveal() re-scrolls even an element that is already on screen, so clicking
     *  a row — which selects it, opens the diff, changes the active editor and
     *  brings us straight back here — moved the view a little each time. The
     *  Explorer does not do this because it never re-reveals a row you just
     *  clicked. Skipping the no-op reveal matches that, and leaves the scroll
     *  position alone in exactly the case where the user is driving. */
    const alreadySelected = (filePath: string): boolean =>
      pendingView.selection.some(
        (i) => i instanceof FileReviewItem && samePath(i.filePath, filePath)
      );

    const revealActiveFile = (opts: { force?: boolean } = {}): void => {
      if (!pendingView.visible) return;
      const filePath = getActivePendingFilePath(managerFor);
      if (!filePath) return;
      let chain = pendingProvider.chainTo(filePath);
      if (chain.length === 0 && pendingProvider.getFilter() !== null) {
        // Navigating to a pending file the filter hides is a deliberate act; the
        // filter set earlier is stale. Silently failing to reveal would look
        // broken, so clear it and show them where they are.
        pendingProvider.setFilter(null);
        refreshPendingFilterUi();
        chain = pendingProvider.chainTo(filePath);
      }
      const leaf = chain[chain.length - 1];
      if (!leaf) return;
      // Checked HERE, not earlier: pendingView.selection can still name a row the
      // filter has since hidden, and testing it up front short-circuited the
      // filter-clearing branch above — the filter then never cleared. Only once
      // the row is known to exist does "already selected" mean there is nothing
      // to scroll to.
      //
      // `force` is for the explicit command: if the user asks to be shown the
      // active file, scrolling to it is the whole point even when it is selected.
      if (!opts.force && alreadySelected(filePath)) return;
      markRevealing(filePath);
      revealCount++;
      void Promise.resolve(
        pendingView.reveal(leaf, { select: true, focus: true, expand: true })
      ).then(undefined, (err) => {
        revealingPath = null;
        log.appendLine(`[DEBUG] reveal skipped for ${filePath}: ${(err as Error).message}`);
      });
    };

    const revealActivePending = createCoalescer(SESSION_FANOUT_COALESCE_MS, () => {
      if (!autoRevealEnabled()) return;
      revealActiveFile();
    });
    // ── Integration-test seam ──────────────────────────────────────────────
    //
    // Registered ONLY when CLAUDEGATE_ITEST is set, which `runTests.ts` passes
    // through extensionTestsEnv and a real install never has. It exists because
    // the reveal behaviour is genuinely unobservable from outside: a TreeView's
    // selection is readable only by whoever holds the TreeView, and setContext is
    // write-only. Everything else the suite checks (diff tabs, file contents,
    // session JSON) goes through the public API instead — see
    // src/integration/README-less note in CLAUDE.md. Keep this surface minimal
    // and READ-ONLY; a test that needs to mutate should drive a real command.
    if (process.env.CLAUDEGATE_ITEST) {
      context.subscriptions.push(
        vscode.commands.registerCommand("claudegate._test.revealState", () => ({
          visible: pendingView.visible,
          selection: pendingView.selection.map((i) =>
            i instanceof FileReviewItem ? i.filePath : String(i.label)
          ),
        })),
        vscode.commands.registerCommand("claudegate._test.chainTo", (filePath: string) =>
          pendingProvider.chainTo(filePath).map((i) => String(i.label))
        ),
        vscode.commands.registerCommand("claudegate._test.scopes", () => {
          const scopes = reviewScopes(sessionManager, worktreeRegistry);
          return {
            count: scopes.length,
            pending: pendingAcross(scopes).map((p) => p.filePath),
            accepted: countAcceptedAcross(scopes),
            rejected: countRejectedAcross(scopes),
          };
        }),
        vscode.commands.registerCommand("claudegate._test.ownerIsPrimary", (p: string) =>
          managerFor(p) === sessionManager
        ),
        vscode.commands.registerCommand("claudegate._test.revealCount", () => revealCount),
        vscode.commands.registerCommand("claudegate._test.filterState", () => ({
          filter: pendingProvider.getFilter(),
          shown: pendingProvider.shownPendingInScope(),
          total: pendingProvider.totalPendingInScope(),
          description: pendingView.description ?? null,
        })),
        // Decorations are not readable through the public API, so the seam asks
        // the provider directly — the same instance the Explorer is using.
        vscode.commands.registerCommand("claudegate._test.decorationFor", (p: string) => {
          const d = decorationProvider.provideFileDecoration(vscode.Uri.file(p));
          return d ? { badge: d.badge, color: (d.color as { id?: string })?.id ?? null } : null;
        }),
        vscode.commands.registerCommand("claudegate._test.setFilter", (f: string | null) => {
          pendingProvider.setFilter(f);
          refreshPendingFilterUi();
        })
      );
      log.appendLine("[WARN] CLAUDEGATE_ITEST set — test-only commands registered.");
    }

    // A file put back to its baseline — git checkout, git stash, an editor undo —
    // leaves a settled no-op row behind. The panel deliberately does not disk-gate
    // rows (the hook records an entry BEFORE the write lands, so a live-disk gate
    // would hide a real edit and never re-show it), and no session-file write
    // happened, so nothing schedules the grace reconcile. Until now the only
    // trigger left was window focus, throttled to 15s — so reverting a file
    // without leaving the window left a row that did nothing until you alt-tabbed
    // away and back. Clicking it reported "no changes to review … removed from
    // Pending", which is the self-heal working but only once you had already been
    // misled into clicking.
    //
    // Opening the panel is exactly when such a row would be noticed, so reconcile
    // then as well. Bounded work: it reads each pending file once, measured at a
    // few milliseconds for a couple of hundred entries.
    const allowPanelReconcile = createThrottle(PANEL_RECONCILE_MIN_INTERVAL_MS);
    const reconcileVisible = (): void => {
      if (!allowPanelReconcile()) return;
      sessionManager.reconcileNow();
      worktreeRegistry.reconcileAll();
    };

    context.subscriptions.push(
      revealActivePending,
      vscode.window.onDidChangeActiveTextEditor(() => revealActivePending.schedule()),
      // Opening the panel later should snap to whatever file is already focused,
      // rather than waiting for the next tab switch.
      pendingView.onDidChangeVisibility((e) => {
        if (!e.visible) return;
        reconcileVisible();
        revealActivePending.schedule();
      }),
      // An undo or a revert-on-save inside the editor is the other way a row
      // goes stale without any session write. Cheap to check: only files we are
      // actually tracking trigger a pass.
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== "file") return;
        if (!managerFor(doc.uri.fsPath).getSession()?.files[doc.uri.fsPath]) return;
        reconcileVisible();
      })
    );

    const acceptedView = vscode.window.createTreeView("claudegate.acceptedPanel", {
      treeDataProvider: acceptedProvider,
      showCollapseAll:  true,
    });
    const rejectedView = vscode.window.createTreeView("claudegate.rejectedPanel", {
      treeDataProvider: rejectedProvider,
      showCollapseAll:  true,
    });
    context.subscriptions.push(pendingView, acceptedView, rejectedView);

    // Accepted/Rejected rows open their record diff on selection too (same reason
    // as the pending panel above — no TreeItem.command dispatch). Records are
    // primary-session only, so they resolve against the primary sessionManager.
    const openSelectedRecord = (e: vscode.TreeViewSelectionChangeEvent<vscode.TreeItem>): void => {
      const item = e.selection[0];
      if (item instanceof RecordReviewItem) {
        void openReviewRecord(item.recordId, sessionManager);
      }
    };
    context.subscriptions.push(
      acceptedView.onDidChangeSelection(openSelectedRecord),
      rejectedView.onDidChangeSelection(openSelectedRecord)
    );

    const settingsProvider = new SettingsTreeProvider(hookInstaller, context.subscriptions);
    const settingsView = vscode.window.createTreeView("claudegate.settingsPanel", {
      treeDataProvider: settingsProvider,
    });
    context.subscriptions.push(settingsView);
    // The Settings Hook row reads ~/.claude/settings.json directly, so an
    // external edit that breaks/repairs registration fires no config event.
    // onHealthChange DOES fire on the settings.json watchFile change, so refresh
    // the tree from it too — otherwise the status-bar chip updates but the row
    // shows stale status until the next config event. (Spec A.)
    context.subscriptions.push(hookInstaller.onHealthChange(() => settingsProvider.refresh()));

    // ── History panel (view-only archives from Clear Session) ───────────────
    const historyProvider = new HistoryTreeProvider(workspacePath ?? null);
    // Also deferred, and for the same reason but a bigger number: start() reads
    // and parses every archive in ~/.claudegate/history before filtering them by
    // workspace — measured at 34-40 ms over 12.4 MB, to render zero rows in a
    // workspace with no archives. It is the largest single synchronous item in
    // activate(). The History view is collapsed and gated on historyCount
    // anyway, so nothing on screen is waiting for it.
    const historyStartTimer = setTimeout(() => historyProvider.start(), 0);
    context.subscriptions.push({ dispose: () => clearTimeout(historyStartTimer) });
    const historyView = vscode.window.createTreeView("claudegate.historyPanel", {
      treeDataProvider: historyProvider,
    });
    const updateHistoryContext = () =>
      vscode.commands.executeCommand("setContext", "claudegate.historyCount", historyProvider.getCount());
    context.subscriptions.push(
      historyView,
      { dispose: () => historyProvider.stop() },
      historyProvider.onDidChangeTreeData(updateHistoryContext)
    );
    updateHistoryContext();

    // Pending navigation honours the panel filter. A filter is the user's
    // declared scope of work, so Next/Previous — and the auto-advance after a
    // decision — step through what is on screen rather than jumping out of it.
    //
    // Without this, accepting a file while filtered advanced to the first
    // pending file overall, which the filter usually hides; the reveal then saw
    // an active file with no row and cleared the filter to show it. Reported as
    // "accept clears the filter". The filter-clearing branch is still right for
    // a file the user opens deliberately — it just must not be reachable from a
    // move the user did not choose.
    const orderedPending = (): string[] => {
      // Across every session the panel draws from, not just the primary. On a
      // workspace with nested worktrees the primary-only list reached a small
      // fraction of what was pending — measured on a real one, 27 of 224 — and
      // the other 197 could not be stepped to at all.
      const all = orderedPendingAcross(reviewScopes(sessionManager, worktreeRegistry))
        .map((p) => p.filePath);
      const filter = pendingProvider.getFilter();
      return filter === null ? all : all.filter((fp) => matchesFilter(fp, filter));
    };

    const openNextPending = async (): Promise<void> => {
      const next = orderedPending()[0];
      if (next) {
        await vscode.commands.executeCommand("claudegate.openDiff", next);
      } else {
        // Say WHICH set is finished. "All caught up" under a filter, with other
        // files still pending behind it, would be a lie.
        const filter = pendingProvider.getFilter();
        vscode.window.showInformationMessage(
          filter === null
            ? "Claude Gate: all caught up ✓"
            : `Claude Gate: nothing left matching "${filter}" ✓ — clear the filter to see the rest.`
        );
      }
    };
    // ── Commands ──────────────────────────────────────────────────────────
    context.subscriptions.push(
      vscode.commands.registerCommand("claudegate.setupHook", async () => {
        await hookInstaller.setup();
        settingsProvider.refresh();
      }),

      vscode.commands.registerCommand("claudegate.clearSession", async () => {
        const s = sessionManager.getSession();
        if (!s) return;
        const historyOn = vscode.workspace.getConfiguration("claudegate").get<boolean>("history.enabled", true);
        const pending = Object.keys(s.files).length;
        const base = pending > 0
          ? `Clear this review session? ${pending} pending change(s) will stop being tracked (files on disk are left as-is).`
          : "Clear this review session, including its accepted/rejected history?";
        const message = historyOn ? base : `${base}\n\nHistory saving is off — this permanently deletes the review log.`;
        if (!(await confirmBulk(message, "Clear Session"))) return;
        sessionManager.clearSession({ archive: historyOn });
        historyProvider.refresh();
      }),

      // ── Pending file actions ──
      vscode.commands.registerCommand(
        "claudegate.acceptFile",
        async (item?: FileReviewItem | { filePath: string }) => {
          const filePath = item?.filePath ?? getActivePendingFilePath(managerFor);
          if (!filePath) return;
          await saveDirtyPending([filePath]);
          managerFor(filePath).acceptFile(filePath);
          await closeDiffEditor(filePath);
        }
      ),

      vscode.commands.registerCommand(
        "claudegate.rejectFile",
        async (item?: FileReviewItem | { filePath: string }) => {
          const filePath = item?.filePath ?? getActivePendingFilePath(managerFor);
          if (!filePath) return;
          const { ok, reason } = await promptRejectReason(path.basename(filePath));
          if (ok) {
            managerFor(filePath).rejectFile(filePath, reason);
            await closeDiffEditor(filePath);
          }
        }
      ),

      vscode.commands.registerCommand("claudegate.acceptCurrent", async () => {
        const fp = getActivePendingFilePath(managerFor);
        if (!fp) return;
        await saveDirtyPending([fp]);
        managerFor(fp).acceptFile(fp);
        await closeDiffEditor(fp);
        if (vscode.workspace.getConfiguration("claudegate").get<boolean>("autoAdvance", true)) {
          await openNextPending();
        }
      }),
      vscode.commands.registerCommand("claudegate.rejectCurrent", async () => {
        const fp = getActivePendingFilePath(managerFor);
        if (!fp) return;
        const { ok, reason } = await promptRejectReason(path.basename(fp));
        if (!ok) return;
        managerFor(fp).rejectFile(fp, reason);
        await closeDiffEditor(fp);
        if (vscode.workspace.getConfiguration("claudegate").get<boolean>("autoAdvance", true)) {
          await openNextPending();
        }
      }),
      vscode.commands.registerCommand("claudegate.nextPending", async () => {
        const ordered = orderedPending();
        const current = resolveCurrent(ordered, getActivePendingFilePath(managerFor), process.platform === "win32");
        const step = stepPending(ordered, current, 1);
        if ("target" in step) {
          await vscode.commands.executeCommand("claudegate.openDiff", step.target);
        } else if ("atEnd" in step) {
          vscode.window.showInformationMessage(
            step.atEnd === "last"
              ? "Claude Gate: last pending file"
              : "Claude Gate: first pending file"
          );
        } else {
          vscode.window.showInformationMessage("Claude Gate: all caught up ✓");
        }
      }),
      vscode.commands.registerCommand("claudegate.prevPending", async () => {
        const ordered = orderedPending();
        const current = resolveCurrent(ordered, getActivePendingFilePath(managerFor), process.platform === "win32");
        const step = stepPending(ordered, current, -1);
        if ("target" in step) {
          await vscode.commands.executeCommand("claudegate.openDiff", step.target);
        } else if ("atEnd" in step) {
          vscode.window.showInformationMessage(
            step.atEnd === "first"
              ? "Claude Gate: first pending file"
              : "Claude Gate: last pending file"
          );
        } else {
          vscode.window.showInformationMessage("Claude Gate: all caught up ✓");
        }
      }),

      // ── Pending folder actions ──
      vscode.commands.registerCommand(
        "claudegate.acceptFolder",
        async (item: FolderItem) => {
          const mgr = managerFor(item.folderPath);
          const session = mgr.getSession();
          const pendingFiles = Object.entries(session?.files ?? {})
            .filter(
              ([fp, e]) =>
                fp.startsWith(item.folderPath + path.sep) &&
                e.reviewStatus === "pending"
            )
            .map(([fp]) => fp);
          await saveDirtyPending(pendingFiles);
          mgr.acceptFolder(item.folderPath);
        }
      ),

      vscode.commands.registerCommand(
        "claudegate.rejectFolder",
        async (item: FolderItem) => {
          const mgr = managerFor(item.folderPath);
          const session = mgr.getSession();
          const pendingFiles = Object.entries(session?.files ?? {})
            .filter(
              ([fp, e]) =>
                fp.startsWith(item.folderPath + path.sep) &&
                e.reviewStatus === "pending"
            )
            .map(([fp]) => fp);
          if (pendingFiles.length === 0) return;
          const answer = await vscode.window.showWarningMessage(
            `Reject ${pendingFiles.length} file(s) in "${path.basename(item.folderPath)}"? This restores their original content.`,
            { modal: false },
            "Reject"
          );
          if (answer === "Reject") {
            mgr.rejectFolder(item.folderPath);
            await Promise.all(pendingFiles.map((fp) => closeDiffEditor(fp)));
          }
        }
      ),

      // ── Pending worktree-group actions (accept/reject the whole worktree) ──
      // A worktree group owns its own SessionManager; every pending file in that
      // session lives under worktreeRoot, so we reuse the folder accept/reject
      // path scoped to that root — same save-dirty + confirmation behaviour.
      vscode.commands.registerCommand(
        "claudegate.acceptWorktree",
        async (item: WorktreeGroupItem) => {
          if (!item?.worktreeRoot) return;
          const mgr = item.sessionManager;
          const session = mgr.getSession();
          const pendingFiles = Object.entries(session?.files ?? {})
            .filter(
              ([fp, e]) =>
                fp.startsWith(item.worktreeRoot + path.sep) &&
                e.reviewStatus === "pending"
            )
            .map(([fp]) => fp);
          await saveDirtyPending(pendingFiles);
          mgr.acceptFolder(item.worktreeRoot);
        }
      ),

      vscode.commands.registerCommand(
        "claudegate.rejectWorktree",
        async (item: WorktreeGroupItem) => {
          if (!item?.worktreeRoot) return;
          const mgr = item.sessionManager;
          const session = mgr.getSession();
          const pendingFiles = Object.entries(session?.files ?? {})
            .filter(
              ([fp, e]) =>
                fp.startsWith(item.worktreeRoot + path.sep) &&
                e.reviewStatus === "pending"
            )
            .map(([fp]) => fp);
          if (pendingFiles.length === 0) return;
          const answer = await vscode.window.showWarningMessage(
            `Reject ${pendingFiles.length} file(s) in worktree "${path.basename(item.worktreeRoot)}"? This restores their original content.`,
            { modal: false },
            "Reject"
          );
          if (answer === "Reject") {
            mgr.rejectFolder(item.worktreeRoot);
            await Promise.all(pendingFiles.map((fp) => closeDiffEditor(fp)));
          }
        }
      ),

      // ── Accepted file/folder actions ──
      vscode.commands.registerCommand("claudegate.revertAccepted", (item: any) => {
        const id = typeof item === "string" ? item : item?.recordId;
        // Record ids are `<decidedAt>::<path>`, so the owning session is
        // recoverable even when we're handed a bare id — a record inside a
        // worktree must revert into THAT worktree's session, not the primary one.
        const p = typeof item === "string" ? item.split("::").slice(1).join("::") : item?.filePath;
        if (id) managerFor(p).revertAccepted(id);
      }),

      // Resolved through managerFor, like the file-level revertAccepted above: a
      // folder row inside a worktree group belongs to that worktree's session, and
      // the primary manager holds no record for it — the action was a silent no-op.
      vscode.commands.registerCommand(
        "claudegate.revertAcceptedFolder",
        (item: FolderItem) => managerFor(item.folderPath).revertAcceptedFolder(item.folderPath)
      ),

      // Every bulk action on the record logs fans out over reviewScopes(): the
      // panels show worktree records too, so acting on the primary alone left
      // rows on screen the button claimed to have handled — or, with an empty
      // primary, returned early and did nothing at all. See reviewScopes.ts.
      vscode.commands.registerCommand("claudegate.revertAcceptedAll", async () => {
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const count = countAcceptedAcross(scopes);
        if (count === 0) return;
        if (!(await confirmBulk(`Revert all ${count} accepted file(s) back to pending review?`, "Revert All"))) return;
        for (const mgr of scopes) mgr.revertAcceptedAll();
        vscode.window.showInformationMessage(`Claude Gate: reverted ${count} file(s) to pending.`);
      }),

      vscode.commands.registerCommand("claudegate.clearAccepted", async () => {
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const count = countAcceptedAcross(scopes);
        if (count === 0) return;
        if (!(await confirmBulk(
          `Permanently clear ${count} record(s) from the Accepted history? This cannot be undone.`,
          "Clear History"
        ))) return;
        for (const mgr of scopes) mgr.clearAccepted();
        vscode.window.showInformationMessage(`Claude Gate: cleared ${count} accepted record(s).`);
      }),

      // ── Rejected file/folder actions ──
      vscode.commands.registerCommand("claudegate.reapplyFile", (item: any) => {
        const fp = typeof item === "string" ? item : item?.filePath;
        if (fp) managerFor(fp).reapplyRejected(fp);
      }),

      // Same worktree resolution as reapplyFile above.
      vscode.commands.registerCommand(
        "claudegate.reapplyFolder",
        (item: FolderItem) => managerFor(item.folderPath).reapplyFolder(item.folderPath)
      ),

      vscode.commands.registerCommand("claudegate.reapplyAll", async () => {
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const count = countRejectedAcross(scopes);
        if (count === 0) return;
        if (!(await confirmBulk(
          `Re-apply Claude's version to all ${count} rejected file(s) on disk?`,
          "Re-apply All"
        ))) return;
        for (const mgr of scopes) mgr.reapplyAll();
      }),

      // ── Bulk pending actions ──
      vscode.commands.registerCommand("claudegate.acceptAll", async () => {
        // Spans worktrees: the pending badge already sums worktreeRegistry
        // .totalPending(), so acting on the primary alone accepted a subset of
        // what the panel showed — and with pending only inside a worktree it
        // returned early and did nothing at all. See reviewScopes.ts.
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const pending = pendingAcross(scopes);
        if (pending.length === 0) return;
        // A filter is a lens over the panel, not a selection: Accept All still
        // means ALL. Silently accepting only the visible rows would be one bug;
        // silently accepting the hidden ones is another. So when the two numbers
        // differ, say both and make the user confirm.
        const shown = pendingProvider.shownPendingInScope();
        if (pendingProvider.getFilter() !== null && shown !== pending.length) {
          const ok = await confirmBulk(
            `The Pending panel is filtered — ${shown} of ${pending.length} file(s) are visible. ` +
            `Accept All accepts all ${pending.length}, including the ${pending.length - shown} hidden by the filter.`,
            "Accept All"
          );
          if (!ok) return;
        }
        await saveDirtyPending(pending.map((p) => p.filePath));
        for (const mgr of scopes) mgr.acceptAll();
        await Promise.all(pending.map((p) => closeDiffEditor(p.filePath)));
        // Accept keeps files as-is (non-destructive), so no modal — just confirm
        // what happened, mirroring the feedback Reject All already gives.
        vscode.window.showInformationMessage(`Claude Gate: accepted ${pending.length} file(s).`);
      }),

      vscode.commands.registerCommand("claudegate.rejectAll", async () => {
        // Spans worktrees, as acceptAll does — and this one WRITES to disk, so a
        // primary-only reject left a worktree's files holding Claude's version
        // while the panel reported everything rejected.
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const files = pendingAcross(scopes);
        if (files.length === 0) return;
        const hiddenByFilter = pendingProvider.getFilter() !== null
          ? files.length - pendingProvider.shownPendingInScope()
          : 0;
        const answer = await vscode.window.showWarningMessage(
          `Reject all ${files.length} pending file(s)? This restores their original content.` +
          (hiddenByFilter > 0
            ? ` ${hiddenByFilter} of them are hidden by the current panel filter.`
            : ""),
          { modal: true },
          "Reject All"
        );
        if (answer === "Reject All") {
          for (const mgr of scopes) mgr.rejectAll();
          await Promise.all(files.map((f) => closeDiffEditor(f.filePath)));
        }
      }),

      vscode.commands.registerCommand("claudegate.clearRejected", async () => {
        const scopes = reviewScopes(sessionManager, worktreeRegistry);
        const count = countRejectedAcross(scopes);
        if (count === 0) return;
        if (!(await confirmBulk(
          `Permanently clear ${count} record(s) from the Rejected history? This cannot be undone.`,
          "Clear History"
        ))) return;
        for (const mgr of scopes) mgr.clearRejected();
        vscode.window.showInformationMessage(`Claude Gate: cleared ${count} rejected record(s).`);
      }),

      // ── Exclude from a row (right-click only) ──
      //
      // claudegate.exclude has always existed, but only via the Settings panel,
      // which means writing a glob by hand at a moment when you are not thinking
      // about globs. The realisation that a whole category does not belong in the
      // review happens while looking at a row.
      //
      // Deliberately NOT an inline row action: pending rows already carry three,
      // and a fourth on several hundred rows is clutter.
      //
      // The prompt says "hide", never "accept". Excluding removes the rows from
      // the panel but decides nothing — the entries stay in the session file and
      // the changes stay on disk. Blurring that would make this a silent bulk
      // accept, which is the one thing this extension exists to prevent.
      ...(() => {
        const addExclude = async (glob: string | undefined, what: string): Promise<void> => {
          if (!glob) {
            vscode.window.showInformationMessage(
              `Claude Gate: can't build a safe exclude pattern from ${what} — it would match too much.`
            );
            return;
          }
          const map = userExcludeMap();
          if (map[glob] === true) {
            vscode.window.showInformationMessage(`Claude Gate: "${glob}" is already excluded.`);
            return;
          }
          const scopes = reviewScopes(sessionManager, worktreeRegistry);
          const affected = pendingAcross(scopes).filter((f) => globToRegExp(glob).test(
            f.filePath.replace(/\\/g, "/"))).length;

          const ok = await confirmBulk(
            `Hide ${describeGlob(glob)} from review?\n\n` +
            `${affected} pending file(s) would leave the panel, and future ones would not appear. ` +
            `This does NOT accept or reject anything — the changes stay on disk and the entries stay ` +
            `in the session. Pattern: ${glob}`,
            "Hide From Review"
          );
          if (!ok) return;
          map[glob] = true;
          await updateClaudegateConfig("exclude", map);
          vscode.window.showInformationMessage(
            `Claude Gate: excluded ${glob}. Remove it from the Settings panel to bring those files back.`
          );
        };

        return [
          vscode.commands.registerCommand("claudegate.excludeExtension", (item: FileReviewItem) => {
            const fp = item?.filePath;
            if (!fp) return;
            return addExclude(extensionGlob(fp), `"${path.basename(fp)}"`);
          }),
          vscode.commands.registerCommand("claudegate.excludeFolder", (item: FileReviewItem) => {
            const fp = item?.filePath;
            if (!fp) return;
            return addExclude(folderGlob(fp, workspacePath ?? undefined), `"${path.basename(fp)}"`);
          }),
        ];
      })(),

      // ── Pending filter ──
      //
      // The description is not decoration: a filtered panel showing 4 rows looks
      // exactly like a panel with 4 pending files, so without "of 16" a user can
      // believe the review is done while 12 files sit hidden behind a filter they
      // set ten minutes ago.
      vscode.commands.registerCommand("claudegate.filterPending", async () => {
        const current = pendingProvider.getFilter();
        const input = await vscode.window.showInputBox({
          title: "Filter pending files",
          prompt: "Substring of the path — a file (auth), a directory (pkg/ws) or a worktree (wt-feature).",
          value: current ?? "",
          placeHolder: "leave empty to show everything",
        });
        if (input === undefined) return;          // Esc — leave the filter as it was
        pendingProvider.setFilter(input);
        refreshPendingFilterUi();
      }),

      // ── Accept / Reject the filtered set ──
      //
      // Bulk was all-or-nothing: to clear one category you either clicked through
      // it file by file, or took everything with Accept All. This makes bulk
      // SCOPEABLE, which makes it safer than what existed, not riskier — you type
      // a filter, see the count, and confirm.
      //
      // Called "matching", never "visible": rows scroll and collapse, and
      // accepting the wrong N files is not recoverable by scrolling back. The
      // label has to name the rule, not the viewport.
      ...(() => {
        const filteredPending = (): { filter: string; files: { filePath: string; manager: SessionManager }[] } | null => {
          const filter = pendingProvider.getFilter();
          if (filter === null) return null;
          const scopes = reviewScopes(sessionManager, worktreeRegistry);
          return { filter, files: pendingAcross(scopes).filter((f) => matchesFilter(f.filePath, filter)) };
        };

        return [
          vscode.commands.registerCommand("claudegate.acceptFiltered", async () => {
            const sel = filteredPending();
            if (!sel || sel.files.length === 0) return;
            const ok = await confirmBulk(
              `Accept ${sel.files.length} file(s) matching "${sel.filter}"?\n\n` +
              `Only files matching the current panel filter are accepted. Anything the filter hides ` +
              `stays pending.`,
              `Accept ${sel.files.length}`
            );
            if (!ok) return;
            await saveDirtyPending(sel.files.map((f) => f.filePath));
            for (const f of sel.files) f.manager.acceptFile(f.filePath);
            await Promise.all(sel.files.map((f) => closeDiffEditor(f.filePath)));
            vscode.window.showInformationMessage(
              `Claude Gate: accepted ${sel.files.length} file(s) matching "${sel.filter}".`
            );
          }),

          vscode.commands.registerCommand("claudegate.rejectFiltered", async () => {
            const sel = filteredPending();
            if (!sel || sel.files.length === 0) return;
            // Reject WRITES to disk, so this one is worded as destructive.
            const answer = await vscode.window.showWarningMessage(
              `Reject ${sel.files.length} file(s) matching "${sel.filter}"? ` +
              `This restores their original content on disk. Files the filter hides are untouched.`,
              { modal: true },
              `Reject ${sel.files.length}`
            );
            if (answer !== `Reject ${sel.files.length}`) return;
            for (const f of sel.files) f.manager.rejectFile(f.filePath);
            await Promise.all(sel.files.map((f) => closeDiffEditor(f.filePath)));
            vscode.window.showInformationMessage(
              `Claude Gate: rejected ${sel.files.length} file(s) matching "${sel.filter}".`
            );
          }),
        ];
      })(),

      // On-demand reveal, so turning autoRevealPending off does not lose the
      // ability entirely — bind it to a key and the panel moves only when asked.
      vscode.commands.registerCommand("claudegate.revealActiveFile", () =>
        revealActiveFile({ force: true })),

      vscode.commands.registerCommand("claudegate.clearPendingFilter", () => {
        pendingProvider.setFilter(null);
        refreshPendingFilterUi();
      }),

      // ── View mode toggle (all panels) ──
      vscode.commands.registerCommand("claudegate.viewAsTree", () => {
        pendingProvider.setViewMode("tree");
        acceptedProvider.setViewMode("tree");
        rejectedProvider.setViewMode("tree");
        vscode.commands.executeCommand("setContext", "claudegate.viewMode", "tree");
      }),
      vscode.commands.registerCommand("claudegate.viewAsList", () => {
        pendingProvider.setViewMode("list");
        acceptedProvider.setViewMode("list");
        rejectedProvider.setViewMode("list");
        vscode.commands.executeCommand("setContext", "claudegate.viewMode", "list");
      }),

      // ── Settings panel actions ──
      vscode.commands.registerCommand("claudegate.toggleFileWatcher", async () => {
        const cur = vscode.workspace
          .getConfiguration("claudegate")
          .get<boolean>("fileWatcher.enabled", false);
        await updateClaudegateConfig("fileWatcher.enabled", !cur);
        // Provider auto-refreshes via its onDidChangeConfiguration listener.
      }),

      vscode.commands.registerCommand("claudegate.enableFileWatcher", async () => {
        await updateClaudegateConfig("fileWatcher.enabled", true);
      }),

      vscode.commands.registerCommand("claudegate.toggleGroupBySession", async () => {
        const cur = vscode.workspace.getConfiguration("claudegate").get<boolean>("groupBySession", false);
        await updateClaudegateConfig("groupBySession", !cur);
      }),

      vscode.commands.registerCommand("claudegate.toggleAutoAdvance", async () => {
        const cur = vscode.workspace.getConfiguration("claudegate").get<boolean>("autoAdvance", true);
        await updateClaudegateConfig("autoAdvance", !cur);
      }),

      vscode.commands.registerCommand("claudegate.verifyHook", () => hookInstaller.verify()),

      vscode.commands.registerCommand("claudegate.openHookLog", async () => {
        const p = hookInstaller.hookLogPath();
        if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
          vscode.window.showInformationMessage(
            "Claude Gate: no hook log yet — enable Hook Log in Settings, then make a Claude edit."
          );
          return;
        }
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(p)));
      }),

      vscode.commands.registerCommand("claudegate.toggleHookLog", async () => {
        const cur = vscode.workspace.getConfiguration("claudegate").get<boolean>("hookLog.enabled", false);
        await updateClaudegateConfig("hookLog.enabled", !cur);
      }),

      vscode.commands.registerCommand("claudegate.openProtectedSettings", () =>
        vscode.commands.executeCommand("workbench.action.openSettings", "claudegate.protected")
      ),

      vscode.commands.registerCommand("claudegate.addExcludePattern", async () => {
        const input = await vscode.window.showInputBox({
          prompt: "Glob or folder to exclude — e.g. **/dist/**, **/*.min.js, **/*.log, or a folder like .superpowers",
          placeHolder: "**/dist/**",
          validateInput: (v) => (v.trim().length === 0 ? "Enter a non-empty glob" : undefined),
        });
        if (!input) return;
        const glob = input.trim();
        const map = userExcludeMap();
        if (map[glob] === true) {
          vscode.window.showInformationMessage(`Claude Gate: "${glob}" is already excluded.`);
          return;
        }
        map[glob] = true;
        await updateClaudegateConfig("exclude", map);
      }),

      vscode.commands.registerCommand(
        "claudegate.removeExcludePattern",
        async (item: SettingsItem) => {
          const glob = item?.pattern;
          if (!glob) return;
          const map = userExcludeMap();
          if (DEFAULT_EXCLUDES.includes(glob)) {
            map[glob] = false; // can't delete a shipped default — deactivate it
          } else {
            delete map[glob];
          }
          await updateClaudegateConfig("exclude", map);
        }
      ),

      vscode.commands.registerCommand("claudegate.openFile", (item: FileReviewItem) => {
        if (!item?.filePath) return;
        void vscode.commands.executeCommand("vscode.open", vscode.Uri.file(item.filePath));
      }),
      vscode.commands.registerCommand("claudegate.openToSide", (item: FileReviewItem) => {
        if (!item?.filePath) return;
        void vscode.commands.executeCommand("vscode.open", vscode.Uri.file(item.filePath), {
          viewColumn: vscode.ViewColumn.Beside,
        });
      }),
      vscode.commands.registerCommand("claudegate.revealInExplorer", (item: FileReviewItem) => {
        if (!item?.filePath) return;
        void vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(item.filePath));
      }),
      vscode.commands.registerCommand("claudegate.copyPath", (item: FileReviewItem) => {
        if (!item?.filePath) return;
        void vscode.env.clipboard.writeText(item.filePath);
      }),
      vscode.commands.registerCommand("claudegate.copyRelativePath", (item: FileReviewItem) => {
        if (!item?.filePath) return;
        void vscode.env.clipboard.writeText(vscode.workspace.asRelativePath(item.filePath));
      }),
      vscode.commands.registerCommand("claudegate.addToClaudeChat", async (item: FileReviewItem) => {
        if (!item?.filePath) return;
        const uri = vscode.Uri.file(item.filePath);
        try {
          await vscode.commands.executeCommand("claude-context.addFile", uri, [uri]);
        } catch {
          vscode.window.showWarningMessage("Claude Gate: 'Claude Context' extension not available.");
        }
      }),

      vscode.commands.registerCommand("claudegate.reviewAllPending", async () => {
        const paths = pendingReviewPaths();
        // Reuse the existing multi-diff tab instead of stacking a new one.
        await closePendingMultiDiff();
        if (paths.length === 0) {
          vscode.window.showInformationMessage("Claude Gate: no pending changes to review.");
          return;
        }
        await openPendingMultiDiff(paths);
        // One-time discoverability hint: the per-file actions in this view are
        // focus-based (click into a file's pane), which nothing on screen says.
        const HINT_KEY = "claudegate.multiDiffHintShown";
        if (!context.globalState.get<boolean>(HINT_KEY)) {
          void context.globalState.update(HINT_KEY, true);
          vscode.window.showInformationMessage(
            "Claude Gate: click into a file's diff, then use the ✓/✗ title buttons — or " +
            "⌘Enter to keep and ⌘⌫ to reject (asks for an optional note). " +
            "Run “Copy Feedback to AI” anytime to export your decisions."
          );
        }
      }),

      vscode.commands.registerCommand("claudegate.copyReviewFeedback", async () => {
        // Aggregate the review log across the primary session and every attached
        // worktree, in workspace scope, and copy the AI-ready summary.
        const items = allManagers().flatMap((mgr) => {
          const s = mgr.getSession();
          if (!s) return [];
          return sessionFeedbackItems(
            s,
            (abs) => vscode.workspace.asRelativePath(abs, false).split(/[\\/]/).join("/"),
            (abs) => isInWorkspace(abs) && !isExcluded(abs)
          );
        });
        if (items.length === 0) {
          vscode.window.showInformationMessage("Claude Gate: nothing reviewed yet — no feedback to copy.");
          return;
        }
        await vscode.env.clipboard.writeText(buildFeedbackText(items));
        vscode.window.showInformationMessage("Claude Gate: review feedback copied to clipboard.");
      }),

      vscode.commands.registerCommand(
        "claudegate.openWorktreeWindow",
        (item: WorktreeGroupItem) => {
          if (!item?.worktreeRoot) return;
          openFolderInNewWindow(item.worktreeRoot);
        }
      ),

      vscode.commands.registerCommand(
        "claudegate.openFolderInNewWindow",
        (item: FolderItem) => {
          if (!item?.folderPath) return;
          openFolderInNewWindow(item.folderPath);
        }
      ),

      // ── History panel actions ──
      vscode.commands.registerCommand("claudegate.clearHistory", async () => {
        const files = historyProvider.matchingFiles();
        if (files.length === 0) {
          vscode.window.showInformationMessage("Claude Gate: no archived sessions for this workspace.");
          return;
        }
        if (!(await confirmBulk(
          `Permanently delete ${files.length} archived session(s) (${formatBytes(historyProvider.totalBytes())})? This cannot be undone.`,
          "Delete History"
        ))) return;
        for (const f of files) {
          try { fs.unlinkSync(f); } catch (err) { log.appendLine(`[WARN] clearHistory: ${(err as Error).message}`); }
        }
        historyProvider.refresh();
        vscode.window.showInformationMessage(`Claude Gate: deleted ${files.length} archived session(s).`);
      }),

      vscode.commands.registerCommand("claudegate.deleteHistorySession", async (item: HistorySessionItem) => {
        if (!item?.summary) return;
        if (!(await confirmBulk(`Delete archived session "${item.summary.label}"? This cannot be undone.`, "Delete"))) return;
        try { fs.unlinkSync(item.summary.file); } catch (err) {
          vscode.window.showErrorMessage(`Claude Gate: could not delete the archive — ${(err as Error).message}`);
        }
        historyProvider.refresh();
      }),

      vscode.commands.registerCommand("claudegate.openHistoryRecord", (archiveFile: string, rec: any) =>
        openHistoryRecord(archiveFile, rec)
      ),

      vscode.commands.registerCommand("claudegate.toggleHistoryEnabled", async () => {
        const cur = vscode.workspace.getConfiguration("claudegate").get<boolean>("history.enabled", true);
        await updateClaudegateConfig("history.enabled", !cur);
      }),
    );

    // The diff title's "N of M pending" must agree with what Next/Previous do,
    // and those now span every session the panel draws from.
    setPendingScopeProvider(() => reviewScopes(sessionManager, worktreeRegistry));
    registerOpenDiff(context, managerFor);
    context.subscriptions.push(
      vscode.commands.registerCommand("claudegate.openReviewRecord", (id: string) =>
        openReviewRecord(id, sessionManager)
      ),
      // Editor title-bar "View Diff" (and a palette-bindable command). Resolves
      // the focused file and hands off to the existing openDiff, so it inherits
      // the change-count title, the "N of M pending" counter and the scroll to
      // the first change — no second diff path to keep in sync.
      vscode.commands.registerCommand("claudegate.openActiveDiff", () => {
        const filePath = getActivePendingFilePath(managerFor);
        if (!filePath) {
          vscode.window.showInformationMessage(
            "Claude Gate: the active editor has no pending change to diff."
          );
          return;
        }
        return openDiff(filePath, managerFor(filePath));
      })
    );
    // ── Reactive updates ──────────────────────────────────────────────────
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() =>
        refreshActiveFilePendingContext(managerFor)
      )
    );

    // Keep an open "Review All Pending" multi-diff in sync: when the session
    // changes (a file accepted/rejected — worktree changes fan in here via
    // notifyChanged), rebuild it with the current pending set, or close it once
    // everything is reviewed. The multi-diff's resource list is static, so it
    // must be reopened to reflect changes.
    //
    // Coalesced: pendingReviewPaths() reads EVERY pending file off disk to test
    // it for a real change, and a single accept fires two session changes (the
    // persist plus the fs.watch reload it causes). Rebuilding the multi-diff on
    // each one meant reading a hundred-plus files twice per decision.
    let multiDiffRefreshing = false;
    const refreshMultiDiff = createCoalescer(SESSION_FANOUT_COALESCE_MS, () => {
      void (async () => {
        if (multiDiffRefreshing || !isPendingMultiDiffOpen()) return;
        multiDiffRefreshing = true;
        try {
          const paths = pendingReviewPaths();
          await closePendingMultiDiff();
          if (paths.length > 0) await openPendingMultiDiff(paths);
        } finally {
          multiDiffRefreshing = false;
        }
      })();
    });
    sessionManager.onSessionChange(() => refreshMultiDiff.schedule());

    // Badge / view-gating counts, same burst, same treatment. Reads the session
    // from the manager rather than the event payload because a coalesced run
    // must reflect the LATEST state, not whichever event started the timer.
    const refreshCounts = createCoalescer(SESSION_FANOUT_COALESCE_MS, () => {
      const session = sessionManager.getSession();
      refreshActiveFilePendingContext(managerFor);
      refreshPendingFilterUi();
      let pending = 0;
      let accepted = 0;
      let rejected = 0;
      if (session) {
        for (const fp of Object.keys(session.files)) {
          // Count every pending entry (matches the Pending panel); settled
          // no-op entries are pruned by the reconcile, not filtered here.
          if (isInWorkspace(fp) && !isExcluded(fp)) pending++;
        }
        accepted = session.accepted.filter((r) => isInWorkspace(r.path) && !isExcluded(r.path)).length;
        rejected = Object.values(session.rejected).filter((r) => isInWorkspace(r.path) && !isExcluded(r.path)).length;
      }
      // Aggregate ALL three across attached worktrees. Counting only the primary
      // session left the Accepted/Rejected views hidden (their `when` clauses gate
      // on these) whenever the decision was made on a file inside a worktree — the
      // record was written correctly but surfaced nowhere in this window.
      pending  += worktreeRegistry.totalPending();
      accepted += worktreeRegistry.totalAccepted();
      rejected += worktreeRegistry.totalRejected();

      vscode.commands.executeCommand("setContext", "claudegate.acceptedCount", accepted);
      vscode.commands.executeCommand("setContext", "claudegate.rejectedCount", rejected);

      pendingView.badge = pending > 0 ? { value: pending, tooltip: `${pending} pending file(s)` } : undefined;

      badgeBar.text            = `$(shield) ${pending}`;
      badgeBar.tooltip         = `Claude Gate: ${pending} pending file(s) — click to open review panel`;
      badgeBar.backgroundColor = pending > 0
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
    });
    sessionManager.onSessionChange(() => refreshCounts.schedule());
    context.subscriptions.push({
      dispose: () => {
        refreshMultiDiff.dispose();
        refreshCounts.dispose();
      },
    });
    // Paint the badge once at activation — the initial session load already fired
    // before these listeners were attached.
    refreshCounts.schedule();

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        const exclChanged = e.affectsConfiguration("claudegate.exclude");
        const protChanged = e.affectsConfiguration("claudegate.protected");
        if (!exclChanged && !protChanged) return;
        if (exclChanged) loadExclude();
        if (protChanged) loadProtected();
        // Re-render trees and recompute counts/badges without a session change.
        pendingProvider.refresh();
        acceptedProvider.refresh();
        rejectedProvider.refresh();
        sessionManager.notifyChanged();
      })
    );
    sessionManager.startWatching();    context.subscriptions.push({ dispose: () => sessionManager.stopWatching() });

    // Subscribe BEFORE the first refresh so the initial attach's synchronous
    // onChange updates the badge counter (via notifyChanged) at cold start.
    context.subscriptions.push(worktreeRegistry.onChange(() => sessionManager.notifyChanged()));
    // Forced at activation: the throttle must never delay the first scan.
    void worktreeRegistry.refresh({ force: true });

    // Focus fires on every alt-tab back into the window. The sweep below is real
    // filesystem work — a worktree rescan, a reconcile of every attached session
    // (each re-reads its pending files from disk), and a hook health check — so
    // it is rate-limited rather than run on each event.
    const allowFocusSweep = createThrottle(FOCUS_SWEEP_MIN_INTERVAL_MS);
    context.subscriptions.push(
      vscode.window.onDidChangeWindowState((e) => {
        if (!e.focused) return;
        if (!allowFocusSweep()) return;
        // Unforced: the registry applies its own, longer interval. The scan is
        // async so it never blocks the extension host (measured at ~2,500 readdir
        // + ~2,700 lstat on a real go.work monorepo).
        void worktreeRegistry.refresh();
        // A file reverted to baseline while the window was unfocused (git reset,
        // editor undo) leaves a settled no-op "phantom" row: the panel does not
        // disk-gate rows, and no session-file write occurred to trigger the usual
        // grace reconcile, so the row lingers. Force a reconcile on focus (main +
        // every worktree session) to prune it; the resulting session change
        // re-renders the panel.
        sessionManager.reconcileNow();
        worktreeRegistry.reconcileAll();
        // Heal and re-evaluate the hook on focus, not just at activation. A hook
        // deleted, downgraded, or unregistered mid-session would otherwise go
        // unnoticed until the window reloads — capture stops with the status chip
        // still reading "ok", which is the silent failure we most want to avoid.
        // syncHookIfNeeded() early-returns after two hashes when nothing changed,
        // so the common path costs nothing and spawns no subprocess.
        // .catch is required, not decorative: syncHookIfNeeded() can reject (an
        // unwritable ~/.claudegate reaches an unguarded mkdirSync/installHookPy),
        // and this runs on EVERY focus — without it a read-only home would emit an
        // unhandled rejection for the whole session.
        void hookInstaller
          .syncHookIfNeeded()
          .then(() => hookInstaller.refreshHealth())
          .catch((err) =>
            log.appendLine(`[WARN] Hook re-sync on focus failed: ${(err as Error).message}`)
          );
      })
    );
    context.subscriptions.push({ dispose: () => worktreeRegistry.dispose() });

    const isWatcherEnabled = () =>
      vscode.workspace.getConfiguration("claudegate").get<boolean>("fileWatcher.enabled", false);

    if (isWatcherEnabled()) {
      documentTracker.start();
    } else {
      log.appendLine("[INFO] File watcher disabled (claudegate.fileWatcher.enabled=false); using CLI hook only.");
    }
    context.subscriptions.push({ dispose: () => documentTracker.stop() });

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration("claudegate.fileWatcher.enabled")) return;
        if (isWatcherEnabled()) {
          documentTracker.start();
          log.appendLine("[INFO] File watcher enabled.");
        } else {
          documentTracker.stop();
          log.appendLine("[INFO] File watcher disabled.");
        }
      })
    );

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration("claudegate.groupBySession")) return;
        pendingProvider.refresh();
        acceptedProvider.refresh();
        rejectedProvider.refresh();
        settingsProvider.refresh();
      })
    );

    // One-time migration notice: v1.0 used a single ~/.claudegate/session.json;
    // v1.1+ uses per-workspace files. Warn users with an existing old file so
    // they know to re-run Setup Hook and that previous session data is not migrated.
    const legacyPath = path.join(os.homedir(), ".claudegate", "session.json");
    const migrationKey = "claudegate.shownMigrationNotice";
    if (fs.existsSync(legacyPath) && !context.globalState.get(migrationKey)) {
      context.globalState.update(migrationKey, true);
      vscode.window.showInformationMessage(
        "Claude Gate has been updated to use per-workspace session files. " +
        "Please re-run 'Claude Gate: Setup Hook' to install the updated hook script."
      );
    }

    // One-time notice: the file watcher is now off by default because the hook
    // covers all Claude Code (terminal + in-editor). Only surface it once the
    // hook is registered — otherwise the "not registered" warning takes priority.
    const watcherNoticeKey = "claudegate.watcherDefaultNoticeShown";
    if (!context.globalState.get(watcherNoticeKey)) {
      let hookRegistered = false;
      try {
        hookRegistered = hookInstaller.getStatus().registered;
      } catch {
        hookRegistered = false;
      }
      if (hookRegistered) {
        void context.globalState.update(watcherNoticeKey, true);
        void vscode.window
          .showInformationMessage(
            "Claude Gate captures Claude Code edits (terminal & in-editor) via the hook — the file watcher is off by default. Enable it only for non-Claude agents (Cursor Composer, Codex).",
            "Enable file watcher"
          )
          .then((choice) => {
            if (choice === "Enable file watcher") {
              void vscode.commands.executeCommand("claudegate.enableFileWatcher");
            }
          });
      }
    }

    refreshActiveFilePendingContext(managerFor);
    log.appendLine("[INFO] Claude Gate ready.");
  } catch (err) {
    console.error("[Claude Gate] ACTIVATION ERROR:", err);
    vscode.window.showErrorMessage(`Claude Gate failed to activate: ${(err as Error).message}`);
  }
}

export function deactivate(): void {}
