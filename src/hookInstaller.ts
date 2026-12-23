import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as child_process from "child_process";
import * as crypto from "crypto";
import { persistWorkspaceRoots } from "./workspaceRoots";

type HookSyncAction = "none" | "installed" | "updated";

/**
 * The `PreToolUse` matcher claudegate registers in ~/.claude/settings.json.
 *
 * `Bash` is in the alternation because Claude rewrites files through shell
 * commands too (`sed -i`, `cat > f <<EOF`, a python heredoc); those writes were
 * invisible to review until the matcher selected them. Defined once and
 * compared by `computeSettingsPatch`, so an install carrying an older matcher is
 * detected as stale and repaired — a widened list reaches existing users on its
 * own instead of needing a manual re-install.
 */
export const PRE_TOOL_MATCHER = "^(Write|Edit|MultiEdit|Bash)$";

/**
 * The matcher for the capture-audit hook (`audit.py`), registered under both
 * `PostToolUse` and `PostToolUseFailure`. Only Bash: Write/Edit/MultiEdit name
 * their target in `tool_input`, so their capture is exact and needs no audit;
 * the audit exists to measure what shell-command path extraction missed.
 */
export const POST_TOOL_MATCHER = "^Bash$";

/**
 * The events the audit hook is registered under. `PostToolUseFailure` fires
 * instead of `PostToolUse` for a call that started and then failed (a Bash
 * command exiting non-zero), and carries the same `tool_use_id`/`tool_input` —
 * without it the in-flight record of every failed command would be orphaned
 * and its writes never audited. Verified against
 * https://code.claude.com/docs/en/hooks (see CLAUDE.md).
 */
export const AUDIT_EVENTS = ["PostToolUse", "PostToolUseFailure"] as const;

type HookGroup = { matcher?: string; hooks?: Array<{ type?: string; command?: unknown }> };

/**
 * How an audit-event hook command is recognised as ours: it ends in
 * `.claudegate/audit.sh` or `.claudegate\audit.bat`. Stricter than PreToolUse's
 * "mentions claudegate" rule, so a foreign `/x/claudegate/lint.sh` PostToolUse
 * hook is never rewritten. The second alternative is the Windows launcher
 * (`windowsLauncher`), which names the file without a joined path.
 */
export const AUDIT_COMMAND_SHAPE = /[\\/]\.claudegate[\\/]audit\.(sh|bat)$|'\.claudegate','audit\.py'\)/;

/**
 * The command registered on Windows. Claude Code hands it to Git Bash, or to
 * PowerShell when Git Bash is absent, so it must mean the same in both — and a
 * wrapper path cannot: bash eats the backslashes of `C:\Users\…\hook.bat` (exit
 * 127, nothing captured: issue #2), a path with a space needs quotes, and
 * PowerShell prints a quoted path instead of running it.
 *
 * Load-bearing details:
 * - It contains no slash, `$` or inner double quote, so neither shell (nor
 *   MSYS argument path conversion) rewrites any of it.
 * - A missing script exits 0. `python missing.py` exits 2, which from
 *   PreToolUse BLOCKS the edit: deleting ~/.claudegate would stop Claude.
 * - `-I` keeps the project directory off sys.path (`-c` puts the cwd first, so
 *   a project's own `json.py` would be imported).
 * - `-X utf8` decodes the UTF-8 payload as such; the Windows default is the
 *   ANSI code page, which mangles a non-ASCII file path.
 */
export function windowsLauncher(pythonCmd: string, script: "hook.py" | "audit.py"): string {
  return (
    `${pythonCmd} -I -X utf8 -c "import os,runpy;` +
    `p=os.path.join(os.path.expanduser('~'),'.claudegate','${script}');` +
    `os.path.isfile(p) and runpy.run_path(p,run_name='__main__')"`
  );
}

/** Git Bash as Claude Code looks for it: the override variable, then next to
 *  `git` on PATH, then the default install folder. Null when there is none. */
export function findGitBash(): string | null {
  const candidates: string[] = [];
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) candidates.push(process.env.CLAUDE_CODE_GIT_BASH_PATH);
  try {
    const out = child_process.execSync("where git", { stdio: ["ignore", "pipe", "ignore"], encoding: "utf-8" });
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      // <Git>\cmd\git.exe or <Git>\mingw64\bin\git.exe
      candidates.push(path.join(path.dirname(line), "..", "bin", "bash.exe"));
      candidates.push(path.join(path.dirname(line), "..", "..", "bin", "bash.exe"));
    }
  } catch { /* git is not on PATH */ }
  for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
    if (base) candidates.push(path.join(base, "Git", "bin", "bash.exe"));
  }
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** The shell Claude Code runs a hook command in, as `file` + leading `args`. */
export function hookShell(platform: string = process.platform): { name: string; file: string; args: string[] } {
  if (platform !== "win32") return { name: "sh", file: "sh", args: ["-c"] };
  const bash = findGitBash();
  if (bash) return { name: "Git Bash", file: bash, args: ["-c"] };
  return { name: "PowerShell", file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command"] };
}

/** The claudegate command of the PreToolUse registration in `raw`, or null. */
export function registeredCaptureCommand(raw: string): string | null {
  try {
    const groups = (JSON.parse(raw) as { hooks?: { PreToolUse?: unknown } })?.hooks?.PreToolUse;
    if (!Array.isArray(groups)) return null;
    for (const g of groups as HookGroup[]) {
      if (!Array.isArray(g?.hooks)) continue;
      for (const x of g.hooks) {
        if (typeof x?.command === "string" && x.command.includes("claudegate")) return x.command;
      }
    }
  } catch { /* unparseable → nothing we can run */ }
  return null;
}

/**
 * Pure decision logic for the ~/.claude/settings.json registration write.
 *
 * Given the current file contents and the hook wrapper command, returns the
 * settings JSON that *should* be on disk and whether it differs from what is.
 *
 * Idempotency is load-bearing. This file is the user's entire Claude config, and
 * every write costs a backup, a rewrite of bytes we do not own, and (on older
 * Claude Code versions, which snapshot hook config at session start) the hook
 * trust of every running session. So we must NOT rewrite the file for a cosmetic
 * (formatting-only) difference when the claudegate entry is already correct.
 * `changed` therefore reflects a SEMANTIC change (entry added or repaired),
 * never a reformat. See docs/2026-07-06-hook-not-firing-in-running-session-bug.md.
 *
 * Data safety: a non-empty file that does not parse as a JSON object is NOT
 * reset to `{}` (that silently destroyed the user's whole Claude config —
 * model, permissions, other hooks, MCP servers). Instead `parseError` is set
 * and `content` echoes the original bytes so the caller refuses to write.
 */
export function computeSettingsPatch(
  raw: string,
  hookCommand: string,
  auditCommand?: string
): { content: string; changed: boolean; parseError?: boolean; shapeError?: boolean } {
  const trimmed = raw.trim();
  let settings: Record<string, unknown>;
  if (!trimmed) {
    settings = {}; // absent/empty file → fresh install (not corruption)
  } else {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { content: raw, changed: false, parseError: true }; // not an object → refuse
      }
      settings = parsed as Record<string, unknown>;
    } catch {
      return { content: raw, changed: false, parseError: true }; // malformed → refuse (never wipe)
    }
  }

  // A shape we cannot patch without discarding the user's data — `hooks` that
  // is not a plain object, or an event we would touch that is not an array —
  // is refused (parseError + shapeError), never thrown and never replaced.
  // `null` holds no data and is treated as absent, i.e. replaced.
  const isPlainObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (settings.hooks != null && !isPlainObject(settings.hooks)) {
    return { content: raw, changed: false, parseError: true, shapeError: true };
  }
  const touched = auditCommand !== undefined ? ["PreToolUse", ...AUDIT_EVENTS] : ["PreToolUse"];
  if (settings.hooks != null) {
    const existing = settings.hooks as Record<string, unknown>;
    if (touched.some((e) => existing[e] != null && !Array.isArray(existing[e]))) {
      return { content: raw, changed: false, parseError: true, shapeError: true };
    }
  }

  if (!settings.hooks) settings.hooks = {};
  const hooks = settings.hooks as Record<string, unknown[]>;

  // Order is load-bearing for byte-stable output (the Desktop app ports this
  // function and cross-checks it against fixtures): PreToolUse first, then the
  // audit pair. A key that is absent is appended in that order.
  // PreToolUse "ours" = any group whose JSON mentions claudegate. Kept as-is for
  // parity with the Desktop app's capture-status detection (see CLAUDE.md for
  // its known hijack risk). The audit events use the stricter command shape.
  let changed = ensureHookEntry(hooks, "PreToolUse", PRE_TOOL_MATCHER, hookCommand, {
    group: (h) => JSON.stringify(h).includes("claudegate"),
    command: (c) => c.includes("claudegate"),
  });
  if (auditCommand !== undefined) {
    const auditOwns = (c: string) => AUDIT_COMMAND_SHAPE.test(c);
    for (const event of AUDIT_EVENTS) {
      const owns = {
        group: (h: HookGroup) =>
          Array.isArray(h?.hooks) && h.hooks.some((x) => typeof x?.command === "string" && auditOwns(x.command)),
        command: auditOwns,
      };
      if (ensureHookEntry(hooks, event, POST_TOOL_MATCHER, auditCommand, owns)) changed = true;
    }
  }

  const content = JSON.stringify(settings, null, 2);
  return { content, changed };
}

/**
 * Make `hooks[event]` carry exactly one correct claudegate group:
 * `{ matcher, hooks: [{ type: "command", command }] }`. Returns true when that
 * is a semantic change (entry added or repaired), false when it was already
 * right — a formatting difference is never a change.
 */
function ensureHookEntry(
  hooks: Record<string, unknown[]>,
  event: string,
  matcher: string,
  command: string,
  owns: { group: (h: HookGroup) => boolean; command: (c: string) => boolean }
): boolean {
  if (!hooks[event]) hooks[event] = [];
  const groups = hooks[event] as HookGroup[];

  // "Ours" is decided by the caller from the wrapper path, never the matcher: a
  // foreign tool may legitimately register `^Bash$`, and rewriting that would
  // hijack another tool's hook.
  const ours = groups.filter((h) => owns.group(h));
  // Correct means BOTH halves are current. Comparing only the command is what
  // made an existing install un-upgradable: the wrapper path is already right,
  // so a widened matcher could never reach anyone who had installed before.
  const correct = ours.some(
    (h) =>
      h.matcher === matcher &&
      Array.isArray(h.hooks) &&
      h.hooks.some((x) => x?.command === command)
  );
  if (correct) {
    // Already registered with the exact command AND matcher → no semantic
    // change. The caller returns reformatted content but leaves `changed`
    // false so the on-disk bytes are preserved.
    return false;
  }

  if (ours.length > 0) {
    // Stale claudegate registration → repair in place rather than leave it
    // silently broken. Either half can be stale:
    //   - the wrapper COMMAND (an old/wrong path after the home dir moved, a
    //     .sh/.bat mismatch), or
    //   - the MATCHER (an install predating a widened tool list — e.g. before
    //     Bash writes were captured).
    // Only entries that actually carry a claudegate command are touched, and
    // only those get their matcher rewritten.
    let changed = false;
    for (const h of ours) {
      if (!Array.isArray(h.hooks)) continue;
      let mine = false;
      for (const x of h.hooks) {
        if (typeof x?.command === "string" && owns.command(x.command)) {
          x.command = command;
          mine = true;
        }
      }
      if (!mine) continue;
      h.matcher = matcher;
      changed = true;
    }
    if (changed) return true;
    // Nothing repaired: the group(s) mention claudegate only outside a command
    // (a matcher, an arg). Not ours to edit — add our own entry beside them, or
    // verification would fail and roll back on every attempt.
  }

  groups.push({ matcher, hooks: [{ type: "command", command }] });
  return true;
}

/**
 * The claudegate hook entries of a settings.json blob — every hook group, under
 * any event, that references claudegate — normalized to a stable string for
 * comparison. Only our own registration matters to the trust signal: another
 * tool adding, editing or removing *its* hooks (a SessionStart hook from a
 * terminal mod, a plugin's PostToolUse) does not touch the PreToolUse entry that
 * drives capture. Comparing the whole `hooks` block instead raised a persistent
 * "hook config changed" warning every time a foreign tool registered a hook.
 * Falls back to the raw text when the JSON can't be parsed, so a genuine change
 * we can't inspect is still treated as a change.
 */
function ourHookEntriesOf(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { hooks?: unknown };
    const hooks = parsed?.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return "null";
    const ours: Record<string, unknown[]> = {};
    for (const event of Object.keys(hooks).sort()) {
      const groups = (hooks as Record<string, unknown>)[event];
      if (!Array.isArray(groups)) continue;
      const mine = groups.filter((g) => JSON.stringify(g).includes("claudegate"));
      if (mine.length > 0) ours[event] = mine;
    }
    return JSON.stringify(ours);
  } catch {
    return raw;
  }
}

/**
 * Whether `raw` (the text of ~/.claude/settings.json) registers the claudegate
 * *capture* hook: some `hooks.PreToolUse` group whose JSON mentions
 * "claudegate". Port of the Desktop app's `registered()` (core/src/capture.rs).
 *
 * A bare `raw.includes("claudegate")` is not this question: the audit entries
 * (`~/.claudegate/audit.sh` under PostToolUse/PostToolUseFailure) satisfy it
 * too, so a user who removed only the PreToolUse entry still read as
 * registered — and the silent activation repair then re-added PreToolUse,
 * which is a first-time install it must never perform. The substring test
 * survives only as the fallback for a file that does not parse.
 */
export function isCaptureRegistered(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.includes("claudegate");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const hooks = (parsed as Record<string, unknown>).hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const pre = (hooks as Record<string, unknown>).PreToolUse;
  if (!Array.isArray(pre)) return false;
  return pre.some((g) => (JSON.stringify(g) ?? "").includes("claudegate"));
}

/** True when `raw` already carries the exact registration `computeSettingsPatch`
 *  would write for `hookCommand` (and `auditCommand`, when given) — right
 *  command AND right matcher. */
export function isRegistrationCorrect(raw: string, hookCommand: string, auditCommand?: string): boolean {
  if (!isCaptureRegistered(raw)) return false;
  const { changed, parseError } = computeSettingsPatch(raw, hookCommand, auditCommand);
  return !changed && !parseError;
}

/**
 * How a detected settings.json change relates to the claudegate hook:
 * - `none`         — byte-identical, nothing happened.
 * - `benign`       — our hook entries are unchanged (Claude Code rewrote an
 *                    unrelated field, or another tool changed *its* hooks), or
 *                    they changed but still match the correct registration.
 *                    Capture keeps working — do not warn.
 * - `invalidated`  — our entries changed and are no longer the registration we
 *                    would write. Current Claude Code (measured on 2.1.227)
 *                    re-reads hook config on change, so this is a heads-up for
 *                    a hand-edited or broken entry, not an outage. (The name is
 *                    historical.)
 * - `unregistered` — the claudegate entry is gone. That's an uninstall (handled
 *                    by the not-registered health state), not an invalidation.
 *
 * `hookCommand` enables the correctness check; without it any change to our
 * entries counts as `invalidated`.
 */
export type SettingsChangeKind = "none" | "benign" | "invalidated" | "unregistered";

export function classifySettingsChange(
  prevRaw: string,
  currentRaw: string,
  hookCommand?: string,
  auditCommand?: string
): SettingsChangeKind {
  if (currentRaw === prevRaw) return "none";
  if (!isCaptureRegistered(currentRaw)) return "unregistered";
  if (ourHookEntriesOf(prevRaw) === ourHookEntriesOf(currentRaw)) return "benign";
  if (hookCommand !== undefined && isRegistrationCorrect(currentRaw, hookCommand, auditCommand)) return "benign";
  return "invalidated";
}

/**
 * Decision for the trust-invalidation health signal. Returns true only when the
 * *hooks* configuration changed while claudegate is still registered.
 *
 * We warn on the *cause* (the hook config changed while claudegate is still
 * registered) rather than the *effect* (edits arriving with no capture),
 * because attributing an uncaptured edit to Claude is exactly the
 * unsolvable problem DocumentTracker exists for. Crucially, we compare only
 * the hooks block: Claude Code rewrites settings.json constantly for unrelated
 * reasons (model/theme/plugin toggles, session persistence), and those must not
 * masquerade as a hook invalidation — that produced a warning that "kept
 * showing without any update".
 */
export function shouldWarnTrustInvalidation(
  prevRaw: string,
  currentRaw: string,
  hookCommand?: string
): boolean {
  return classifySettingsChange(prevRaw, currentRaw, hookCommand) === "invalidated";
}

/** How many timestamped settings.json backups we keep before pruning the oldest. */
export const SETTINGS_BACKUP_RETENTION = 5;

/**
 * Which of `names` are stale claudegate backups of `baseName` (newest `keep`
 * retained). Backup names embed a sanitized ISO timestamp, so lexicographic
 * order is chronological order.
 *
 * Pure so retention is testable without a filesystem. Note the legacy single
 * `settings.json.claudegate.bak` (no timestamp) does not match the
 * `<base>.claudegate-` prefix and is deliberately never pruned — it may be the
 * only pre-timestamp copy a user has.
 */
export function backupsToPrune(
  names: string[],
  baseName: string,
  keep: number = SETTINGS_BACKUP_RETENTION
): string[] {
  const prefix = `${baseName}.claudegate-`;
  const mine = names.filter((n) => n.startsWith(prefix) && n.endsWith(".bak")).sort();
  if (mine.length <= keep) return [];
  return mine.slice(0, mine.length - keep);
}

/**
 * Post-write verification. Returns null when the bytes now on disk are an
 * acceptable result of our patch, or a human-readable reason when they are not
 * — in which case the caller restores the backup.
 *
 * Two independent claims are checked, because a write that loses the user's
 * config is far worse than one that fails to install the hook:
 *  1. every top-level key that existed before is still present (nothing of the
 *     user's — model, permissions, enabledPlugins, other tools' hooks — was
 *     dropped), and
 *  2. our own entries actually landed (the write did what it claimed) — the
 *     PreToolUse capture hook, and the audit hook under each AUDIT_EVENTS
 *     event when `auditCommand` is given.
 */
export function verifySettingsContent(
  after: string,
  previousRaw: string,
  hookCommand: string,
  auditCommand?: string
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(after);
  } catch {
    return "the file on disk is not valid JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "the file on disk is not a JSON object";
  }

  const afterKeys = new Set(Object.keys(parsed as Record<string, unknown>));
  let before: unknown = null;
  try {
    before = JSON.parse(previousRaw);
  } catch {
    before = null; // absent/empty/unparseable before → nothing to preserve
  }
  if (typeof before === "object" && before !== null && !Array.isArray(before)) {
    for (const key of Object.keys(before as Record<string, unknown>)) {
      if (!afterKeys.has(key)) return `top-level key "${key}" was lost`;
    }
  }

  const hooks = (parsed as { hooks?: Record<string, unknown> }).hooks;
  const landed = (event: string, command: string): boolean => {
    const groups = hooks?.[event];
    return (
      Array.isArray(groups) &&
      (groups as HookGroup[]).some(
        (h) => Array.isArray(h?.hooks) && h.hooks.some((x) => x?.command === command)
      )
    );
  };
  if (!landed("PreToolUse", hookCommand)) return "the claudegate hook entry is missing";
  if (auditCommand !== undefined) {
    for (const event of AUDIT_EVENTS) {
      if (!landed(event, auditCommand)) return `the claudegate ${event} audit entry is missing`;
    }
  }

  return null;
}

export interface HookStatus {
  scriptInstalled: boolean;
  registered: boolean;
  upToDate: boolean;
}

export type HookHealth = "ok" | "not-installed" | "not-registered" | "no-python" | "stale" | "trust-invalidated";

export interface VerifyCheck { label: string; ok: boolean; detail?: string; }

// Map install status + the runtime trust-invalidation signal to one health
// state. Install problems win (a missing hook can't be "trust-invalidated");
// then registration; then a missing interpreter; then a mid-session settings.json change; then staleness.
export function hookHealthFrom(status: HookStatus, trustInvalidated: boolean, pythonMissing = false): HookHealth {
  if (!status.scriptInstalled) return "not-installed";
  if (!status.registered) return "not-registered";
  if (pythonMissing) return "no-python"; // registered, but every call fails
  if (trustInvalidated) return "trust-invalidated";
  if (!status.upToDate) return "stale";
  return "ok";
}

export function buildVerifyReport(checks: VerifyCheck[]): { ok: boolean; lines: string[] } {
  const lines = checks.map((c) => (c.ok ? `✓ ${c.label}` : `✗ ${c.label}${c.detail ? ` — ${c.detail}` : ""}`));
  return { ok: checks.every((c) => c.ok), lines };
}

const HOOK_SYNC_NOTIFIED_KEY = "claudegate.hookSyncNotifiedForHash";
const HOOK_SETTINGS_WARNED_KEY = "claudegate.hookSettingsWarned";

/** The interpreter a wrapper falls back to when no probe has found one:
 *  `python` on Windows (python3 there is usually the Store stub), else `python3`. */
export function defaultPythonCommand(platform: string = process.platform): string {
  return platform === "win32" ? "python" : "python3";
}

/** Interpreters to try, best first. On Windows `py -3` comes last: a python.org
 *  install without "Add python.exe to PATH" has only that launcher, while
 *  `python`/`python3` are then the Microsoft Store stubs, which exit non-zero. */
export function pythonCandidates(platform: string = process.platform): string[] {
  return platform === "win32" ? ["python", "python3", "py -3"] : ["python3"];
}

export class HookInstaller {
  private readonly isWindows = process.platform === "win32";
  private pythonCmd = defaultPythonCommand();
  // Whether pythonCmd came from a probe rather than the default.
  private pythonProbed = false;

  // Health-signal state: last settings.json content the extension has seen
  // (baseline + our own writes), and whether we've already warned this session.
  private lastKnownSettingsRaw: string | null = null;
  private trustWarningShown = false;
  private trustInvalidated = false;
  // Bounded attempts: the automatic settings write is tried at most once per
  // extension activation and stays latched off afterwards, so a failure can
  // never be retried on every window focus. setup() bypasses this latch.
  private settingsAutoWriteLatched = false;
  // Set when a hook sync found no Python. The sync then does nothing more for
  // the rest of the activation, so its error pop-up shows at most once rather
  // than on every window focus. setup() (an explicit action) clears it.
  private pythonMissingLatched = false;
  // The last probe found no Python, so the registered hook cannot run.
  private pythonMissing = false;
  private pythonWarned = false;
  private readonly _onHealthChange = new vscode.EventEmitter<HookHealth>();
  readonly onHealthChange = this._onHealthChange.event;

  private readonly claudegateDir     = path.join(os.homedir(), ".claudegate");
  private readonly hookPyDest        = path.join(os.homedir(), ".claudegate", "hook.py");
  private readonly hookShDest        = path.join(os.homedir(), ".claudegate", "hook.sh");
  private readonly hookBatDest       = path.join(os.homedir(), ".claudegate", "hook.bat");
  private readonly auditPyDest       = path.join(os.homedir(), ".claudegate", "audit.py");
  private readonly auditShDest       = path.join(os.homedir(), ".claudegate", "audit.sh");
  private readonly auditBatDest      = path.join(os.homedir(), ".claudegate", "audit.bat");
  private readonly claudeSettingsPath = path.join(os.homedir(), ".claude", "settings.json");
  private readonly hookLogSentinel = path.join(this.claudegateDir, "hooklog.enabled");

  private get hookWrapperDest(): string {
    return this.isWindows ? this.hookBatDest : this.hookShDest;
  }

  private get auditWrapperDest(): string {
    return this.isWindows ? this.auditBatDest : this.auditShDest;
  }

  /**
   * The commands settings.json should carry, given its current text. On POSIX
   * the wrapper path; on Windows the launcher, which names an interpreter. Until
   * Python has been probed in this activation, whichever interpreter is already
   * registered stands — otherwise a `python3` install would be "repaired" to
   * the default `python` on every activation.
   */
  private commandsFor(raw: string): { hook: string; audit: string } {
    if (!this.isWindows) return { hook: this.hookWrapperDest, audit: this.auditWrapperDest };
    let py = this.pythonCmd;
    if (!this.pythonProbed) {
      const current = registeredCaptureCommand(raw);
      py = pythonCandidates("win32").find((c) => windowsLauncher(c, "hook.py") === current) ?? py;
    }
    return { hook: windowsLauncher(py, "hook.py"), audit: windowsLauncher(py, "audit.py") };
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel
  ) {}

  async setup(): Promise<void> {
    try {
      this.probePython();
      fs.mkdirSync(this.claudegateDir, { recursive: true });
      persistWorkspaceRoots();

      this.installHookPy();
      this.installHookWrapper();
      const settingsChanged = this.registerHookInSettings();

      this.trustInvalidated = false;
      this.trustWarningShown = false;
      this.pythonMissingLatched = false;
      this.fireHealth();

      this.log.appendLine(
        `[INFO] Hook installed successfully.${settingsChanged ? "" : " (settings.json unchanged)"}`
      );
      const message = settingsChanged
        ? "Claude Gate: Hook installed. Current Claude Code picks the registration up immediately, including sessions " +
          "that are already running; on older versions, restart a session if its edits don't appear."
        : "Claude Gate: Hook already registered — no changes made. Running Claude Code sessions keep tracking.";
      const action = await vscode.window.showInformationMessage(message, "Verify Setup");
      if (action === "Verify Setup") this.verify();
    } catch (err) {
      this.fireHealth();
      this.log.appendLine(`[ERROR] Setup failed: ${(err as Error).message}`);
      vscode.window.showErrorMessage(
        `Claude Gate setup failed: ${(err as Error).message}`
      );
    }
  }

  // Protected so tests can simulate a machine without Python.
  protected ensurePythonAvailable(): void {
    for (const cmd of pythonCandidates()) {
      if (!this.runsPython(cmd)) continue;
      this.pythonCmd = cmd;
      this.pythonProbed = true;
      return;
    }
    throw new Error(
      "Python 3 is required but not found. Install it from https://python.org" +
        (this.isWindows ? ' (tick "Add python.exe to PATH"), restart VS Code,' : "") + " and try again."
    );
  }

  /** Whether `cmd` is a Python 3 that really runs. `-I` is what the launcher
   *  uses, and Python 2 rejects it. Protected so tests can fake a machine. */
  protected runsPython(cmd: string): boolean {
    try {
      child_process.execSync(`${cmd} -I -c "import runpy"`, {
        stdio: "ignore",
        timeout: 15000,
        // Only look: the Python install manager's `py` would otherwise
        // download a runtime when it has none.
        env: { ...process.env, PYTHON_MANAGER_AUTOMATIC_INSTALL: "false" },
      });
      return true;
    } catch {
      return false;
    }
  }

  // ensurePythonAvailable, remembering the outcome for the health state.
  private probePython(): void {
    try {
      this.ensurePythonAvailable();
      this.pythonMissing = false;
    } catch (err) {
      this.pythonMissing = true;
      throw err;
    }
  }

  /**
   * Once per activation, on Windows: does the interpreter the registration
   * names still run? The launcher carries its name, so a registration can look
   * right while every call prints "Python was not found" (the Store stub) and
   * captures nothing. A working one is kept; otherwise the probe picks another,
   * which syncSettingsIfNeeded() then registers. Windows only: on a Mac without
   * the developer tools, running `python3` pops up an install dialog.
   */
  checkPython(): void {
    if (!this.isWindows || this.pythonProbed || this.pythonMissing) return;
    const current = registeredCaptureCommand(this.readSettingsRaw());
    if (current === null) return; // not registered: Setup Hook will probe
    const named = pythonCandidates().find((c) => windowsLauncher(c, "hook.py") === current);
    if (named && this.runsPython(named)) {
      this.pythonCmd = named;
      this.pythonProbed = true;
      return;
    }
    try {
      this.probePython();
    } catch (err) {
      this.log.appendLine(`[WARN] ${(err as Error).message}`);
      this.fireHealth();
      this.warnPythonMissing();
    }
  }

  // At most once per activation; the status chip keeps saying it afterwards.
  private warnPythonMissing(): void {
    if (this.pythonWarned) return;
    this.pythonWarned = true;
    const shown = vscode.window.showErrorMessage(
      "Claude Gate: Python 3 was not found, so Claude's changes are NOT being captured. Install Python 3" +
        (this.isWindows ? ' (tick "Add python.exe to PATH")' : "") +
        ", then restart VS Code and Claude Code.",
      "Get Python"
    );
    void Promise.resolve(shown).then((choice) => {
      if (choice === "Get Python") void vscode.env.openExternal(vscode.Uri.parse("https://www.python.org/downloads/"));
    });
  }

  private hashFile(filePath: string): string {
    const data = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(data).digest("hex");
  }

  private bundledHookSourcePath(): string {
    return path.join(this.context.extensionPath, "hooks", "hook.py");
  }

  private bundledHookHash(): string {
    return this.hashFile(this.bundledHookSourcePath());
  }

  private installedHookHash(): string | null {
    if (!fs.existsSync(this.hookPyDest)) return null;
    return this.hashFile(this.hookPyDest);
  }

  private bundledAuditSourcePath(): string {
    return path.join(this.context.extensionPath, "hooks", "audit.py");
  }

  /**
   * True when the installed audit.py differs from the bundled one (or is
   * missing). A bundle without audit.py — never a shipped build, but possible
   * in a test fixture or a hand-trimmed install — has nothing to sync, so it
   * reports false rather than looping on every focus.
   */
  private auditNeedsSync(): boolean {
    // A missing wrapper is stale too: settings only gain the audit entries once
    // it exists (registerHookInSettings), so it must be healed, not waited on.
    if (!fs.existsSync(this.auditWrapperDest)) return true;
    const source = this.bundledAuditSourcePath();
    if (!fs.existsSync(source)) return false;
    if (!fs.existsSync(this.auditPyDest)) return true;
    return this.hashFile(source) !== this.hashFile(this.auditPyDest);
  }

  async syncHookIfNeeded(): Promise<HookSyncAction> {
    if (this.pythonMissingLatched) return "none";
    const source = this.bundledHookSourcePath();
    if (!fs.existsSync(source)) {
      this.log.appendLine("[ERROR] Bundled hook.py not found; cannot sync.");
      return "none";
    }

    let bundledHash: string;
    try {
      bundledHash = this.bundledHookHash();
    } catch (err) {
      this.log.appendLine(
        `[ERROR] Cannot hash bundled hook: ${(err as Error).message}`
      );
      return "none";
    }

    const installedHash = this.installedHookHash();
    let auditStale = false;
    try {
      auditStale = this.auditNeedsSync();
    } catch (err) {
      this.log.appendLine(`[WARN] Cannot hash audit hook: ${(err as Error).message}`);
    }
    if (installedHash === bundledHash && !auditStale) return "none";

    fs.mkdirSync(this.claudegateDir, { recursive: true });

    try {
      this.probePython();
      this.installHookPy();
      this.installHookWrapper();
    } catch (err) {
      this.installHookPy();
      // Write the audit wrapper with the default python command, as hook.sh was
      // written before; its `audit.py exists` guard keeps it harmless. Without
      // it a missing wrapper stays stale and this path re-runs on every focus.
      try {
        this.installAuditWrapper();
      } catch (wrapErr) {
        this.log.appendLine(`[WARN] Hook sync: audit wrapper: ${(wrapErr as Error).message}`);
      }
      this.pythonMissingLatched = true;
      this.log.appendLine(`[WARN] Hook sync: ${(err as Error).message}`);
      this.fireHealth();
      this.warnPythonMissing();
      return installedHash === null ? "installed" : "updated";
    }

    const action: HookSyncAction =
      installedHash === null ? "installed" : "updated";
    this.log.appendLine(
      `[INFO] Hook sync: ${action} (hash ${bundledHash.slice(0, 12)}…)`
    );

    // A sync moves health (typically stale/not-installed → ok), so subscribers
    // must be told or the status chip keeps showing a warning we already fixed.
    // Every other state transition fires this; this path did not. Harmless today
    // because the hash check and install run synchronously before the first
    // render, but any `await` added above this line would strand the chip.
    this.fireHealth();

    if (action === "updated") {
      const notified = this.context.globalState.get<string>(
        HOOK_SYNC_NOTIFIED_KEY
      );
      if (notified !== bundledHash) {
        const version = this.context.extension.packageJSON.version as string;
        const choice = await vscode.window.showInformationMessage(
          `Claude Gate: Hook script updated to match extension v${version}.`,
          "Verify Setup"
        );
        await this.context.globalState.update(
          HOOK_SYNC_NOTIFIED_KEY,
          bundledHash
        );
        if (choice === "Verify Setup") this.verify();
      }
    }

    return action;
  }

  warnIfHookNotRegisteredInSettings(): void {
    if (!fs.existsSync(this.hookPyDest)) return;
    if (this.context.globalState.get(HOOK_SETTINGS_WARNED_KEY)) return;

    let raw = "";
    try {
      raw = fs.readFileSync(this.claudeSettingsPath, "utf-8");
    } catch {
      return;
    }

    if (isCaptureRegistered(raw)) return;

    void this.context.globalState.update(HOOK_SETTINGS_WARNED_KEY, true);
    void vscode.window
      .showWarningMessage(
        "Claude Gate: Hook script is installed but not registered in ~/.claude/settings.json. Terminal Claude won't be tracked until you run Setup Hook.",
        "Setup Hook"
      )
      .then((action) => {
        if (action === "Setup Hook") void this.setup();
      });
  }

  // Snapshot of hook install/registration state for the Settings panel.
  // Fails safe (false) on any read error rather than throwing.
  getStatus(): HookStatus {
    const scriptInstalled = fs.existsSync(this.hookPyDest);

    let registered = false;
    try {
      registered = isCaptureRegistered(fs.readFileSync(this.claudeSettingsPath, "utf-8"));
    } catch {
      registered = false;
    }

    let upToDate = false;
    if (scriptInstalled) {
      try {
        upToDate = this.installedHookHash() === this.bundledHookHash() && !this.auditNeedsSync();
      } catch {
        upToDate = false;
      }
    }

    return { scriptInstalled, registered, upToDate };
  }

  getHealth(): HookHealth {
    return hookHealthFrom(this.getStatus(), this.trustInvalidated, this.pythonMissing);
  }

  /**
   * Re-evaluate health and notify subscribers. Health is otherwise only computed
   * at activation and on the specific events that mutate it, so a change made
   * outside this window — hook.py deleted, the settings entry hand-edited away —
   * would leave the status chip asserting a state that is no longer true. Cheap:
   * two file hashes and one read.
   */
  refreshHealth(): void {
    this.fireHealth();
  }

  private fireHealth(): void {
    this._onHealthChange.fire(this.getHealth());
  }

  hookLogPath(): string {
    return path.join(this.claudegateDir, "hook.log");
  }

  // The hook reads this sentinel (not VS Code config) to decide whether to log.
  setHookLogEnabled(enabled: boolean): void {
    try {
      if (enabled) {
        fs.mkdirSync(this.claudegateDir, { recursive: true });
        fs.writeFileSync(this.hookLogSentinel, "", "utf-8");
      } else {
        fs.rmSync(this.hookLogSentinel, { force: true });
      }
    } catch (err) {
      this.log.appendLine(`[WARN] could not toggle hook log: ${(err as Error).message}`);
    }
  }

  // Copies hook.py and, beside it, audit.py. Both are always copied together so
  // one hash mismatch heals both; audit.py is skipped only when the bundle has
  // none (the audit wrapper then exits 0 rather than erroring on every call).
  private installHookPy(): void {
    const sourcePath = this.bundledHookSourcePath();
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`hook.py not found at ${sourcePath}. Reinstall the extension.`);
    }
    fs.mkdirSync(this.claudegateDir, { recursive: true });
    fs.copyFileSync(sourcePath, this.hookPyDest);
    const auditSource = this.bundledAuditSourcePath();
    if (fs.existsSync(auditSource)) {
      fs.copyFileSync(auditSource, this.auditPyDest);
    } else {
      this.log.appendLine(`[WARN] audit.py not found at ${auditSource}; capture audit disabled.`);
    }
  }

  private installHookWrapper(): void {
    if (this.isWindows) {
      // .bat wrapper — uses the python executable found during setup and the
      // absolute path to hook.py so the script works regardless of cwd. The
      // command is not quoted: `"py -3"` would name one file.
      const bat = `@echo off\n${this.pythonCmd} "${this.hookPyDest}"\n`;
      fs.writeFileSync(this.hookBatDest, bat, "utf-8");
    } else {
      const sh = `#!/usr/bin/env bash\n${this.pythonCmd} "$HOME/.claudegate/hook.py"\n`;
      fs.writeFileSync(this.hookShDest, sh, "utf-8");
      fs.chmodSync(this.hookShDest, 0o755);
    }
    this.installAuditWrapper();
  }

  // The audit wrapper exits 0 when audit.py is absent: `python` on a missing
  // file exits 2, and a PostToolUse hook exiting 2 feeds its stderr to Claude
  // after every Bash call.
  private installAuditWrapper(): void {
    if (this.isWindows) {
      const auditBat =
        `@echo off\nif not exist "${this.auditPyDest}" exit /b 0\n` +
        `${this.pythonCmd} "${this.auditPyDest}"\n`;
      fs.writeFileSync(this.auditBatDest, auditBat, "utf-8");
    } else {
      const auditSh =
        `#!/usr/bin/env bash\n[ -f "$HOME/.claudegate/audit.py" ] || exit 0\n` +
        `${this.pythonCmd} "$HOME/.claudegate/audit.py"\n`;
      fs.writeFileSync(this.auditShDest, auditSh, "utf-8");
      fs.chmodSync(this.auditShDest, 0o755);
    }
  }

  /**
   * Registers (or repairs) the hook in ~/.claude/settings.json. Returns true
   * only when the file was actually written — a no-op (entry already correct)
   * returns false so callers skip the notice and so we never rewrite the user's
   * config, or churn backups, for nothing.
   *
   * This file holds the user's ENTIRE Claude Code config — model, permissions,
   * enabledPlugins, marketplaces, and other tools' hooks. Every write therefore
   * runs the guarded protocol:
   *
   *   1. Only ENOENT counts as "fresh install". Any other read error (EACCES,
   *      EMFILE, EISDIR, EBUSY/EPERM on Windows while Claude Code writes the
   *      file concurrently) aborts — writing on a failed read would have
   *      replaced the whole config with a bare hook stub.
   *   2. A timestamped backup is taken first, and a backup failure aborts the
   *      write: writing with no recoverable copy is the dangerous case.
   *   3. The write targets the realpath, so a dotfiles-symlinked config keeps
   *      its symlink instead of being replaced by a regular file.
   *   4. The result is re-read and verified; anything wrong restores the backup.
   *
   * Public because it is the seam Phase 2's automatic write reuses. setup() —
   * an explicit user action — calls it directly and stays retryable;
   * `syncSettingsIfNeeded()` wraps it in the once-per-activation latch.
   */
  registerHookInSettings(): boolean {
    const claudeDir = path.dirname(this.claudeSettingsPath);
    fs.mkdirSync(claudeDir, { recursive: true });

    // Only ENOENT means "no config yet". Everything else means "there is a
    // config and we could not read it" — the one case where writing destroys it.
    // Note the post-write verification cannot save us here: with no baseline to
    // compare against, a stub written over a real config verifies clean. Aborting
    // on the read is the only defence.
    let raw: string | null;
    try {
      raw = this.readSettingsFileSync();
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        this.log.appendLine(
          `[ERROR] could not read ${this.claudeSettingsPath} (${e.code ?? "unknown"}: ${e.message}); ` +
            "refusing to write — your Claude configuration is untouched."
        );
        vscode.window.showErrorMessage(
          "Claude Gate: ~/.claude/settings.json exists but could not be read, so the hook was NOT " +
            "installed — your configuration was left untouched. Check the file's permissions, then run Setup Hook again."
        );
        return false;
      }
      raw = null; // genuinely absent → safe to create
    }

    // A Windows registration that is not the launcher yet is about to name an
    // interpreter, so find out which one works. Failing to is not fatal here:
    // the default stands, as it does for the wrappers.
    if (this.isWindows && !this.pythonProbed && registeredCaptureCommand(raw ?? "") !== this.commandsFor(raw ?? "").hook) {
      try { this.probePython(); } catch { this.warnPythonMissing(); /* keep the default */ }
    }
    const commands = this.commandsFor(raw ?? "");
    // Register the audit hook only once its wrapper exists: an entry pointing
    // at a missing audit.sh would fail on every Bash call.
    const auditCommand = fs.existsSync(this.auditWrapperDest) ? commands.audit : undefined;
    const { content, changed, parseError, shapeError } = computeSettingsPatch(raw ?? "", commands.hook, auditCommand);
    if (shapeError) {
      this.log.appendLine(
        `[ERROR] ${this.claudeSettingsPath} has a hooks entry that is not the expected shape ` +
          "(hooks must be an object, each event an array); refusing to overwrite it (your config is untouched)."
      );
      vscode.window.showErrorMessage(
        "Claude Gate: settings.json has a hooks entry ClaudeGate doesn't understand, so the hook was NOT installed — " +
          "your configuration was left untouched. Fix the hooks block, then run Setup Hook again."
      );
      return false;
    }
    if (parseError) {
      this.log.appendLine(
        `[ERROR] ${this.claudeSettingsPath} is not valid JSON; refusing to overwrite it (your config is untouched).`
      );
      vscode.window.showErrorMessage(
        "Claude Gate: your ~/.claude/settings.json is not valid JSON, so the hook was NOT installed — " +
        "your configuration was left untouched. Fix the JSON, then run Setup Hook again."
      );
      return false;
    }
    if (!changed) return false;

    return this.writeSettingsGuarded(raw, content, commands.hook, auditCommand);
  }

  // The single read that decides fresh-install vs abort. Protected so tests can
  // inject the errno cases (EACCES, EMFILE, EBUSY/EPERM on Windows) that cannot
  // be provoked portably — chmod 000 proves nothing when running as root.
  protected readSettingsFileSync(): string {
    return fs.readFileSync(this.claudeSettingsPath, "utf-8");
  }

  /**
   * Bounded automatic variant: at most one settings write attempt per extension
   * activation, latching off afterwards so a focus-driven caller can never turn
   * a transient failure into a loop of rewrites. setup() deliberately does NOT
   * go through here — an explicit user action must always be retryable.
   *
   * REPAIR ONLY. If ~/.claude/settings.json carries no claudegate entry at all,
   * this does nothing: a first-time install stays the explicit Setup Hook
   * action, so we never register ourselves into a configuration the user never
   * opted into. It exists for the case Setup Hook cannot reach — an existing
   * registration whose matcher or wrapper path has since gone stale (the
   * widened matcher is exactly that), which no user action would ever suggest
   * re-running Setup Hook for.
   */
  syncSettingsIfNeeded(): boolean {
    if (this.settingsAutoWriteLatched) return false;
    this.settingsAutoWriteLatched = true;
    if (!this.getStatus().registered) return false;
    return this.registerHookInSettings();
  }

  /**
   * Back up → write → verify → restore-on-failure. `previousRaw` is null when
   * the file was genuinely absent (nothing to back up, nothing to preserve).
   */
  private writeSettingsGuarded(previousRaw: string | null, content: string, hookCommand: string, auditCommand?: string): boolean {
    // Resolve symlinks so the temp+rename lands on the real file (keeping the
    // symlink intact) and stays on one filesystem. Falls back to the literal
    // path when realpath fails — notably when the file does not exist yet.
    let target = this.claudeSettingsPath;
    try {
      target = fs.realpathSync(this.claudeSettingsPath);
    } catch {
      /* absent or unresolvable → write the literal path */
    }

    let backupPath: string | null = null;
    if (previousRaw !== null) {
      backupPath = this.backupSettings();
      if (!backupPath) {
        this.log.appendLine(
          "[ERROR] could not back up ~/.claude/settings.json; refusing to write without a recoverable copy."
        );
        vscode.window.showErrorMessage(
          "Claude Gate: could not back up ~/.claude/settings.json, so the hook was NOT installed — " +
            "your configuration was left untouched."
        );
        return false;
      }
    }

    try {
      this.writeFileAtomic(target, content);
    } catch (err) {
      this.log.appendLine(`[ERROR] failed to write settings.json: ${(err as Error).message}`);
      if (backupPath) this.restoreSettingsBackup(backupPath, target);
      return false;
    }

    let after = "";
    try {
      after = fs.readFileSync(target, "utf-8");
    } catch (err) {
      after = ""; // unreadable → fails verification below, which restores
      this.log.appendLine(`[WARN] could not re-read settings.json after write: ${(err as Error).message}`);
    }
    const problem = verifySettingsContent(after, previousRaw ?? "", hookCommand, auditCommand);
    if (problem) {
      this.log.appendLine(`[ERROR] settings.json failed verification after write: ${problem}.`);
      if (backupPath && this.restoreSettingsBackup(backupPath, target)) {
        this.log.appendLine(`[INFO] restored ~/.claude/settings.json from ${backupPath}.`);
      }
      vscode.window.showErrorMessage(
        "Claude Gate: the update to ~/.claude/settings.json did not verify, so it was rolled back from a backup. " +
          "The hook was not installed."
      );
      return false;
    }

    // Record our own write so the trust-invalidation watcher doesn't flag it
    // (setup() shows its own restart notice when it actually writes).
    this.lastKnownSettingsRaw = content;
    return true;
  }

  /**
   * Copy the current settings.json to a timestamped backup, then prune to the
   * newest SETTINGS_BACKUP_RETENTION. Returns the backup path, or null if the
   * copy failed (the caller must then abort the write).
   *
   * Timestamped rather than a single fixed path: a fixed `.claudegate.bak` is
   * overwritten by the next write, so one bad write followed by another
   * destroys the only good copy. Backups sit beside the *literal* path, in
   * ~/.claude, so a dotfiles-symlinked config doesn't accumulate .bak files
   * inside the user's repo.
   *
   * Protected so tests can inject a backup failure (a full or read-only
   * ~/.claude), which must abort the write rather than proceed unprotected.
   */
  protected backupSettings(): string | null {
    const stamp = new Date().toISOString().replace(/:/g, "-");
    let backupPath = `${this.claudeSettingsPath}.claudegate-${stamp}.bak`;
    // Two writes inside one millisecond would otherwise reuse the name. "_" sorts
    // after "." so the suffixed copy still sorts as the newer one.
    for (let n = 1; fs.existsSync(backupPath); n++) {
      backupPath = `${this.claudeSettingsPath}.claudegate-${stamp}_${n}.bak`;
    }

    try {
      fs.copyFileSync(this.claudeSettingsPath, backupPath);
    } catch (err) {
      this.log.appendLine(`[WARN] could not back up settings.json: ${(err as Error).message}`);
      return null;
    }

    try {
      const dir = path.dirname(this.claudeSettingsPath);
      for (const name of backupsToPrune(fs.readdirSync(dir), path.basename(this.claudeSettingsPath))) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* keep going */ }
      }
    } catch (err) {
      this.log.appendLine(`[WARN] could not prune settings.json backups: ${(err as Error).message}`);
    }

    return backupPath;
  }

  private restoreSettingsBackup(backupPath: string, target: string): boolean {
    try {
      // copyFileSync (not rename) so a symlinked target keeps its inode.
      fs.copyFileSync(backupPath, target);
      return true;
    } catch (err) {
      this.log.appendLine(
        `[ERROR] could not restore settings.json from ${backupPath}: ${(err as Error).message}. ` +
          "Your previous configuration is still in that backup file."
      );
      return false;
    }
  }

  // Write via a temp file + rename so an interrupted write can't leave a
  // truncated/corrupt settings.json. `filePath` must already be realpath-resolved
  // by the caller: renaming onto a symlink replaces the link with a regular file.
  // Protected so tests can simulate a write that lands wrong content.
  protected writeFileAtomic(filePath: string, content: string): void {
    const tmp = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, content, "utf-8");
      // Preserve the existing file's mode — rename would otherwise hand the
      // user a fresh 0644 file where they had tightened permissions.
      try { fs.chmodSync(tmp, fs.statSync(filePath).mode & 0o777); } catch { /* new file → default mode */ }
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }

  private readSettingsRaw(): string {
    try {
      return fs.readFileSync(this.claudeSettingsPath, "utf-8");
    } catch {
      return "";
    }
  }

  /**
   * Health signal: watch ~/.claude/settings.json and note once if the hooks
   * block changes out from under the running extension while the claudegate
   * hook is still registered.
   *
   * Historically this warned that every already-open Claude Code session had
   * gone silent until restarted. That is NOT true of current Claude Code
   * (measured on 2.1.227): it holds an inotify watch on the settings files and
   * re-reads hook config when they change, so a mid-session edit takes effect
   * immediately and existing hooks keep firing. The mechanism is retained
   * because older versions did snapshot hook config at session start — but the
   * message is now a heads-up, not an outage report.
   *
   * It judges the CAPTURE registration only (PreToolUse).
   * The audit entries are a measurement aid: a removed or edited audit entry is
   * classified benign and raises no capture warning; the activation repair
   * restores it.
   *
   * Returns a Disposable that stops watching; register it on context.subscriptions.
   */
  watchSettingsForTrustInvalidation(): vscode.Disposable {
    this.lastKnownSettingsRaw = this.readSettingsRaw();

    const onChange = (): void => {
      const current = this.readSettingsRaw();
      // fs.watchFile fires on any stat change, including a byte-identical
      // rewrite (a formatter/tool re-saving the same content bumps mtime). That
      // is NOT a real change: bail before touching state, so it can't falsely
      // clear an active trust-invalidation (which would drop the persistent
      // status-bar warning while running sessions are still untrusted).
      if (current === this.lastKnownSettingsRaw) return;
      const kind = classifySettingsChange(this.lastKnownSettingsRaw ?? "", current, this.commandsFor(current).hook);
      this.lastKnownSettingsRaw = current;

      if (kind === "benign") {
        // Our registration is untouched (an unrelated field, or another tool's
        // hooks) or was edited back to exactly what we would write. Don't warn —
        // and if an earlier change had raised the warning, the registration is
        // correct again, so clear it. A warning that only Setup Hook or a window
        // reload could dismiss outlived the problem it described.
        if (this.trustInvalidated && isRegistrationCorrect(current, this.commandsFor(current).hook)) {
          this.trustInvalidated = false;
          this.trustWarningShown = false;
          this.fireHealth();
        }
        return;
      }

      if (kind === "unregistered") {
        // The hooks block changed and the claudegate entry is gone — an
        // uninstall (handled by the not-registered health state), not a
        // mid-session edit. Clear so a future invalidation re-warns.
        // (Genuine recovery from invalidation is via Setup Hook.)
        this.trustInvalidated = false;
        this.trustWarningShown = false;
        this.fireHealth();
        return;
      }

      this.trustInvalidated = true;
      this.fireHealth();
      if (this.trustWarningShown) return;
      this.trustWarningShown = true;
      this.log.appendLine(
        "[INFO] ~/.claude/settings.json hooks block changed while running; current Claude Code re-reads it, " +
          "older versions may need a session restart."
      );
      void vscode.window
        .showWarningMessage(
          "Claude Gate: the hook configuration in ~/.claude/settings.json changed. Current Claude Code re-reads it " +
            "immediately, so capture should continue; on older versions, restarting a Claude Code session picks up the change.",
          "Verify Setup"
        )
        .then((action) => {
          if (action === "Verify Setup") this.verify();
        });
    };

    try {
      fs.watchFile(this.claudeSettingsPath, { interval: 3000 }, onChange);
    } catch (err) {
      this.log.appendLine(
        `[WARN] Could not watch settings.json for trust invalidation: ${(err as Error).message}`
      );
    }

    return new vscode.Disposable(() => {
      try {
        fs.unwatchFile(this.claudeSettingsPath, onChange);
      } catch {
        /* nothing to detach */
      }
    });
  }

  verify(): void {
    const checks: VerifyCheck[] = [];
    const scriptOk = fs.existsSync(this.hookPyDest);
    checks.push({ label: "hook.py installed", ok: scriptOk,
      detail: scriptOk ? undefined : "run Setup Hook" });
    const wrapperOk = fs.existsSync(this.hookWrapperDest);
    checks.push({ label: `hook.${this.isWindows ? "bat" : "sh"} installed`, ok: wrapperOk,
      detail: wrapperOk ? undefined : "run Setup Hook" });
    // The capture audit (PostToolUse) runs from its own pair of files; either
    // missing means audit lines silently stop while capture carries on.
    const auditPyOk = fs.existsSync(this.auditPyDest);
    checks.push({ label: "audit.py installed", ok: auditPyOk,
      detail: auditPyOk ? undefined : "run Setup Hook" });
    const auditWrapperOk = fs.existsSync(this.auditWrapperDest);
    checks.push({ label: `audit.${this.isWindows ? "bat" : "sh"} installed`, ok: auditWrapperOk,
      detail: auditWrapperOk ? undefined : "run Setup Hook" });

    if (scriptOk) {
      // Run the command settings.json registers, in the shell Claude Code uses.
      // Running hook.py directly stayed green while the registered command
      // failed on every edit (issue #2). Unregistered → the script itself.
      //
      // Smoke-test the hook against a throwaway cwd that matches no workspace
      // root, then delete the session file it creates so verification doesn't
      // pollute ~/.claudegate/sessions.
      let runOk = true; let runDetail: string | undefined;
      let runner = this.pythonCmd;
      const [python, ...pythonArgs] = this.pythonCmd.split(" ");
      const probeDir = path.join(os.tmpdir(), `claudegate-verify-${crypto.randomBytes(4).toString("hex")}`);
      try {
        const command = registeredCaptureCommand(this.readSettingsRaw());
        const shell = hookShell();
        if (command) runner = shell.name;
        const [file, args] = command
          ? [shell.file, [...shell.args, command]]
          : [python, [...pythonArgs, this.hookPyDest]];
        child_process.execFileSync(file, args, {
          timeout: 30000,
          input: JSON.stringify({ tool_name: "Write", cwd: probeDir, tool_input: { file_path: "test.txt" } }),
          stdio: ["pipe", "ignore", "pipe"],
        });
      } catch (err) {
        runOk = false;
        const d = (err as { stderr?: Buffer }).stderr?.toString().trim();
        runDetail = `fails in ${runner}${d ? `: ${d.split("\n").pop()}` : ""}`;
      } finally {
        // Mirror hook.py's hashing (normcase + abspath, lower-case on Windows).
        const resolved = path.resolve(probeDir);
        const normalized = this.isWindows ? resolved.toLowerCase() : resolved;
        const hash = crypto.createHash("md5").update(normalized).digest("hex");
        try { fs.unlinkSync(path.join(this.claudegateDir, "sessions", `${hash}.json`)); } catch { /* nothing to clean up */ }
      }
      checks.push({ label: "hook runs", ok: runOk, detail: runDetail });
    }

    let registered = false;
    try { registered = isCaptureRegistered(fs.readFileSync(this.claudeSettingsPath, "utf-8")); }
    catch { /* unreadable/missing → not registered */ }
    checks.push({ label: "registered in ~/.claude/settings.json", ok: registered,
      detail: registered ? undefined : "run Setup Hook" });

    const report = buildVerifyReport(checks);
    this.fireHealth();
    const body = report.lines.join("\n");
    const actions = report.ok ? [] : ["Setup Hook"];
    if (fs.existsSync(this.hookLogSentinel)) actions.push("Open Hook Log");
    const show = report.ok ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    void show(`Claude Gate — hook check:\n${body}`, { modal: false }, ...actions).then((a) => {
      if (a === "Setup Hook") void this.setup();
      else if (a === "Open Hook Log") void vscode.commands.executeCommand("claudegate.openHookLog");
    });
  }
}
