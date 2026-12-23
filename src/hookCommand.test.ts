// The command registered in ~/.claude/settings.json, executed the way Claude
// Code executes it: as a string handed to a shell. Issue #2: the Windows
// registration was a raw `C:\Users\…\hook.bat`, which Git Bash (Claude Code's
// default hook shell there) reads as `C:Users…hook.bat` — exit 127 on every
// edit, nothing captured, and Verify Setup still green.
import * as assert from "assert";
import * as child_process from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  AUDIT_COMMAND_SHAPE,
  computeSettingsPatch,
  findGitBash,
  HookInstaller,
  hookShell,
  isCaptureRegistered,
  PRE_TOOL_MATCHER,
  registeredCaptureCommand,
  windowsLauncher,
} from "./hookInstaller";

const win = process.platform === "win32";
const py = win ? "python" : "python3";

// Every shell Claude Code may use on this machine.
const shells: Array<{ name: string; file: string; args: string[] }> = [];
if (win) {
  const bash = findGitBash();
  if (process.env.CI) assert.ok(bash, "Git Bash must be found on the Windows runner");
  if (bash) shells.push({ name: "Git Bash", file: bash, args: ["-c"] });
  shells.push({ name: "PowerShell", file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command"] });
} else {
  shells.push({ name: "sh", file: "sh", args: ["-c"] }, { name: "bash", file: "bash", args: ["-c"] });
}

// A home with a space and an accent: both broke a path-based command.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cg cmd ũ-"));
const project = path.join(home, "Đồ án");
const cg = path.join(home, ".claudegate");
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(cg, { recursive: true });
// A project file that shadows a stdlib module must not be imported.
fs.writeFileSync(path.join(project, "runpy.py"), "raise SystemExit(7)\n");
const target = path.join(project, "test.tex");
fs.writeFileSync(target, "before\n");
const env = { ...process.env, HOME: home, USERPROFILE: home };
const payload = JSON.stringify({
  session_id: "s", cwd: project, tool_name: "Edit", tool_input: { file_path: target },
});
const run = (s: (typeof shells)[number], command: string) =>
  child_process.spawnSync(s.file, [...s.args, command], { cwd: project, env, input: payload, encoding: "utf-8" });

for (const s of shells) {
  fs.copyFileSync(path.join("hooks", "hook.py"), path.join(cg, "hook.py"));
  fs.writeFileSync(path.join(cg, "workspace-roots.json"), JSON.stringify([project]));
  fs.rmSync(path.join(cg, "sessions"), { recursive: true, force: true });

  const r = run(s, windowsLauncher(py, "hook.py"));
  assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
  const sessions = fs.readdirSync(path.join(cg, "sessions")).filter((f) => f.endsWith(".json"));
  assert.equal(sessions.length, 1, `${s.name}: the edit was captured`);
  const files = JSON.parse(fs.readFileSync(path.join(cg, "sessions", sessions[0]), "utf-8")).files;
  assert.deepEqual(Object.values(files).map((f) => (f as { originalContent: string }).originalContent), ["before\n"], s.name);

  // Exit 2 from PreToolUse BLOCKS the edit, and `python missing.py` exits 2:
  // deleting ~/.claudegate must never stop Claude from editing.
  fs.rmSync(path.join(cg, "hook.py"));
  const gone = run(s, windowsLauncher(py, "hook.py"));
  assert.equal(gone.status, 0, `${s.name}: a missing hook.py is harmless: ${gone.stderr}`);
  console.log(`ok - the Windows launcher captures through ${s.name}`);
}
fs.rmSync(home, { recursive: true, force: true });

// `py -3`, the fallback interpreter, through the same shells.
if (win) {
  for (const s of shells) {
    const r = child_process.spawnSync(s.file, [...s.args, windowsLauncher("py -3", "hook.py")], { input: "{}", encoding: "utf-8", env: { ...process.env, USERPROFILE: os.tmpdir() } });
    assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
  }
  console.log("ok - the launcher runs with py -3");
}

// The old registration, through bash: the bug itself.
if (!win) {
  const old = child_process.spawnSync("bash", ["-c", "C:\\Users\\me\\.claudegate\\hook.bat"], { encoding: "utf-8" });
  assert.equal(old.status, 127);
  console.log("ok - the old raw-path command is not found by bash");
}

// Existing installs migrate, and the result is a fixed point.
{
  const hook = windowsLauncher("python", "hook.py");
  const audit = windowsLauncher("python", "audit.py");
  const old = computeSettingsPatch("", "C:\\Users\\me\\.claudegate\\hook.bat", "C:\\Users\\me\\.claudegate\\audit.bat").content;
  const { content, changed } = computeSettingsPatch(old, hook, audit);
  assert.equal(changed, true);
  const hooks = JSON.parse(content).hooks;
  for (const [event, command] of [["PreToolUse", hook], ["PostToolUse", audit], ["PostToolUseFailure", audit]]) {
    assert.equal(hooks[event].length, 1, `${event}: repaired in place, not duplicated`);
    assert.equal(hooks[event][0].hooks[0].command, command);
  }
  assert.equal(computeSettingsPatch(content, hook, audit).changed, false);
  assert.equal(isCaptureRegistered(content), true);
  assert.ok(AUDIT_COMMAND_SHAPE.test(audit));
  assert.ok(!AUDIT_COMMAND_SHAPE.test(hook));
  assert.equal(registeredCaptureCommand(content), hook);
  console.log("ok - a .bat registration migrates to the launcher in place");
}

{
  const group = (command: string) => ({ matcher: PRE_TOOL_MATCHER, hooks: [{ type: "command", command }] });
  assert.equal(registeredCaptureCommand(JSON.stringify({ hooks: { PreToolUse: [group("/other.sh"), group("/h/.claudegate/hook.sh")] } })),
    "/h/.claudegate/hook.sh");
  assert.equal(registeredCaptureCommand(JSON.stringify({ hooks: { PreToolUse: [group("/other.sh")] } })), null);
  assert.equal(registeredCaptureCommand("nope"), null);
  assert.equal(hookShell("linux").file, "sh");
  console.log("ok - the registered capture command is found among foreign hooks");
}

// Verify Setup runs the REGISTERED command, so a registration the shell cannot
// run is red even though hook.py itself is fine.
{
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "cg-verify-"));
  process.env.HOME = h;
  process.env.USERPROFILE = h;
  const dir = path.join(h, ".claudegate");
  const settings = path.join(h, ".claude", "settings.json");
  fs.mkdirSync(dir);
  fs.mkdirSync(path.dirname(settings));
  fs.copyFileSync(path.join("hooks", "hook.py"), path.join(dir, "hook.py"));
  const shown: string[] = [];
  const w = vscode.window as unknown as Record<string, unknown>;
  const saved = { i: w.showInformationMessage, w: w.showWarningMessage };
  w.showInformationMessage = w.showWarningMessage = async (m: string) => { shown.push(m); return undefined; };
  const verifyWith = (command: string): string => {
    fs.writeFileSync(settings, computeSettingsPatch("", command).content);
    const context = { extensionPath: process.cwd() } as never;
    new HookInstaller(context, { appendLine: () => undefined } as never).verify();
    return shown[shown.length - 1];
  };
  assert.match(verifyWith(windowsLauncher(py, "hook.py")), /✓ hook runs/);
  assert.match(verifyWith(path.join(h, "gone", ".claudegate", "hook.bat")), /✗ hook runs — fails in/);
  w.showInformationMessage = saved.i;
  w.showWarningMessage = saved.w;
  fs.rmSync(h, { recursive: true, force: true });
  console.log("ok - Verify Setup runs the registered command in the hook shell");
}
