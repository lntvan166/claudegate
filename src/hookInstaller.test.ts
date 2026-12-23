import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  computeSettingsPatch,
  shouldWarnTrustInvalidation,
  classifySettingsChange,
  isRegistrationCorrect,
  isCaptureRegistered,
  hookHealthFrom,
  buildVerifyReport,
  backupsToPrune,
  verifySettingsContent,
  SETTINGS_BACKUP_RETENTION,
  PRE_TOOL_MATCHER,
  POST_TOOL_MATCHER,
  AUDIT_EVENTS,
  AUDIT_COMMAND_SHAPE,
  HookInstaller,
  registeredCaptureCommand,
  windowsLauncher,
  defaultPythonCommand,
} from "./hookInstaller";

const CMD = "/home/me/.claudegate/hook.sh";
const OLD_MATCHER = "^(Write|Edit|MultiEdit)$"; // pre-Bash-capture installs
const ENTRY = {
  matcher: PRE_TOOL_MATCHER,
  hooks: [{ type: "command", command: CMD }],
};

// The registration write must be idempotent: settings.json is the user's whole
// Claude config, every write costs a backup and a rewrite of bytes we do not
// own, and older Claude Code versions dropped hook trust for running sessions
// on any change. See docs/2026-07-06-hook-not-firing-in-running-session-bug.md.

// 1. Empty/absent settings → install, changed.
{
  const { content, changed } = computeSettingsPatch("", CMD);
  assert.equal(changed, true, "empty settings must be written");
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.hooks.PreToolUse[0], ENTRY, "entry installed");
  assert.equal(parsed.hooks.PreToolUse[0].matcher, PRE_TOOL_MATCHER, "a fresh install uses the current matcher");
  assert.ok(PRE_TOOL_MATCHER.includes("Bash"), "…which selects Bash, so shell writes reach the hook");
  console.log("ok - installs into empty settings with the current matcher");
}

// 2. Already-registered, byte-identical → NO write (the bug: this used to rewrite).
{
  const first = computeSettingsPatch("", CMD).content;
  const { content, changed } = computeSettingsPatch(first, CMD);
  assert.equal(changed, false, "byte-identical settings must NOT be rewritten");
  assert.equal(content, first, "content unchanged when already installed");
  console.log("ok - idempotent when already registered");
}

// 3. Foreign hooks present but no claudegate → append, changed, foreign preserved.
{
  const foreign = JSON.stringify(
    { hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "/other/tool.sh" }] }] } },
    null,
    2
  );
  const { content, changed } = computeSettingsPatch(foreign, CMD);
  assert.equal(changed, true, "must append when claudegate not present");
  const parsed = JSON.parse(content);
  assert.equal(parsed.hooks.PreToolUse.length, 2, "foreign hook preserved");
  assert.ok(
    parsed.hooks.PreToolUse.some((h: { hooks: { command: string }[] }) =>
      h.hooks.some((x) => x.command === "/other/tool.sh")
    ),
    "foreign command retained"
  );
  console.log("ok - appends without clobbering foreign hooks");
}

// 4. Malformed NON-EMPTY settings → refuse to write (never wipe the user's
//    config); report parseError so the caller aborts and warns.
{
  const raw = '{ "model": "x", not json';
  const { content, changed, parseError } = computeSettingsPatch(raw, CMD);
  assert.equal(parseError, true, "malformed settings flagged, not silently reset");
  assert.equal(changed, false, "malformed settings must NOT trigger a write");
  assert.equal(content, raw, "original bytes preserved (no data loss)");
  console.log("ok - refuses to overwrite malformed settings");
}

// 4b. Empty/whitespace file is NOT a parse error — it's a fresh install.
{
  const { changed, parseError } = computeSettingsPatch("   \n", CMD);
  assert.equal(parseError, undefined, "empty file is not a parse error");
  assert.equal(changed, true, "empty file → install");
  console.log("ok - empty file treated as fresh install, not corruption");
}

// 4c. Non-object JSON (array/number) → refuse (would clobber on write).
{
  const { changed, parseError } = computeSettingsPatch("[1,2,3]", CMD);
  assert.equal(parseError, true, "non-object top-level JSON flagged");
  assert.equal(changed, false, "non-object JSON must NOT trigger a write");
  console.log("ok - refuses non-object settings JSON");
}

// 4d. I1 — already installed but DIFFERENT formatting (4-space indent) → no
//     write. A byte-diff rewrite would reformat the file and invalidate hook
//     trust for every running session; only a semantic change may write.
{
  const fourSpace = JSON.stringify(
    { hooks: { PreToolUse: [ENTRY] } },
    null,
    4
  );
  const { changed } = computeSettingsPatch(fourSpace, CMD);
  assert.equal(changed, false, "formatting-only difference must NOT rewrite");
  console.log("ok - formatting-only difference does not rewrite (trust preserved)");
}

// 4e. I3 — a stale claudegate registration (wrong wrapper path) is repaired in
//     place to the correct command, not left broken.
{
  const stale = JSON.stringify(
    { hooks: { PreToolUse: [{ matcher: OLD_MATCHER, hooks: [{ type: "command", command: "/old/path/.claudegate/hook.sh" }] }] } },
    null,
    2
  );
  const { content, changed } = computeSettingsPatch(stale, CMD);
  assert.equal(changed, true, "stale claudegate path must be repaired");
  const parsed = JSON.parse(content);
  const cmds = parsed.hooks.PreToolUse.flatMap((h: { hooks: { command: string }[] }) => h.hooks.map((x) => x.command));
  assert.ok(cmds.includes(CMD), "repaired to the correct command");
  assert.ok(!cmds.includes("/old/path/.claudegate/hook.sh"), "old command removed");
  assert.equal(parsed.hooks.PreToolUse.length, 1, "no duplicate claudegate entry created");
  console.log("ok - repairs a stale claudegate registration");
}

// 4e-i. MIGRATION: the command is already correct but the matcher predates Bash
//     capture. This was previously impossible to detect — correctness was decided
//     from the command alone, so an existing install kept the narrow matcher
//     forever and every shell write stayed invisible.
{
  const oldInstall = JSON.stringify(
    { model: "opus[1m]", hooks: { PreToolUse: [{ matcher: OLD_MATCHER, hooks: [{ type: "command", command: CMD }] }] } },
    null,
    2
  );
  const { content, changed } = computeSettingsPatch(oldInstall, CMD);
  assert.equal(changed, true, "an old matcher with the right command IS a semantic change");
  const parsed = JSON.parse(content);
  assert.equal(parsed.hooks.PreToolUse.length, 1, "repaired in place — no duplicate entry");
  assert.deepEqual(parsed.hooks.PreToolUse[0], ENTRY, "matcher widened, command kept");
  assert.equal(parsed.model, "opus[1m]", "the rest of the config is untouched");
  console.log("ok - an old-matcher entry is detected as stale and repaired to the current matcher");
}

// 4e-ii. IDEMPOTENCY PIN: current matcher + current command → no write, ever.
//     Load-bearing — this runs automatically at every activation now, so a
//     `changed: true` here would rewrite the user's whole Claude config on
//     every window open.
{
  const current = JSON.stringify(
    { hooks: { PreToolUse: [{ matcher: PRE_TOOL_MATCHER, hooks: [{ type: "command", command: CMD }] }] } },
    null,
    2
  );
  assert.equal(computeSettingsPatch(current, CMD).changed, false, "already-current entry must NOT rewrite");
  // And the repair is itself a fixed point: patching its own output changes nothing.
  const repaired = computeSettingsPatch(
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: OLD_MATCHER, hooks: [{ type: "command", command: CMD }] }] } }, null, 2),
    CMD
  ).content;
  assert.equal(computeSettingsPatch(repaired, CMD).changed, false, "repairing twice is a no-op");
  console.log("ok - an entry already carrying the current matcher is a no-op (idempotency)");
}

// 4e-iii. A foreign PreToolUse entry that happens to use a `^Bash$` matcher is
//     another tool's hook, not ours — "ours" is the claudegate command path,
//     never the matcher. It must survive the migration untouched.
{
  const foreignBash = { matcher: "^Bash$", hooks: [{ type: "command", command: "/other/tool.sh" }] };
  const mixed = JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          foreignBash,
          { matcher: OLD_MATCHER, hooks: [{ type: "command", command: CMD }] },
        ],
      },
    },
    null,
    2
  );
  const { content, changed } = computeSettingsPatch(mixed, CMD);
  assert.equal(changed, true, "our stale entry is still repaired");
  const parsed = JSON.parse(content);
  assert.equal(parsed.hooks.PreToolUse.length, 2, "no entry added or dropped");
  assert.deepEqual(parsed.hooks.PreToolUse[0], foreignBash, "the foreign ^Bash$ hook is byte-identical");
  assert.deepEqual(parsed.hooks.PreToolUse[1], ENTRY, "and ours was migrated");
  console.log("ok - a foreign ^Bash$ hook is left untouched while ours is repaired");
}

// 4f. Touch only what we own. A real-world settings.json carries the user's
//     whole Claude config plus other tools' hooks; installing ours must leave
//     every one of those byte-for-byte intact (deep-equal, not just "present").
//     Regression pin for the hazard where a failed read produced a bare stub
//     that replaced all of this.
{
  const foreignHook = {
    matcher: "^Bash$",
    hooks: [{ type: "command", command: "/other/tool.sh" }],
  };
  const original = {
    model: "opus[1m]",
    theme: "dark",
    permissions: { allow: ["Bash(npm test)"], deny: ["Read(./.env)"] },
    enabledPlugins: { "claude-mem@marketplace": true },
    extraKnownMarketplaces: { marketplace: { source: { source: "github", repo: "a/b" } } },
    apiKeyHelper: "/usr/local/bin/key.sh",
    hooks: {
      PreToolUse: [foreignHook],
      PostToolUse: [{ matcher: "^Write$", hooks: [{ type: "command", command: "/other/post.sh" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: "/other/start.sh" }] }],
    },
  };
  const { content, changed } = computeSettingsPatch(JSON.stringify(original, null, 2), CMD);
  assert.equal(changed, true, "claudegate not present → append");
  const parsed = JSON.parse(content);

  for (const key of Object.keys(original)) {
    assert.ok(key in parsed, `top-level key "${key}" survived`);
  }
  assert.deepEqual(Object.keys(parsed), Object.keys(original), "no key added, dropped or reordered");
  for (const key of ["model", "theme", "permissions", "enabledPlugins", "extraKnownMarketplaces", "apiKeyHelper"] as const) {
    assert.deepEqual(parsed[key], original[key], `${key} untouched`);
  }
  assert.deepEqual(parsed.hooks.PostToolUse, original.hooks.PostToolUse, "foreign PostToolUse untouched");
  assert.deepEqual(parsed.hooks.SessionStart, original.hooks.SessionStart, "foreign SessionStart untouched");
  assert.deepEqual(parsed.hooks.PreToolUse[0], foreignHook, "foreign PreToolUse hook untouched, still first");
  assert.equal(parsed.hooks.PreToolUse.length, 2, "exactly one entry appended");
  assert.deepEqual(parsed.hooks.PreToolUse[1], ENTRY, "and it is ours");
  console.log("ok - a full settings.json round-trips intact apart from our added entry");
}

// ── Capture-audit registration (PostToolUse + PostToolUseFailure) ──────────
const AUDIT = "/home/me/.claudegate/audit.sh";
const AUDIT_ENTRY = { matcher: POST_TOOL_MATCHER, hooks: [{ type: "command", command: AUDIT }] };

// A. Fresh install writes all three entries, in a fixed key order. The exact
//    bytes are pinned because the Desktop app ports computeSettingsPatch and
//    cross-checks it byte for byte.
{
  assert.equal(POST_TOOL_MATCHER, "^Bash$");
  assert.deepEqual([...AUDIT_EVENTS], ["PostToolUse", "PostToolUseFailure"]);
  const { content, changed } = computeSettingsPatch("", CMD, AUDIT);
  assert.equal(changed, true);
  assert.equal(
    content,
    JSON.stringify(
      { hooks: { PreToolUse: [ENTRY], PostToolUse: [AUDIT_ENTRY], PostToolUseFailure: [AUDIT_ENTRY] } },
      null,
      2
    ),
    "fresh install output is exactly the three entries, PreToolUse first"
  );
  console.log("ok - a fresh install registers the capture hook and both audit entries");
}

// B. An install that has only the PreToolUse entry (every install before the
//    audit existed) is repaired by adding the post entries — PreToolUse intact.
{
  const preOnly = computeSettingsPatch("", CMD).content;
  const { content, changed } = computeSettingsPatch(preOnly, CMD, AUDIT);
  assert.equal(changed, true, "missing audit entries are a semantic change");
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.hooks.PreToolUse, [ENTRY], "PreToolUse untouched");
  assert.deepEqual(parsed.hooks.PostToolUse, [AUDIT_ENTRY]);
  assert.deepEqual(parsed.hooks.PostToolUseFailure, [AUDIT_ENTRY]);
  console.log("ok - a PreToolUse-only install gains the audit entries");
}

// C. A wrong audit path (and/or matcher) is repaired in place, no duplicate.
{
  const stale = JSON.stringify(
    {
      hooks: {
        PreToolUse: [ENTRY],
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/old/home/.claudegate/audit.sh" }] }],
        PostToolUseFailure: [AUDIT_ENTRY],
      },
    },
    null,
    2
  );
  const { content, changed } = computeSettingsPatch(stale, CMD, AUDIT);
  assert.equal(changed, true, "stale audit path is repaired");
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.hooks.PostToolUse, [AUDIT_ENTRY], "repaired in place, matcher and command current");
  assert.deepEqual(parsed.hooks.PostToolUseFailure, [AUDIT_ENTRY], "the correct one is left alone");
  console.log("ok - a stale audit registration is repaired in place");
}

// D. Other tools' PostToolUse / PostToolUseFailure entries — including a
//    foreign ^Bash$ one — are byte-identical after the patch; ours is appended.
{
  const foreignPost = { matcher: "^Bash$", hooks: [{ type: "command", command: "/other/post.sh" }] };
  const foreignFail = { matcher: "*", hooks: [{ type: "command", command: "/other/fail.sh", timeout: 5 }] };
  const before = { model: "x", hooks: { PostToolUse: [foreignPost], PostToolUseFailure: [foreignFail], PreToolUse: [] } };
  const { content, changed } = computeSettingsPatch(JSON.stringify(before, null, 2), CMD, AUDIT);
  assert.equal(changed, true);
  const parsed = JSON.parse(content);
  assert.deepEqual(Object.keys(parsed.hooks), ["PostToolUse", "PostToolUseFailure", "PreToolUse"], "key order kept");
  assert.deepEqual(parsed.hooks.PostToolUse, [foreignPost, AUDIT_ENTRY], "foreign PostToolUse untouched, ours appended");
  assert.deepEqual(parsed.hooks.PostToolUseFailure, [foreignFail, AUDIT_ENTRY], "foreign failure hook untouched");
  console.log("ok - foreign post-tool hooks are left untouched");
}

// E. Idempotent: patching its own output is a no-op with byte-identical content,
//    from a fresh install and from a repair alike.
{
  for (const start of ["", computeSettingsPatch("", CMD).content, USER_CONFIG_FOR_AUDIT()]) {
    const once = computeSettingsPatch(start, CMD, AUDIT).content;
    const twice = computeSettingsPatch(once, CMD, AUDIT);
    assert.equal(twice.changed, false, "second run is not a change");
    assert.equal(twice.content, once, "second run is byte-identical");
  }
  assert.equal(isRegistrationCorrect(computeSettingsPatch("", CMD, AUDIT).content, CMD, AUDIT), true);
  assert.equal(isRegistrationCorrect(computeSettingsPatch("", CMD).content, CMD, AUDIT), false,
    "a registration without the audit entries is not correct once audit is expected");
  console.log("ok - the audit patch is idempotent and byte-stable");
}

// F. Verification requires every audit entry when an audit command is given.
{
  const full = computeSettingsPatch("", CMD, AUDIT).content;
  assert.equal(verifySettingsContent(full, "", CMD, AUDIT), null);
  const noFail = JSON.parse(full);
  delete noFail.hooks.PostToolUseFailure;
  assert.ok(
    (verifySettingsContent(JSON.stringify(noFail), "", CMD, AUDIT) ?? "").includes("PostToolUseFailure"),
    "a missing audit entry fails verification by name"
  );
  console.log("ok - verification checks the audit entries landed");
}

// G. Malformed hook shapes are refused (parseError, original bytes), never
//    thrown and never replaced — for `hooks` itself and every event we touch.
{
  const REFUSED = (raw: string) => ({ content: raw, changed: false, parseError: true, shapeError: true });
  for (const bad of [[], "x", 1, false]) {
    const raw = JSON.stringify({ model: "m", hooks: bad });
    const r = computeSettingsPatch(raw, CMD, AUDIT);
    assert.deepEqual(r, REFUSED(raw), `hooks=${JSON.stringify(bad)} refused`);
  }
  for (const event of ["PreToolUse", ...AUDIT_EVENTS]) {
    for (const bad of [{ matcher: "x" }, "x", 1]) {
      const raw = JSON.stringify({ hooks: { [event]: bad, PreToolUse: event === "PreToolUse" ? bad : [ENTRY] } }, null, 2);
      const r = computeSettingsPatch(raw, CMD, AUDIT);
      assert.deepEqual(r, REFUSED(raw), `${event}=${JSON.stringify(bad)} refused`);
      assert.equal(isRegistrationCorrect(raw.replace('"x"', '"claudegate"'), CMD, AUDIT), false, "no throw, not correct");
      const good = computeSettingsPatch("", CMD, AUDIT).content;
      assert.doesNotThrow(() => classifySettingsChange(good, raw, CMD));
      assert.doesNotThrow(() => classifySettingsChange(raw, good, CMD));
    }
  }
  // null holds no data: it is treated as absent and replaced, for `hooks` and
  // for each touched event.
  const nullHooks = computeSettingsPatch(JSON.stringify({ model: "m", hooks: null }), CMD, AUDIT);
  assert.equal(nullHooks.parseError, undefined, "hooks: null is not refused");
  assert.deepEqual(JSON.parse(nullHooks.content).hooks, JSON.parse(computeSettingsPatch("", CMD, AUDIT).content).hooks);
  for (const event of ["PreToolUse", ...AUDIT_EVENTS]) {
    const r = computeSettingsPatch(JSON.stringify({ hooks: { [event]: null } }), CMD, AUDIT);
    assert.equal(r.parseError, undefined, `${event}: null is not refused`);
    assert.ok(Array.isArray(JSON.parse(r.content).hooks[event]), `${event}: null replaced with our entry`);
  }
  console.log("ok - malformed hooks / event shapes are refused, not thrown; null is replaced");
}

// H. Audit events identify ours by command shape, not by a "claudegate"
//    substring: a foreign hook that merely lives under a claudegate directory
//    is preserved untouched, and ours is appended beside it.
{
  assert.ok(AUDIT_COMMAND_SHAPE.test("/home/me/.claudegate/audit.sh"));
  assert.ok(AUDIT_COMMAND_SHAPE.test("C:\\Users\\me\\.claudegate\\audit.bat"));
  assert.ok(!AUDIT_COMMAND_SHAPE.test("/x/claudegate/lint.sh"));
  const foreign = { matcher: "^Bash$", hooks: [{ type: "command", command: "/x/claudegate/lint.sh" }] };
  const raw = JSON.stringify({ hooks: { PreToolUse: [ENTRY], PostToolUse: [foreign] } }, null, 2);
  const { content, changed } = computeSettingsPatch(raw, CMD, AUDIT);
  assert.equal(changed, true);
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.hooks.PostToolUse, [foreign, AUDIT_ENTRY], "foreign claudegate-dir hook untouched, ours appended");
  assert.equal(computeSettingsPatch(content, CMD, AUDIT).changed, false, "and that is a fixed point");
  console.log("ok - a foreign hook under a claudegate directory is not mistaken for ours");
}

// I. A group mentioning claudegate only outside a command is not repairable as
//    ours; our entry is appended beside it instead of silently doing nothing
//    (which made verification fail and roll back on every attempt).
{
  const mention = { matcher: "^Bash$", hooks: [{ type: "command", command: "/other/x.sh", note: "after claudegate" }] };
  const raw = JSON.stringify({ hooks: { PreToolUse: [mention] } }, null, 2);
  const { content, changed } = computeSettingsPatch(raw, CMD, AUDIT);
  assert.equal(changed, true);
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.hooks.PreToolUse, [mention, ENTRY], "mention kept, our entry appended");
  assert.equal(verifySettingsContent(content, raw, CMD, AUDIT), null, "the result verifies");
  assert.equal(computeSettingsPatch(content, CMD, AUDIT).changed, false, "fixed point");
  console.log("ok - a non-command claudegate mention gets our entry appended");
}

// J. A null (or other non-object) entry inside one of our groups' `hooks`
//    list is foreign: left untouched, never thrown on. Our command beside it
//    is still repaired, and the result verifies.
{
  for (const [event, oldCmd, newCmd, matcher] of [
    ["PostToolUse", "/h/.claudegate/audit.sh", AUDIT, POST_TOOL_MATCHER],
    ["PreToolUse", "/h/.claudegate/hook.sh", CMD, PRE_TOOL_MATCHER],
  ] as const) {
    const raw = JSON.stringify({ hooks: { [event]: [{ matcher: "x", hooks: [null, 7, { type: "command", command: oldCmd }] }] } });
    let r: ReturnType<typeof computeSettingsPatch> | undefined;
    assert.doesNotThrow(() => { r = computeSettingsPatch(raw, CMD, AUDIT); }, `${event}: null entry does not throw`);
    assert.equal(r!.parseError, undefined, `${event}: not refused (option A)`);
    assert.equal(r!.changed, true);
    const group = JSON.parse(r!.content).hooks[event][0];
    assert.deepEqual(group, { matcher, hooks: [null, 7, { type: "command", command: newCmd }] },
      `${event}: null and non-object entries kept in place, our command repaired`);
    assert.equal(verifySettingsContent(r!.content, raw, CMD, AUDIT), null, `${event}: result verifies`);
    assert.equal(computeSettingsPatch(r!.content, CMD, AUDIT).changed, false, `${event}: fixed point`);
    assert.doesNotThrow(() => isRegistrationCorrect(raw, CMD, AUDIT));
    assert.doesNotThrow(() => isRegistrationCorrect(raw, CMD));
    assert.doesNotThrow(() => classifySettingsChange(r!.content, raw, CMD));
    assert.doesNotThrow(() => classifySettingsChange(raw, r!.content, CMD, AUDIT));
  }
  console.log("ok - a null entry inside our group is left alone, not thrown on");
}

function USER_CONFIG_FOR_AUDIT(): string {
  return JSON.stringify(
    { model: "m", hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "/other/tool.sh" }] }] } },
    null,
    2
  );
}

// ── verifySettingsContent (post-write verification) ──────────────────────────
{
  const before = JSON.stringify({ model: "opus", permissions: {}, hooks: {} });
  const good = computeSettingsPatch(before, CMD).content;
  assert.equal(verifySettingsContent(good, before, CMD), null, "a correct write verifies");

  // The catastrophic case: our entry landed but the user's config is gone.
  const stub = computeSettingsPatch("", CMD).content;
  assert.ok(
    (verifySettingsContent(stub, before, CMD) ?? "").includes("model"),
    "a lost top-level key is reported by name"
  );

  assert.ok(verifySettingsContent("not json", before, CMD), "unparseable result rejected");
  assert.ok(verifySettingsContent("[]", before, CMD), "non-object result rejected");
  assert.ok(
    verifySettingsContent(JSON.stringify(JSON.parse(before)), before, CMD),
    "a write that silently did nothing (our entry missing) is rejected"
  );
  assert.equal(
    verifySettingsContent(computeSettingsPatch("", CMD).content, "", CMD),
    null,
    "fresh install has no prior keys to preserve"
  );
  console.log("ok - verifySettingsContent catches lost keys, bad JSON and missing entry");
}

// ── backupsToPrune (retention) ───────────────────────────────────────────────
{
  const names = [
    "settings.json",
    "settings.json.claudegate.bak",           // legacy fixed backup — never pruned
    "other.json.claudegate-2026-01-01T00-00-00.000Z.bak", // another file's backup
    ...Array.from({ length: 7 }, (_, i) =>
      `settings.json.claudegate-2026-08-1${i}T10-00-00.000Z.bak`),
  ];
  const stale = backupsToPrune(names, "settings.json");
  assert.equal(SETTINGS_BACKUP_RETENTION, 5, "retention is 5");
  assert.equal(stale.length, 2, "7 timestamped backups → prune the 2 oldest");
  assert.deepEqual(
    stale,
    [
      "settings.json.claudegate-2026-08-10T10-00-00.000Z.bak",
      "settings.json.claudegate-2026-08-11T10-00-00.000Z.bak",
    ],
    "the OLDEST are pruned, newest retained"
  );
  assert.ok(!stale.includes("settings.json.claudegate.bak"), "legacy fixed backup is never pruned");
  assert.ok(!stale.some((n) => n.startsWith("other.json")), "another file's backups are not touched");
  assert.deepEqual(backupsToPrune(names.slice(0, 5), "settings.json"), [], "under the cap → prune nothing");
  // Same-millisecond collision suffix must still sort as the newer copy.
  const collided = ["a.claudegate-2026-08-11T10-00-00.000Z.bak", "a.claudegate-2026-08-11T10-00-00.000Z_1.bak"];
  assert.deepEqual(backupsToPrune(collided, "a", 1), [collided[0]], "the _1 collision copy is the newer one");
  console.log("ok - backupsToPrune keeps the newest 5 and spares foreign/legacy backups");
}

// ── Health signal: shouldWarnTrustInvalidation ────────────────────────────
const registered = computeSettingsPatch("", CMD).content; // contains "claudegate"

// 5. No change → never warn (covers our own no-op write / idle poll).
{
  assert.equal(shouldWarnTrustInvalidation(registered, registered), false, "identical → no warn");
  console.log("ok - no warning when settings unchanged");
}

// 6. Changed while claudegate still registered → warn (trust invalidated).
{
  const mutated = registered.replace("Write|Edit|MultiEdit", "Write|Edit");
  assert.notEqual(mutated, registered, "sanity: content actually changed");
  assert.equal(shouldWarnTrustInvalidation(registered, mutated), true, "changed + registered → warn");
  console.log("ok - warns when registered settings change mid-session");
}

// 7. Changed but claudegate removed → uninstall, not invalidation → no warn.
{
  assert.equal(shouldWarnTrustInvalidation(registered, "{}"), false, "claudegate removed → no warn");
  console.log("ok - no warning when claudegate entry is removed (uninstall)");
}

// 8. Non-hooks fields change (model/theme/plugins) while the hooks block is
//    byte-identical → Claude Code rewrote settings.json for its own reasons,
//    the loaded PreToolUse hook is untouched → must NOT warn. This is the
//    real-world false positive: the warning "kept showing without any update".
{
  const withHooks = JSON.parse(registered);
  const benign = JSON.stringify({ ...withHooks, theme: "dark", model: "opus[1m]" });
  assert.notEqual(benign, registered, "sanity: content actually changed");
  assert.ok(benign.includes("claudegate"), "sanity: hook still registered");
  assert.equal(
    shouldWarnTrustInvalidation(registered, benign),
    false,
    "non-hooks change → no warn"
  );
  console.log("ok - no warning when only non-hooks settings change");
}

// 9. Another tool registers ITS OWN hooks (a terminal mod adding SessionStart /
//    SessionEnd) while our PreToolUse entry is untouched → must NOT warn. This
//    is the field report: a persistent "hook config changed" chip that only a
//    window reload could clear, while capture kept working throughout.
{
  const withHooks = JSON.parse(registered);
  const foreign = { hooks: [{ type: "command", command: "node mod.mjs hook", timeout: 10 }] };
  withHooks.hooks.SessionStart = [foreign];
  withHooks.hooks.SessionEnd = [foreign];
  withHooks.hooks.PreToolUse.push({ matcher: "^Bash$", hooks: [{ type: "command", command: "other-tool" }] });
  const added = JSON.stringify(withHooks, null, 2);
  assert.equal(shouldWarnTrustInvalidation(registered, added), false, "foreign hooks added → no warn");
  assert.equal(shouldWarnTrustInvalidation(registered, added, CMD), false, "foreign hooks added (with cmd) → no warn");
  // ...and removing them again is just as foreign.
  assert.equal(shouldWarnTrustInvalidation(added, registered, CMD), false, "foreign hooks removed → no warn");
  console.log("ok - no warning when another tool changes its own hooks");
}

// 10. With the hook command known, a change to OUR entry warns only when it
//     leaves the registration wrong, and an edit that restores it is benign.
{
  const mutated = registered.replace("Write|Edit|MultiEdit", "Write|Edit");
  assert.equal(classifySettingsChange(registered, mutated, CMD), "invalidated", "narrowed matcher → invalidated");
  assert.equal(classifySettingsChange(mutated, registered, CMD), "benign", "restored registration → benign");
  assert.equal(isRegistrationCorrect(registered, CMD), true);
  assert.equal(isRegistrationCorrect(mutated, CMD), false);
  // Reformatting our own entry (same content, different whitespace) is not a change.
  const reformatted = JSON.stringify(JSON.parse(registered));
  assert.equal(classifySettingsChange(registered, reformatted, CMD), "benign", "reformat → benign");
  console.log("ok - our-entry changes warn only while the registration is wrong");
}

// ── hookHealthFrom precedence ────────────────────────────────────────────────
// hookHealthFrom precedence: not-installed → not-registered → trust-invalidated → stale → ok
{
  const S = (o: Partial<{scriptInstalled:boolean;registered:boolean;upToDate:boolean}>) =>
    ({ scriptInstalled: true, registered: true, upToDate: true, ...o });
  assert.equal(hookHealthFrom(S({ scriptInstalled: false }), false), "not-installed");
  assert.equal(hookHealthFrom(S({ registered: false }), false), "not-registered");
  assert.equal(hookHealthFrom(S({}), true), "trust-invalidated", "runtime trust flag outranks a healthy status");
  assert.equal(hookHealthFrom(S({ upToDate: false }), false), "stale");
  assert.equal(hookHealthFrom(S({}), false), "ok");
  // a not-installed hook can't be trust-invalidated — install state wins
  assert.equal(hookHealthFrom(S({ scriptInstalled: false }), true), "not-installed");
  console.log("ok - hookHealthFrom maps status + trust flag to health state");
}

// ── buildVerifyReport ────────────────────────────────────────────────────────
{
  const pass = buildVerifyReport([
    { label: "hook.py installed", ok: true },
    { label: "registered", ok: true },
  ]);
  assert.equal(pass.ok, true);
  assert.ok(pass.lines.every((l) => l.startsWith("✓ ")), "all-pass lines are checkmarks");

  const mixed = buildVerifyReport([
    { label: "hook.py installed", ok: true },
    { label: "registered", ok: false, detail: "not in settings.json" },
  ]);
  assert.equal(mixed.ok, false);
  assert.ok(mixed.lines.some((l) => l === "✗ registered — not in settings.json"), "failing line shows detail");
  assert.ok(mixed.lines.some((l) => l === "✓ hook.py installed"));
  console.log("ok - buildVerifyReport formats per-check lines + overall ok");
}

// Regression: syncHookIfNeeded() healed the hook but never fired onHealthChange,
// so the status chip kept asserting the state it had at activation. Harmless while
// the hash check and install happen synchronously before the first render, but a
// single `await` added ahead of them would strand a warning chip over a hook that
// is actually fine — and the panel would look broken when nothing is.
async function testHookSyncHeals(): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cg-hookhome-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home; // Windows: os.homedir() reads USERPROFILE

  // The installer reads bundled hooks from <extensionPath>/hooks/hook.py.
  const extPath = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ext-"));
  fs.mkdirSync(path.join(extPath, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(extPath, "hooks", "hook.py"), "print('bundled v2')\n");

  const store = new Map<string, unknown>();
  const context = {
    extensionPath: extPath,
    globalState: {
      get: (k: string) => store.get(k),
      update: async (k: string, v: unknown) => { store.set(k, v); },
    },
    extension: { packageJSON: { version: "9.9.9" } },
  } as never;

  // Pre-install an OLDER hook so the sync has real work to do.
  fs.mkdirSync(path.join(home, ".claudegate"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claudegate", "hook.py"), "print('installed v1')\n");

  const installer = new HookInstaller(context, { appendLine() {} } as never);
  const fired: string[] = [];
  installer.onHealthChange((h) => fired.push(h));

  const action = await installer.syncHookIfNeeded();
  assert.equal(action, "updated", "an older installed hook is updated, not installed fresh");
  assert.equal(
    fs.readFileSync(path.join(home, ".claudegate", "hook.py"), "utf-8"),
    "print('bundled v2')\n",
    "the bundled hook replaced the stale one on disk"
  );
  assert.ok(fired.length > 0, "a sync that changed the hook fires onHealthChange");

  // Second sync: hashes now match, so it must early-return without re-firing —
  // otherwise every window focus would churn the status chip.
  const before = fired.length;
  const second = await installer.syncHookIfNeeded();
  assert.equal(second, "none", "a matching hash is a no-op");
  assert.equal(fired.length, before, "a no-op sync fires no health event");

  // refreshHealth() is what the focus handler calls to catch changes made outside
  // this window (hook deleted, registration hand-edited away).
  installer.refreshHealth();
  assert.equal(fired.length, before + 1, "refreshHealth always notifies subscribers");

  // The anti-silent-stop claim: a hook removed mid-session must be restored by the
  // next sync, not left broken until the window reloads. Without this, capture
  // stops while the status chip still reads "ok" — failure with no signal.
  const hookPath = path.join(home, ".claudegate", "hook.py");
  fs.rmSync(hookPath);
  assert.equal(installer.getHealth(), "not-installed", "a deleted hook is detected");

  const healed = await installer.syncHookIfNeeded();
  assert.equal(healed, "installed", "a deleted hook is re-installed, not reported as updated");
  assert.equal(
    fs.readFileSync(hookPath, "utf-8"),
    "print('bundled v2')\n",
    "the bundled hook is restored byte-for-byte"
  );
  assert.notEqual(installer.getHealth(), "not-installed", "health recovers after the heal");

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(extPath, { recursive: true, force: true });
  console.log("ok - hook sync heals the installed hook and reports the health change");
}

// ── Guarded ~/.claude/settings.json write protocol ───────────────────────────
// This file is the user's ENTIRE Claude Code config. Every assertion below
// pins a hazard that was live in the shipped extension: a transient read error
// replacing the whole config with a hook-only stub, a single fixed backup that
// the next bad write destroys, and a rename that turns a dotfiles symlink into
// a detached regular file.

const NO_LOG = { appendLine() { /* silence */ } } as never;
const NO_CONTEXT = {} as never;

/** Fresh isolated HOME with an empty ~/.claude. Returns { home, claudeDir, settingsPath }. */
function tempSettingsHome(): { home: string; claudeDir: string; settingsPath: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cg-settings-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const claudeDir = path.join(home, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  return { home, claudeDir, settingsPath: path.join(claudeDir, "settings.json") };
}

const USER_CONFIG = JSON.stringify(
  {
    model: "opus[1m]",
    permissions: { allow: ["Bash(npm test)"] },
    enabledPlugins: { "claude-mem@marketplace": true },
    hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "/other/tool.sh" }] }] },
  },
  null,
  2
);

/** A settings blob with a stale claudegate wrapper path — always a semantic change. */
function staleConfig(): string {
  const parsed = JSON.parse(USER_CONFIG);
  parsed.hooks.PreToolUse.push({
    matcher: OLD_MATCHER,
    hooks: [{ type: "command", command: "/old/home/.claudegate/hook.sh" }],
  });
  return JSON.stringify(parsed, null, 2);
}

const backupsIn = (dir: string): string[] =>
  fs.readdirSync(dir).filter((n) => n.endsWith(".bak")).sort();

// A perfectly good settings.json that we transiently cannot read: EACCES under a
// restrictive umask, EMFILE under a busy VS Code, EBUSY/EPERM on Windows while
// Claude Code rewrites the file for its own state. Injected because none of
// these can be provoked portably (chmod 000 proves nothing when running as root).
class UnreadableInstaller extends HookInstaller {
  protected readSettingsFileSync(): string {
    const err: NodeJS.ErrnoException = new Error("EACCES: permission denied, open 'settings.json'");
    err.code = "EACCES";
    throw err;
  }
}

function testUnreadableSettingsIsNeverOverwritten(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  fs.writeFileSync(settingsPath, USER_CONFIG, "utf-8");

  const wrote = new UnreadableInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings();

  assert.equal(wrote, false, "a non-ENOENT read error must abort the write");
  assert.equal(
    fs.readFileSync(settingsPath, "utf-8"),
    USER_CONFIG,
    "the user's entire config is untouched — NOT replaced by a hook-only stub"
  );
  assert.deepEqual(
    fs.readdirSync(claudeDir),
    ["settings.json"],
    "no write, no temp file and no backup churn"
  );

  // The same must hold for a real non-ENOENT errno: a directory at the settings
  // path makes readFileSync throw EISDIR.
  const other = tempSettingsHome();
  fs.mkdirSync(other.settingsPath);
  assert.equal(
    new HookInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings(),
    false,
    "EISDIR aborts too"
  );
  assert.ok(fs.statSync(other.settingsPath).isDirectory(), "the existing path was not replaced");
  assert.deepEqual(fs.readdirSync(other.claudeDir), ["settings.json"], "and nothing was written");

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(other.home, { recursive: true, force: true });
  console.log("ok - a present-but-unreadable settings.json produces no write at all");
}

function testSymlinkedSettingsStaysASymlink(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  const dotfiles = path.join(home, "dotfiles");
  fs.mkdirSync(dotfiles);
  const realFile = path.join(dotfiles, "settings.json");
  fs.writeFileSync(realFile, USER_CONFIG, "utf-8");
  fs.symlinkSync(realFile, settingsPath);

  const installer = new HookInstaller(NO_CONTEXT, NO_LOG);
  assert.equal(installer.registerHookInSettings(), true, "a fresh registration writes");

  assert.ok(fs.lstatSync(settingsPath).isSymbolicLink(), "settings.json is STILL a symlink");
  assert.equal(
    fs.realpathSync(settingsPath),
    fs.realpathSync(realFile),
    "and still points at the dotfiles target"
  );
  const written = JSON.parse(fs.readFileSync(realFile, "utf-8"));
  assert.ok(JSON.stringify(written).includes("claudegate"), "the dotfiles target received our entry");
  assert.equal(written.model, "opus[1m]", "the user's config survived");
  assert.deepEqual(
    written.hooks.PreToolUse[0],
    JSON.parse(USER_CONFIG).hooks.PreToolUse[0],
    "the foreign hook survived"
  );
  assert.deepEqual(
    fs.readdirSync(dotfiles),
    ["settings.json"],
    "no .bak or .tmp litter left inside the dotfiles repo"
  );

  // Backups live beside the literal path, in ~/.claude.
  const first = backupsIn(claudeDir);
  assert.equal(first.length, 1, "the pre-write state was backed up");
  assert.equal(
    fs.readFileSync(path.join(claudeDir, first[0]), "utf-8"),
    USER_CONFIG,
    "the backup holds the exact pre-write bytes"
  );

  // Hazard 2: a second write must ADD a backup, not overwrite the only good one.
  fs.writeFileSync(realFile, staleConfig(), "utf-8");
  assert.equal(installer.registerHookInSettings(), true, "a stale registration is repaired");
  const second = backupsIn(claudeDir);
  assert.equal(second.length, 2, "the second write added a backup instead of clobbering the first");
  assert.equal(
    fs.readFileSync(path.join(claudeDir, first[0]), "utf-8"),
    USER_CONFIG,
    "the first backup still holds the original config"
  );

  // Retention: newest 5 kept, older pruned.
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(
      path.join(claudeDir, `settings.json.claudegate-1999-01-0${i}T00-00-00.000Z.bak`),
      `ancient ${i}`,
      "utf-8"
    );
  }
  fs.writeFileSync(realFile, staleConfig(), "utf-8");
  assert.equal(installer.registerHookInSettings(), true, "third real write");
  const kept = backupsIn(claudeDir);
  assert.equal(kept.length, SETTINGS_BACKUP_RETENTION, "retention caps backups at 5");
  assert.ok(!kept.some((n) => n.includes("1999-01-01")), "the oldest backups were pruned");
  assert.ok(kept.some((n) => n.includes("1999-01-06")), "the newest of the old backups is retained");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - a symlinked settings.json stays a symlink and backups are timestamped + capped");
}

// Simulates a write that lands wrong bytes (a partial write, a racing writer, a
// future bug in the patch logic). Verification must catch it and roll back.
class CorruptingInstaller extends HookInstaller {
  protected writeFileAtomic(filePath: string, _content: string): void {
    fs.writeFileSync(filePath, JSON.stringify({ hooks: {} }, null, 2), "utf-8");
  }
}

function testVerificationFailureRestoresBackup(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  fs.writeFileSync(settingsPath, USER_CONFIG, "utf-8");

  const wrote = new CorruptingInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings();

  assert.equal(wrote, false, "a write that fails verification is not reported as success");
  assert.equal(
    fs.readFileSync(settingsPath, "utf-8"),
    USER_CONFIG,
    "the user's config was restored from the backup, byte-for-byte"
  );
  assert.equal(backupsIn(claudeDir).length, 1, "the backup that made the rollback possible is kept");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - a post-write verification failure restores the backup");
}

// A full disk or a read-only ~/.claude makes the backup copy fail. Writing then
// means changing the user's config with nothing to roll back to — so it must abort.
class UnbackupableInstaller extends HookInstaller {
  protected backupSettings(): string | null {
    return null;
  }
}

function testWriteAbortsWhenBackupFails(): void {
  const { home, settingsPath } = tempSettingsHome();
  fs.writeFileSync(settingsPath, USER_CONFIG, "utf-8");

  const wrote = new UnbackupableInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings();

  assert.equal(wrote, false, "no backup means no write");
  assert.equal(
    fs.readFileSync(settingsPath, "utf-8"),
    USER_CONFIG,
    "the config is untouched when we could not protect it first"
  );

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - a failed backup aborts the write instead of proceeding unprotected");
}

function testMalformedSettingsRefusedOnDisk(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  const garbage = '{ "model": "x", not json';
  fs.writeFileSync(settingsPath, garbage, "utf-8");

  const wrote = new HookInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings();

  assert.equal(wrote, false, "malformed settings must not be written");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), garbage, "the bytes on disk are untouched");
  assert.deepEqual(backupsIn(claudeDir), [], "refusing early means no backup churn either");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - malformed settings.json is refused on disk, not overwritten");
}

function testAutomaticWriteIsBounded(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  // Registered (so the automatic path engages) but malformed, so the attempt
  // runs and refuses. Any failure must latch, never retry per window focus.
  const broken = '{ "hooks": { "PreToolUse": [ { "command": "/home/me/.claudegate/hook.sh" } not json';
  fs.writeFileSync(settingsPath, broken, "utf-8");

  const installer = new HookInstaller(NO_CONTEXT, NO_LOG);
  assert.equal(installer.syncSettingsIfNeeded(), false, "the one automatic attempt fails safely");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), broken, "malformed settings are left alone");

  // Repair the situation the way a user would, then confirm the automatic path
  // stays latched off (it must not retry on every window focus) while the
  // explicit Setup Hook action still works.
  const stale = staleConfig();
  fs.writeFileSync(settingsPath, stale, "utf-8");

  assert.equal(installer.syncSettingsIfNeeded(), false, "the automatic path is latched off after a failure");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), stale, "…and wrote nothing");
  assert.deepEqual(backupsIn(claudeDir), [], "…and took no backup");

  assert.equal(installer.registerHookInSettings(), true, "the explicit user action is still retryable");
  assert.ok(fs.readFileSync(settingsPath, "utf-8").includes(PRE_TOOL_MATCHER), "Setup Hook repairs the entry");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - the automatic settings write is attempted at most once and latches off");
}

// The whole point of the automatic write: a user who installed before Bash
// capture existed gets the widened matcher with no action at all. And the
// converse — it must never be the path that performs a FIRST-TIME install into
// a config the user never opted into.
function testAutomaticWriteHealsStaleMatcherOnly(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  const oldInstall = JSON.parse(USER_CONFIG);
  oldInstall.hooks.PreToolUse.push({
    matcher: OLD_MATCHER,
    hooks: [{ type: "command", command: path.join(home, ".claudegate", "hook.sh") }],
  });
  fs.writeFileSync(settingsPath, JSON.stringify(oldInstall, null, 2), "utf-8");

  const installer = new HookInstaller(NO_CONTEXT, NO_LOG);
  assert.equal(installer.syncSettingsIfNeeded(), true, "an existing install with a stale matcher self-heals");

  const after = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
  assert.equal(after.hooks.PreToolUse.length, 2, "no entry added or dropped");
  assert.deepEqual(
    after.hooks.PreToolUse[0],
    JSON.parse(USER_CONFIG).hooks.PreToolUse[0],
    "the foreign ^Bash$ hook is untouched"
  );
  assert.equal(after.hooks.PreToolUse[1].matcher, PRE_TOOL_MATCHER, "our matcher was widened on disk");
  assert.equal(after.model, "opus[1m]", "the user's config survived");
  assert.equal(backupsIn(claudeDir).length, 1, "the write was backed up like any other");

  // Second activation, healed file: nothing left to do (a fresh installer, so
  // the latch cannot be what is doing the work here).
  assert.equal(
    new HookInstaller(NO_CONTEXT, NO_LOG).syncSettingsIfNeeded(),
    false,
    "an already-current registration is never rewritten"
  );
  assert.equal(backupsIn(claudeDir).length, 1, "…and takes no further backup");

  // Not registered at all → the automatic path must stay out of it.
  const fresh = tempSettingsHome();
  fs.writeFileSync(fresh.settingsPath, USER_CONFIG, "utf-8");
  assert.equal(
    new HookInstaller(NO_CONTEXT, NO_LOG).syncSettingsIfNeeded(),
    false,
    "a first-time install is NOT performed automatically"
  );
  assert.equal(fs.readFileSync(fresh.settingsPath, "utf-8"), USER_CONFIG, "…and settings.json is untouched");
  assert.deepEqual(backupsIn(fresh.claudeDir), [], "…with no backup churn");

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(fresh.home, { recursive: true, force: true });
  console.log("ok - the automatic write heals a stale matcher but never performs a first-time install");
}

// audit.py and audit.sh are installed next to hook.py with the same hash
// compare, and an audit.py change alone is enough to trigger a sync.
async function testHookSyncInstallsAudit(): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cg-audithome-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const extPath = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ext-"));
  fs.mkdirSync(path.join(extPath, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(extPath, "hooks", "hook.py"), "print('hook')\n");
  fs.writeFileSync(path.join(extPath, "hooks", "audit.py"), "print('audit v1')\n");
  const context = {
    extensionPath: extPath,
    globalState: { get: () => undefined, update: async () => undefined },
    extension: { packageJSON: { version: "9.9.9" } },
  } as never;
  const installer = new HookInstaller(context, NO_LOG);
  const cg = path.join(home, ".claudegate");

  assert.equal(await installer.syncHookIfNeeded(), "installed");
  assert.equal(fs.readFileSync(path.join(cg, "audit.py"), "utf-8"), "print('audit v1')\n", "audit.py copied");
  if (process.platform !== "win32") {
    const sh = fs.readFileSync(path.join(cg, "audit.sh"), "utf-8");
    assert.ok(sh.includes(".claudegate/audit.py"), "audit.sh runs audit.py");
    assert.ok(sh.includes("|| exit 0"), "audit.sh exits 0 when audit.py is absent");
    assert.ok((fs.statSync(path.join(cg, "audit.sh")).mode & 0o111) !== 0, "audit.sh is executable");
  }
  assert.equal(await installer.syncHookIfNeeded(), "none", "matching hashes → no-op");

  fs.writeFileSync(path.join(extPath, "hooks", "audit.py"), "print('audit v2')\n");
  assert.equal(installer.getStatus().upToDate, false, "a stale audit.py is reported as not up to date");
  assert.equal(await installer.syncHookIfNeeded(), "updated", "an audit.py change alone triggers a sync");
  assert.equal(fs.readFileSync(path.join(cg, "audit.py"), "utf-8"), "print('audit v2')\n");
  assert.equal(installer.getStatus().upToDate, true);

  fs.rmSync(path.join(cg, "audit.py"));
  assert.equal(await installer.syncHookIfNeeded(), "updated", "a deleted audit.py is restored");
  assert.ok(fs.existsSync(path.join(cg, "audit.py")));

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(extPath, { recursive: true, force: true });
  console.log("ok - audit.py and its wrapper are synced next to hook.py by hash");
}

// The command the installer registers on this platform.
function registeredCommand(home: string, name: "hook" | "audit"): string {
  return process.platform === "win32"
    ? windowsLauncher("python", `${name}.py`)
    : path.join(home, ".claudegate", `${name}.sh`);
}

// The silent activation repair adds the audit entries to an install that
// predates them, touching nothing else, and is a no-op on the next activation.
function testAutomaticWriteAddsAuditEntries(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  const wrapper = (name: string) =>
    path.join(home, ".claudegate", process.platform === "win32" ? `${name}.bat` : `${name}.sh`);
  const foreignPost = { matcher: "^Write$", hooks: [{ type: "command", command: "/other/post.sh" }] };
  const oldInstall = JSON.parse(USER_CONFIG);
  oldInstall.hooks.PreToolUse.push({ matcher: PRE_TOOL_MATCHER, hooks: [{ type: "command", command: registeredCommand(home, "hook") }] });
  oldInstall.hooks.PostToolUse = [foreignPost];
  fs.writeFileSync(settingsPath, JSON.stringify(oldInstall, null, 2), "utf-8");
  fs.mkdirSync(path.join(home, ".claudegate"), { recursive: true });
  fs.writeFileSync(wrapper("audit"), "#!/usr/bin/env bash\n", "utf-8");

  assert.equal(new HookInstaller(NO_CONTEXT, NO_LOG).syncSettingsIfNeeded(), true, "missing audit entries self-heal");
  const after = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
  const audit = { matcher: POST_TOOL_MATCHER, hooks: [{ type: "command", command: registeredCommand(home, "audit") }] };
  assert.deepEqual(after.hooks.PreToolUse, oldInstall.hooks.PreToolUse, "PreToolUse untouched");
  assert.deepEqual(after.hooks.PostToolUse, [foreignPost, audit], "foreign PostToolUse kept, ours appended");
  assert.deepEqual(after.hooks.PostToolUseFailure, [audit]);
  assert.equal(after.model, "opus[1m]");
  assert.equal(backupsIn(claudeDir).length, 1, "backed up like any other write");

  const bytes = fs.readFileSync(settingsPath, "utf-8");
  assert.equal(new HookInstaller(NO_CONTEXT, NO_LOG).syncSettingsIfNeeded(), false, "next activation: no-op");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), bytes, "…byte-identical");
  assert.equal(backupsIn(claudeDir).length, 1, "…and no further backup");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - the silent activation repair adds the audit entries");
}

// I3. Current audit.py but no audit.sh: settings get no audit entry while the
// wrapper is missing, the hook sync reports it stale and writes it, and only
// then does the activation repair register the audit entries.
async function testMissingAuditWrapperHeals(): Promise<void> {
  const { home, settingsPath } = tempSettingsHome();
  const extPath = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ext-"));
  fs.mkdirSync(path.join(extPath, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(extPath, "hooks", "hook.py"), "print('hook')\n");
  fs.writeFileSync(path.join(extPath, "hooks", "audit.py"), "print('audit')\n");
  const cg = path.join(home, ".claudegate");
  fs.mkdirSync(cg, { recursive: true });
  fs.copyFileSync(path.join(extPath, "hooks", "hook.py"), path.join(cg, "hook.py"));
  fs.copyFileSync(path.join(extPath, "hooks", "audit.py"), path.join(cg, "audit.py"));
  const win = process.platform === "win32";
  const hookWrapper = path.join(cg, win ? "hook.bat" : "hook.sh");
  const auditWrapper = path.join(cg, win ? "audit.bat" : "audit.sh");
  fs.writeFileSync(hookWrapper, "#!/usr/bin/env bash\n", "utf-8");
  const preOnly = computeSettingsPatch("", registeredCommand(home, "hook")).content;
  fs.writeFileSync(settingsPath, preOnly, "utf-8");
  const context = {
    extensionPath: extPath,
    globalState: { get: () => undefined, update: async () => undefined },
    extension: { packageJSON: { version: "9.9.9" } },
  } as never;

  const first = new HookInstaller(context, NO_LOG);
  assert.equal(first.registerHookInSettings(), false, "no audit entry while audit.sh is missing");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), preOnly, "settings untouched");
  assert.equal(first.getStatus().upToDate, false, "a missing audit wrapper is out of date");

  assert.equal(await first.syncHookIfNeeded(), "updated", "the sync heals the wrapper");
  assert.ok(fs.existsSync(auditWrapper), "audit wrapper written");
  assert.equal(first.getStatus().upToDate, true);

  assert.equal(new HookInstaller(context, NO_LOG).syncSettingsIfNeeded(), true, "now the audit entries register");
  const after = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
  assert.equal(after.hooks.PostToolUse[0].hooks[0].command, registeredCommand(home, "audit"));
  assert.equal(after.hooks.PostToolUseFailure[0].hooks[0].command, registeredCommand(home, "audit"));

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(extPath, { recursive: true, force: true });
  console.log("ok - a missing audit wrapper heals before the audit entries register");
}

// A write whose audit entry did not land fails verification and is rolled
// back to the exact pre-write bytes.
class AuditDroppingInstaller extends HookInstaller {
  protected writeFileAtomic(filePath: string, content: string): void {
    const parsed = JSON.parse(content);
    delete parsed.hooks.PostToolUseFailure;
    fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), "utf-8");
  }
}

function testAuditVerifyFailureRollsBack(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  fs.mkdirSync(path.join(home, ".claudegate"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claudegate", process.platform === "win32" ? "audit.bat" : "audit.sh"),
    "#!/usr/bin/env bash\n",
    "utf-8"
  );
  fs.writeFileSync(settingsPath, USER_CONFIG, "utf-8");

  assert.equal(new AuditDroppingInstaller(NO_CONTEXT, NO_LOG).registerHookInSettings(), false, "not reported as success");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), USER_CONFIG, "restored byte for byte");
  assert.equal(backupsIn(claudeDir).length, 1, "the backup is kept");

  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - a write missing an audit entry fails verification and rolls back byte for byte");
}

// I4. The trust watcher judges capture only: a removed audit entry is benign.
{
  const full = computeSettingsPatch("", CMD, AUDIT).content;
  const noAudit = JSON.parse(full);
  delete noAudit.hooks.PostToolUse;
  const edited = JSON.stringify(noAudit, null, 2);
  assert.equal(classifySettingsChange(full, edited, CMD), "benign", "audit entry removed → benign for capture");
  assert.equal(shouldWarnTrustInvalidation(full, edited, CMD), false);
  console.log("ok - removing an audit entry raises no capture warning");
}

// Final-review I1. Only a PreToolUse entry is "registered": the audit entries
// alone mention claudegate too, and must not make a removed capture entry look
// installed (the silent repair would then re-add it — a first-time install).
function auditOnlySettings(home: string): string {
  const full = JSON.parse(computeSettingsPatch(USER_CONFIG, path.join(home, ".claudegate", "hook.sh"),
    path.join(home, ".claudegate", "audit.sh")).content);
  full.hooks.PreToolUse = full.hooks.PreToolUse.filter((g: unknown) => !JSON.stringify(g).includes("claudegate"));
  return JSON.stringify(full, null, 2);
}
{
  const auditOnly = auditOnlySettings("/h");
  assert.ok(auditOnly.includes("claudegate"), "sanity: audit entries mention claudegate");
  assert.equal(isCaptureRegistered(auditOnly), false, "audit entries alone are not a capture registration");
  assert.equal(isCaptureRegistered(computeSettingsPatch("", CMD, AUDIT).content), true, "full install is registered");
  assert.equal(isCaptureRegistered(computeSettingsPatch("", CMD).content), true, "capture-only install is registered");
  assert.equal(isCaptureRegistered(USER_CONFIG), false, "foreign hooks only");
  assert.equal(isCaptureRegistered(""), false, "empty file");
  assert.equal(isCaptureRegistered("null"), false, "JSON null");
  assert.equal(isCaptureRegistered('{"hooks":{"PreToolUse":{"x":"claudegate"}}}'), false, "PreToolUse not an array");
  assert.equal(isCaptureRegistered('{ "hooks": claudegate'), true, "unparseable → substring fallback");
  assert.equal(isCaptureRegistered('{ "hooks": nope'), false, "unparseable without the word");
  assert.equal(classifySettingsChange(computeSettingsPatch("", CMD, AUDIT).content, auditOnly, CMD, AUDIT),
    "unregistered", "removing only PreToolUse is an uninstall");
  assert.equal(isRegistrationCorrect(auditOnly, CMD, AUDIT), false);
  console.log("ok - audit entries alone do not count as a capture registration");
}

function testAuditOnlySettingsIsNotRepaired(): void {
  const { home, claudeDir, settingsPath } = tempSettingsHome();
  fs.mkdirSync(path.join(home, ".claudegate"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claudegate", "hook.py"), "print('hook')\n");
  fs.writeFileSync(path.join(home, ".claudegate", "audit.sh"), "#!/usr/bin/env bash\n");
  const auditOnly = auditOnlySettings(home);
  fs.writeFileSync(settingsPath, auditOnly, "utf-8");
  const installer = new HookInstaller(NO_CONTEXT, NO_LOG);
  assert.equal(installer.getStatus().registered, false, "getStatus: not registered");
  assert.equal(installer.syncSettingsIfNeeded(), false, "the repair does not re-add a removed PreToolUse");
  assert.equal(fs.readFileSync(settingsPath, "utf-8"), auditOnly, "settings.json untouched");
  assert.deepEqual(backupsIn(claudeDir), [], "no backup churn");
  fs.rmSync(home, { recursive: true, force: true });
  console.log("ok - a settings file with only the audit entries is never auto-repaired");
}

// No Python: the sync writes the audit wrapper with the default command, shows
// its error once, and latches — the next focus-driven sync is a silent no-op.
class NoPythonInstaller extends HookInstaller {
  protected ensurePythonAvailable(): void {
    throw new Error("Python 3 is required but not found.");
  }
}

assert.equal(defaultPythonCommand("win32"), "python");
assert.equal(defaultPythonCommand("linux"), "python3");
assert.equal(defaultPythonCommand("darwin"), "python3");
console.log("ok - the no-Python wrapper fallback is python on Windows, python3 elsewhere");

async function testNoPythonSyncLatches(): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cg-nopy-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const extPath = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ext-"));
  fs.mkdirSync(path.join(extPath, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(extPath, "hooks", "hook.py"), "print('hook')\n");
  fs.writeFileSync(path.join(extPath, "hooks", "audit.py"), "print('audit')\n");
  const context = {
    extensionPath: extPath,
    globalState: { get: () => undefined, update: async () => undefined },
    extension: { packageJSON: { version: "9.9.9" } },
  } as never;

  const errors: unknown[] = [];
  // The test stub's window is a plain mutable object; the real typings are not.
  const win = vscode.window as unknown as { showErrorMessage: (...args: unknown[]) => unknown };
  const original = win.showErrorMessage;
  win.showErrorMessage = (...args: unknown[]) => { errors.push(args[0]); return undefined; };
  try {
    const installer = new NoPythonInstaller(context, NO_LOG);
    assert.equal(await installer.syncHookIfNeeded(), "installed", "hook.py still installed without Python");
    assert.equal(errors.length, 1, "the Python error shows once");
    const auditWrapper = path.join(home, ".claudegate", process.platform === "win32" ? "audit.bat" : "audit.sh");
    assert.ok(fs.existsSync(auditWrapper), "audit wrapper written with the default python command");
    if (process.platform !== "win32") {
      assert.ok(fs.readFileSync(auditWrapper, "utf-8").includes("python3 "), "default command is python3");
    }

    assert.equal(await installer.syncHookIfNeeded(), "none", "second sync is a no-op");
    assert.equal(errors.length, 1, "no second error pop-up");
  } finally {
    win.showErrorMessage = original;
  }

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(extPath, { recursive: true, force: true });
  console.log("ok - a sync without Python writes the audit wrapper and errors once per activation");
}

// A Windows machine where only `works` runs, driven from any OS.
function withWindows(works: string[], registered: string, body: (i: HookInstaller, settings: () => string, errors: string[]) => void): void {
  const { home, settingsPath } = tempSettingsHome();
  const cg = path.join(home, ".claudegate");
  fs.mkdirSync(cg, { recursive: true });
  fs.writeFileSync(path.join(cg, "hook.py"), "");
  fs.writeFileSync(settingsPath, computeSettingsPatch("", registered).content, "utf-8");
  class FakeWindows extends HookInstaller {
    protected runsPython(cmd: string): boolean { return works.includes(cmd); }
  }
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const win = vscode.window as unknown as { showErrorMessage: (...args: unknown[]) => unknown };
  const original = win.showErrorMessage;
  const errors: string[] = [];
  win.showErrorMessage = (m: unknown) => { errors.push(String(m)); return undefined; };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    body(new FakeWindows(NO_CONTEXT, NO_LOG), () => registeredCaptureCommand(fs.readFileSync(settingsPath, "utf-8"))!, errors);
  } finally {
    Object.defineProperty(process, "platform", platform);
    win.showErrorMessage = original;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// `python` is the Microsoft Store stub, as reported from the field.
function testWindowsPythonProbe(): void {
  const L = (c: string) => windowsLauncher(c, "hook.py");
  const bat = "C:\\Users\\me\\.claudegate\\hook.bat";
  for (const from of [L("python"), bat]) {
    withWindows(["py -3"], from, (i, settings, errors) => {
      i.checkPython();
      assert.equal(i.syncSettingsIfNeeded(), true, "re-registered with the interpreter that runs");
      assert.equal(settings(), L("py -3"));
      assert.deepEqual(errors, []);
    });
    withWindows([], from, (i, settings, errors) => {
      i.checkPython();
      i.syncSettingsIfNeeded();
      i.checkPython();
      assert.equal(errors.length, 1, "says so, once");
      assert.match(errors[0], /NOT being captured/);
      assert.equal(i.getHealth(), "no-python", "and the chip stays");
      assert.equal(settings(), L("python"));
    });
  }
  withWindows(["python", "python3", "py -3"], L("py -3"), (i, settings) => {
    i.checkPython();
    assert.equal(i.syncSettingsIfNeeded(), false, "a working registration is left alone");
    assert.equal(settings(), L("py -3"));
  });
  console.log("ok - Windows: falls back to py -3, and reports a machine without Python");
}

void (async () => {
  testWindowsPythonProbe();
  await testHookSyncHeals();
  await testNoPythonSyncLatches();
  await testMissingAuditWrapperHeals();
  testAuditVerifyFailureRollsBack();
  await testHookSyncInstallsAudit();
  testAutomaticWriteAddsAuditEntries();
  testAuditOnlySettingsIsNotRepaired();
  testUnreadableSettingsIsNeverOverwritten();
  testSymlinkedSettingsStaysASymlink();
  testVerificationFailureRestoresBackup();
  testWriteAbortsWhenBackupFails();
  testMalformedSettingsRefusedOnDisk();
  testAutomaticWriteIsBounded();
  testAutomaticWriteHealsStaleMatcherOnly();
  console.log("all hookInstaller tests passed");
})();
