# CLAUDE.md — ClaudeGate Developer Guide

## What This Project Does

ClaudeGate is a VS Code/Cursor extension that captures file changes made by Claude Code and presents them in a structured review panel. The user can accept or reject each change using VS Code's native diff editor.

Two detection paths are supported:
- **PreToolUse hook (authoritative for all Claude Code).** The `~/.claude/settings.json` `PreToolUse` hook fires before every Claude write — for **both** the terminal CLI **and** the in-editor Claude Code extension (confirmed: both run the same hook, so a GUI edit is captured with correct original content and the in-editor session's `session_id`). This is the primary, attributed capture path. The registered matcher is `PRE_TOOL_MATCHER` in `src/hookInstaller.ts` — `^(Write|Edit|MultiEdit|Bash)$`. `Bash` is in it because Claude also rewrites files through the shell (`sed -i`, `cat > f <<EOF`, a `python3` heredoc); `hook.py` extracts the target paths from `tool_input.command` and runs them through the same capture pipeline.
- **DocumentTracker (non-Claude fallback, off by default).** The filesystem watcher exists only to capture **non-Claude** agents (Cursor Composer, Codex) that don't run Claude's hooks; it cannot attribute edits, so it is disabled unless `claudegate.fileWatcher.enabled` is set.

---

## Architecture

```
Claude Code (terminal CLI)   Claude Code (in-editor ext)      Non-Claude agents
         │                            │                       (Cursor, Codex)
         └──────── PreToolUse hook ───┘                             │
              hook.py snapshots the original            DocumentTracker (opt-in,
                          │                              off by default) FS watch
                          │                                         │
                          └──────────────────┬──────────────────────┘
                                             ▼
                          ~/.claudegate/sessions/<workspace>.json
                                             │
                                    Claude Gate review panels
```

---

## Key Files

| File | Responsibility |
|---|---|
| `src/extension.ts` | Activation, command registration, status bar |
| `src/sessionManager.ts` | Read/write session JSON, file watcher, accept/reject/clear logic |
| `src/documentTracker.ts` | GUI extension support — snapshots docs, detects FS changes |
| `src/reviewPanel.ts` | `vscode.TreeDataProvider` for the three sidebar panels |
| `src/diffProvider.ts` | `TextDocumentContentProvider` for `claudegate:` URIs; `openDiff` helper |
| `src/decorationProvider.ts` | File explorer badge (`!`) for pending files |
| `src/hookInstaller.ts` | Installs `hook.py` + `hook.sh`, patches `~/.claude/settings.json` |
| `hooks/hook.py` | Python hook script — copied to `~/.claudegate/hook.py` at setup |
| `hooks/audit.py` | Capture-audit hook (`PostToolUse`/`PostToolUseFailure`, Bash only) — copied to `~/.claudegate/audit.py` beside `hook.py` |

---

## Session State Schema

Per-workspace session file at `~/.claudegate/sessions/<md5(workspacePath)>.json`:

```json
{
  "sessionId": "2026-05-31T10:00:00.000000+00:00",
  "status": "active | reviewed",
  "files": {
    "/absolute/path/to/file.ts": {
      "originalContent": "string | null",
      "reviewStatus": "pending",
      "sessionId": "string",
      "capturedAt": "ISO 8601 timestamp"
    }
  },
  "accepted": [
    {
      "id": "<decidedAt>::<path>",
      "path": "/absolute/path/to/file.ts",
      "before": "string | null",
      "after": "string | null",
      "decidedAt": "ISO 8601 timestamp",
      "sessionId": "string"
    }
  ],
  "rejected": {
    "/absolute/path/to/file.ts": {
      "id": "<decidedAt>::<path>",
      "path": "/absolute/path/to/file.ts",
      "before": "string | null",
      "after": "string | null",
      "decidedAt": "ISO 8601 timestamp",
      "sessionId": "string"
    }
  }
}
```

**Files (pending-only):**
- `files` contains only entries with `reviewStatus: "pending"` — unreviewed changes awaiting user decision.
- `originalContent: null` — Claude created this file (didn't exist before). Rejecting deletes the file.
- `originalContent` is the frozen "before" baseline. It is **not** advanced on accept; the next edit (via `hook.py`) re-snapshots the current on-disk content, so re-editing an accepted file appends a new pending entry with the new baseline.
- The entry is removed from `files` when it is accepted (appended to `accepted[]`) or rejected (stored in `rejected{}`).

**Accepted (persistent log):**
- `accepted` is an append-only array of every file the user has approved, with the before/after diffs that were accepted.
- Reversible: `revertAccepted(id)` removes the entry from `accepted[]` and re-adds it to `files` as pending (the frozen `before` becomes the new baseline).

**Rejected (latest per file):**
- `rejected` is a map of `path → ReviewRecord`, storing only the latest rejected change per file.
- Reapplicable: `reapplyRejected(path)` copies the `rejected[path]` entry back to `files` as pending with its frozen `before` baseline.

**`excludeCleanupDone` (one-time latch):**
- Set once `SessionManager.cleanupExcludedOnce()` has removed every pending entry matching `claudegate.exclude` — the backlog pre-1.16.0 hooks captured and the panel only hid. It runs on the first load of a session without the flag and never again, so an entry hidden by a pattern added *later* stays in the session and returns if the pattern is removed (the promise "Exclude This Folder" makes). `mergeFreshCaptures` ORs it across writers; `hook.py` preserves it on rewrite and sets it on sessions it creates, since it never captures excluded files.

**Size limits (issue #5: a 2.69 GB session made every hook run take gigabytes):**
- `hook.py` never parses a session over `MAX_SESSION_BYTES` (100 MB; `json.load` needs about twice the file). It moves it to `~/.claudegate/oversized/<hash>.<ms>.json` (logged `session-set-aside`) and starts a new one. `audit.py` never reads one either; that call's misses are `uncertain`.
- The extension can read up to Node's string limit (~512 MB). Past it, it moves the file the same way. Below it, `dropLargePending()` removes pending entries whose baseline is over the 2 MB capture cap and names them.
- A set-aside file is never deleted by us. The extension reports it once per activation until the user deletes it.

**Session lifecycle:**
- `status: active` — session has pending files.
- `status: reviewed` — set automatically when `files` is empty.
- The workspace hash is `MD5(path.resolve(workspacePath))` (lowercased on Windows). Both `hook.py` and `SessionManager` use the same algorithm so they always agree on the filename.

---

## Claude Code Hook Input Schema

`hook.py` receives this JSON on stdin for each `PreToolUse` event:

```json
{
  "session_id": "string",
  "transcript_path": "/path/to/transcript",
  "cwd": "/absolute/working/directory",
  "hook_event_name": "PreToolUse",
  "tool_name": "Write | Edit | MultiEdit | Bash",
  "tool_input": {
    "file_path": "relative or absolute path to target file (Write/Edit/MultiEdit)",
    "command": "the shell command string (Bash)"
  }
}
```

**Hook behavior:**
- A `Bash` payload carries `command` instead of `file_path`. The hook first asks whether the command can plausibly write at all (redirection, `sed -i`, `tee`, `cp`/`mv`, `patch`, `git apply|checkout --|restore`, in-place formatters, …) and exits immediately if not — no filesystem work, no log spam for `ls` or `go build`. Otherwise it harvests candidate target paths from the command and runs **each one through the same pipeline** as a `file_path`. Harvesting leans liberal — a missed path is an uncaptured edit — but **not unboundedly so**, because a bogus capture is not free: it costs a session-file write, a full reload (multi-MB on a busy workspace), a reconcile, the prune, and a second write + reload. The guards below keep the false-positive rate down. The file-name and pathspec guards apply *only* to speculative candidates, never to an explicit redirection or in-place-tool target (`cat > Makefile` still captures `Makefile`):
  - **Speculative candidates must plausibly name a file** (`_names_a_file`): an existing file on disk, or a basename of a kind people write — a *known* extension (`_KNOWN_EXTS`, lower- or upper-case only), a known dotfile, or a known bare name like `Makefile`. "Has any extension" was not enough: in a heredoc of Go code `ASvc.GetThing`, `filepath.SkipDir` and `acme.order.ops` all have one. This is what stops a Go module path (`github.com/acme/schema-lib`) or a dotted identifier becoming a pending entry. `paths_from_command(command, cwd)` takes the tool call's `cwd` for the existence probe; without it, extensionless speculative candidates are dropped rather than resolved against the *process* cwd, which is not the session's directory.
  - **Never a path, explicit or not** (`_plausible`): leading/trailing whitespace (a fragment of a sed script), a `:` other than a drive letter (`HEAD~1:f.go`, `host:/tmp/x`), a `..` that is not a whole segment (`base..HEAD`), a `%` (`"%s/go.mod"`).
  - **sed/perl scripts are not targets** (`_script_tool_files`): without `-e`/`-f` the first sed operand is the script.
  - **A descriptor duplication (`2>&1`, `<&0`, `>&-`) is not a separator.** `&` is one, so `2>&1` used to split its segment and a heredoc opened after it (`python3 - 2>&1 <<EOF`) was attributed to a segment whose only word was `1` — its body was dropped. `_lex` now consumes `>&`/`<&` followed by a digit or `-` and emits no token; `&>log`, background `&` and `&&` are unchanged.
  - **The lexer honours backslash escapes**, and **each heredoc body is lexed apart from the shell around it**. Before, `\"` ended a double-quoted sed script and spilled its prose into a dozen one-word "files"; and a Python body's quoting could misalign pairing so far that the real `sed -i … f.sh` *after* the heredoc was never seen. Body words are never read as commands of the outer shell (so an `ssh host 'bash -s' <<EOF` body is not captured locally); whether they are harvested at all depends on what the body feeds (next bullet). Measured by replaying 25,553 real `Bash` commands: candidates with nothing on disk fell from 5,414 to 3,775, while candidates naming a real file rose from 3,942 to 4,125.
  - **A redirection target comes from the shell tokens, never the raw text** (`_redirect_targets`). It is the one candidate that skips every guard, and a regex over the raw text also matched each `>` inside a heredoc body or a quoted string — Go's `age > time.Minute`, SQL's `created_at > to_timestamp(…)` in `psql -c "…"`, JS in an `sd` argument — so each became a pending entry. A subshell's closing `)` is stripped from the target (`(… > app.pid)`).
  - **A local `sh|bash|zsh -c SCRIPT` is scanned as a command of its own** (`_shell_c_script`), behind any wrappers (`nohup`, `setsid`, `systemd-run …`), so `sh -c './job > out.log'` captures `out.log`. Only its explicit targets are taken — its other words are mostly the program being run. Not behind `ssh`/`docker`/`kubectl`: that file is on another machine.
  - **`sd FIND REPLACE FILES…` is an in-place writer** (`_sd_targets`) — it needs no flag, unlike sed; `-p`/`--preview` and stdin use write nothing. Before, an `sd` edit counted only when something else in the command happened to look like a write.
  - Replaying 29,666 real `Bash` commands with these three: candidates naming a real file rose from 9,582 to 9,765, candidates with nothing on disk fell from 5,707 to 5,421.
  - **A heredoc body is harvested only when something runs it** (`_heredoc_runs_code`). The body of `cat > f <<EOF` / `tee f <<EOF` is f's *content*: the paths it mentions are text, and harvesting them made a pending entry of every path quoted in a plan and every fixture path in a test file being written. A body is harvested (Tier 2c words, Tier 1 `open(…,'w')`, quoted literals) only when:
    - its pipeline, from the command it feeds onward, reaches an interpreter on `_INTERPRETER_RE` (`python3 -`, `node`, `bash -s`, `cat <<EOF | python3`; version suffixes allowed). Detection (`_segment_runs_code`) strips a glued `(`, `$(` or backtick, walks past runners (`sudo -u x`, `uv run`, `timeout 30s`), flags, a flag's value and `env FOO=1`. Runners are an open set (`conda run -n env`, `flock /tmp/l`, `mise exec --`), so an unrecognised word does not end the search: a non-shell interpreter later in the segment still harvests. Only the `"shell"` verdict — which scans the body for explicit targets — requires the shell in command position. A command substitution is judged from where it opens (`echo $(python3 - <<EOF`); an assignment holding one (`OUT=$(python3 - <<EOF`) counts as undetermined;
    - it lists files for a writer: the redirect of a loop's `done`, or a pipeline through `xargs`, `parallel`, `while read`, or an in-place tool (`_feeds_file_list`) — but not `tee`/`sponge`, whose stdin is content;
    - the file it writes (by redirect or `tee`, anywhere in its pipeline) is run later in the same command as a script (`_scripts_run_by`): `python3 gen.py`, `./gen.sh`, `source`, `python3 -m gen`, `go run x.go`, `make` for a Makefile, or — with no interpreter in sight — any operand with a script extension (`uv run gen.py`). Commands that only read or stage a file (`cat`, `git add`, `chmod`; `_NEVER_RUNS`) do not count, and a file passed as *data* (`python3 render.py notes.body`) is not run;
    - or the feeder cannot be determined (`$PY - <<EOF`), because a missed capture is worse than a phantom.
    Anything else — `cat`, `tee`, `psql`, `git commit -F -` — yields only the command's explicit targets. A body fed to a local shell reading its script from stdin (`bash -s`, bare `bash`; not `bash deploy.sh`) is also scanned as a script of its own, like `sh -c`, so its `sed -i f` is an explicit target resolved through its own `cd`s; its words after its first `cd` are not harvested at the outer directory. Remote runners stay excluded. Several heredocs opened on one line (`cat > a <<A; python3 - <<B`) each get their own body, in order.
  - **An explicit target with a variable is expanded or logged.** A redirection or in-place-tool target goes through `_expand_vars` with the literal assignments in force at its segment (`S=out; cat > $S/a.md`). Assignments are kept as a per-variable history looked up by segment index (`_EnvAt`) — a dict snapshot per segment was quadratic. `export`/`local`/`readonly`/`declare` assignments are recorded; `unset`, `read` and `for` make a variable unknown; a prefix assignment in front of a command (`F=a.go make`) does not persist. A target that cannot be expanded (`cat > $T/x`, `$(mktemp)`, a loop variable) is not captured and is logged once as `skip-unknown-var <raw token>`, truncated to `MAX_CANDIDATE_LEN` with newlines escaped; speculative words never are.
  - Replaying 23,244 real `Bash` commands with these two: from the heredoc rule alone, candidates with nothing on disk fell from 2,139 to 1,790 and candidates naming a real file fell from 8,177 to 8,085 — each of the 94 dropped existing files was inspected and every one was a mention inside file content or prose, never a write target. Variable expansion then raised candidates naming a real file to 8,414 (and nothing-on-disk to 2,508: files those expanded writes created that have since been deleted).
  - **`git` arguments must be pathspecs, not treeish** (`_pathspec_shaped`): with no explicit `--`, `git checkout origin/main` / `git reset --hard origin/release-1.4` name refs. Everything after a `--` is still taken verbatim as a path.
  - **History operations, codegen and archive extraction never capture — maintainer's rule** (`_implicit_op`). A capture means "Claude changed this file and the user should review it". `git pull`/`merge`/`rebase`/`cherry-pick`/`revert`/`switch`, `stash pop|apply`, `reset --hard`, a branch `checkout`, `go generate`, `make`, `protoc`/`sqlc`/`swag`/`buf`, `unzip` and `tar x` bring in other people's changes or rewrite files without naming them, so they yield no candidate and are logged once per command as `skip-implicit <cmd> <sub>`. `stash pop` and a branch `checkout` used to count as "writes, names nothing", which switched on the speculative pass over the whole command; they no longer do. The explicit pathspec forms (`git checkout -- f`, `git restore f`, `git apply p`) still capture, and so does anything else in the same command (`git pull && sed -i … f.go` captures `f.go`). Do not relax this to capture what a pull changed, even when it would be cheap. **When a command contains any implicit operation, its speculative pass (Tier 2c) does not run at all** — shell words, heredoc bodies, `-c` literals: those words may name what the pull or generator rewrote, and a baseline taken before the op would mix upstream changes into the review. Redirect targets of the implicit segment itself (`make gen > out.go`) are its output and are skipped too. Explicit targets in *other* segments (`git pull && sed -i … f.go`, `> f`, `rm f`, a manifest) are still captured; the known trade-off is that their baseline predates the op, so their diff can include what the pull changed in that file. **By ruling, Claude's own speculative writes in such a command are dropped too**: `git pull && python3 - <<'PY'` with `open('f','w')` captures nothing from the body, because finding `f` is speculation and speculation is off. An op counts wherever it sits in the segment: inside a subshell or a substitution (`(cd d && git pull)`, `OUT=$(git pull)`, `` echo `git stash pop` ``) and behind wrappers that carry their own options (`xargs -n1 git pull`, `watch -n 5 make gen`). Also implicit: `npm|pnpm|yarn|bun run build` / `build:*`, `bsdtar -x`, `7z|7za x`, `gunzip`, `gzip -d`; a whole-tree or directory pathspec (`git checkout -- .`, `git restore .`, `-- src/`), `git stash` (push), `git clean`, `git am`, `npm|pnpm|yarn|bun run gen*`, generators behind `timeout`/`nice`/`npx` (and `mockgen`, `stringer`, `prisma`, `wire`, …), and `git checkout X` without `--` when X is not an existing path (a branch). Deletions we cannot name — `find … -delete`, `find -exec rm`, `xargs rm` — log `skip-unsupported`; `unlink F` and `shred -u F` are deletions like `rm`.
  - **Deletions are targets** (`_deletion`, `_walk_files`). `rm` (any flags) and `git rm` operands are captured before they go, so the entry's disk state is "missing"; Reject writes the baseline back (the extension's `atomicWrite` and the app's restore both recreate parent directories). The extension's diff shows such an entry against an empty `claudegate:` side (`deletedUri`, `?deleted=1`), titled `(deleted · −N lines)`, in both `openDiff` and Review All Pending — opening the missing `file:` URI gave VS Code's "unable to open" pane with a Create File button (`zzDeletedFile.itest.ts`). Only a file that exists counts — capturing a missing one would record a "new file" that never was. `git rm --cached` removes nothing on disk and is not a target. A glob operand (`rm *.go`) is logged `skip-glob`, since nothing here expands it. Anything under `.git/` is never touched, and a symlink operand is skipped (rm removes the link, not a file we could restore). `rm -r DIR` hands DIR to `main()`, which walks it only when it lies inside a registered root (else `skip-no-root`) and is not itself excluded (else `skip-excluded`), pruning excluded subtrees as it goes, never following a symlink, never entering `.git`, never crossing onto another filesystem (`st_dev`). A command captures at most `MAX_FILES_PER_COMMAND` (50) files in all, candidates included; a directory that does not fit in what is left contributes nothing, and all such are logged on one line — `skip-too-many <dir> >N`, or `skip-too-many <first>..<last> (N dirs)` for several. The walk stops at the cap or once the command has looked at `_WALK_ENTRY_CAP` entries in all — one budget shared by every walk of the command, so `rm -rf a b c …` of large trees costs one budget, not one per directory. `rm -- -x` removes the file `-x`, captured as `./-x`. A deletion, like the other new explicit writers below, does **not** switch on the speculative pass for the rest of the command.
  - **Captures are batched, size-limited and accounted for.** `main()` prepares every target first (`_prepare`: root, exclude, read) and then records them with one lock, one load and one save per session file (`_commit`) — per-file saves made `rm -rf` of ten directories cost 7 s on a 2 MB session; it is now ~50 ms. A file over `MAX_CAPTURE_BYTES` (2 MB) is never captured, on any path including `Edit`/`Write`: it is `stat`ed before it is read and logged `skip-too-large <path> <size>` — its baseline would otherwise sit in the session the extension re-parses on every change. Whenever a cap cuts candidates off — `MAX_CANDIDATES`, the operand budget, the directory cap, in any tier — the command logs one `skip-budget <n> dropped (first: <tok>)` line, so truncation is never silent.
  - **Commands that name their output are targets** (`_named_writes`): `curl -o F` / `--output[=]F` (option clusters like `-sSLo F` included), `curl -O URL` as the URL's basename (`-J`, or a URL with no file name, is logged `skip-unknown-name`), `wget -O F` / `--output-document[=]F`, both sides of `git mv A B` (not `-n`), and the link of `ln [-s] T L`. `-` and `/dev/null` are never targets. **`ln` captures only a link that does not exist yet**: Reject restores through a symlink (`atomicWrite` follows it), so capturing an existing `L` would write `L`'s old content into the new link's *target*; a new link is rejected by unlinking it, which is safe. Replacing an existing path logs `skip-link-replace`, and `ln … DIR` / `ln -t` log `skip-unknown-name`. `curl --output-dir D` places both `-o` and `-O` files under D. When a `mv`, or a `cp -a|-P|-d|-R`, copies a symlink, its destination becomes a link: it is not captured (by any tier) and logs `skip-link-replace`, for the same Reject-through-the-link reason. A link *to* a directory, and a `git mv` of a directory (either side), capture nothing — there is no file content to review, and the entry would only be pruned as an unreadable "new file". Plain `wget URL` is out of scope: its file name is only known at run time.
  - **Package commands capture the manifests they rewrite** (`_manifest_files`): `go mod tidy` / `go get` → `go.mod`, `go.sum`; `npm install|i|add|remove|uninstall|update` → `package.json`, `package-lock.json`; likewise `pnpm` (`pnpm-lock.yaml`), `yarn` incl. bare `yarn` (`yarn.lock`), `bun` (`bun.lock`/`bun.lockb` — the binary one meets the binary skip), `cargo add|remove|update` (`Cargo.toml`, `Cargo.lock`), `uv add|remove|lock|sync` and `poetry add|remove|lock` (`pyproject.toml` + lock). Only files that exist now are captured — a lockfile the command creates is left alone. The directory is the segment's own, or the one named by `--prefix`/`-C`/`--cwd`/`--dir`/`--directory`/`--project` (`--manifest-path` → its directory). A global install (`-g`) touches no project and captures nothing. From the command's directory the hook walks up to the nearest directory holding the manifest, never above the registered root (`_project_root`), so `cd src/sub && npm install` finds the package. Known option values before the subcommand are skipped (`npm --loglevel warn install`), and `npm -w X` captures `X/package.json` and the root lockfile.
  - **JavaScript writes count like python's `open(…,'w')`** (`_NODE_WRITE_RE`): `writeFileSync`, `writeFile` (incl. `fs.promises`), `appendFile[Sync]`, `createWriteStream`, `Bun.write`, `Deno.writeTextFile`/`writeFile` only inside the script a JS runtime actually runs — the argument of `-e`/`--eval`/`-p`/`deno eval`, or a heredoc body fed to `node`/`nodejs`/`tsx`/`ts-node`/`deno`/`bun` (`_node_script_writes`) — so `grep 'writeFileSync(' src/` and `node build.js && grep -n "writeFile(" f` are not writes, and neither is a call right after a JS quote (`console.log('writeFile(')`). Its path-shaped string literals are then harvested by the same rules as python's.
  - Replaying 23,572 real `Bash` commands against v1.17.0 (`main`): candidates naming a real file went from 8,567 to 8,418 and candidates with nothing on disk from 2,538 to 2,526. Every one of the 237 existing-file candidates no longer produced sits in one of the 949 commands that contain an implicit operation — the speculative harvest those commands used to run is gone by the maintainer's rule; no other command lost a candidate. Of those 949, 201 still capture something, and none of it is speculative (checked against the same hook with Tier 2c disabled: identical candidates). Notes per replay: `skip-implicit` 949, `skip-glob` 152, `skip-unsupported` 8, `skip-unknown-name` 2. New deletion candidates are undercounted by any replay, since a file a replayed `rm` removed is no longer on disk.
- `file_path` may be relative to `cwd`. The hook resolves it to an absolute path before storing.
- **A relative shell target resolves against the directory the command actually runs in, not `tool_input.cwd`.** `_segment_cwds` walks the segments in order and tracks `cd`, so `cd sub && sed -i x.go` captures `<cwd>/sub/x.go`. Order matters — in `sed -i a.go && cd sub`, `a.go` predates the `cd`. Three rules keep this from doing harm:
  - **A heredoc body is data, not shell** (`_heredocs`). Plans and docs are written with `cat >> plan.md <<'PLAN'` and their bodies quote shell examples; one real command carried seven `cd svc-lib` lines of prose. Honouring those stacked them up and sent every later candidate into `<root>/svc-lib/svc-lib/…`, which turns *correct* captures into phantoms. Candidates harvested from a body that runs (the python heredoc is the main shell-capture path) resolve against wherever the heredoc was opened.
  - **A destination we cannot compute makes the directory unknown, and unknown is sticky.** `_expand_vars` substitutes only literal `VAR=value` assignments seen earlier in the same command (`W=/tmp/wt-x` then `cd "$W"` — the shape these commands are actually written in). `$(pwd)` and anything fancier are *not* resolved. A name the command never assigns may fall back to the hook's own environment, guarded (`_env_fallback`): `cd $PROJ_PATH && cat > features/x/commits.yaml` — `PROJ_PATH` exported from the user's shell rc, so the hook sees the value Claude's shell does — was logged `skip-unknown-cwd` and the edit lost, about a dozen real edits in two days. The fallback applies only to a `cd` destination or an explicit write target (never a speculative word), and only when no earlier part of the command assigned, unset, read or looped over the name (a local assignment wins even when it is itself unknowable), the value is absolute, and the expanded path passes its guard — for `cd` an existing directory, for a target an existing parent directory or a path inside a registered workspace root. Once the command loads variables we cannot see — `source`/`.`, `eval`, `set -a`, `export $(…)`, `direnv` — the fallback is off for the rest of it (`_loads_unseen_env`), and `printf -v`, `mapfile`, `getopts` count as assignments. `PWD`, `OLDPWD`, `TMPDIR`, `SHLVL`, `_` and `CLAUDE*` never fall back: they describe the hook's process, not the session's shell. **`HOME` is excluded by ruling, not by necessity**: `cd ~` is not resolved either (`_apply_cd` treats a leading `~` as unknowable), so allowing `$HOME` alone would make `cd $HOME` and `cd ~` disagree; and a `$HOME/…` target outside every root is dropped at capture (`skip-no-root`) anyway, so there is little to gain. Enable both together, or neither. Replaying 23,469 real `Bash` commands against v1.17.0 (the replay process's own environment standing in for the hook's): one exported name falls back, in 97 commands; candidates naming a real file rose from 8,502 to 8,522, candidates with nothing on disk stayed at 2,512, and nothing was lost. Once the directory is unknown, `main()` drops the relative candidate and logs `skip-unknown-cwd` rather than guessing.
  - **`_apply_cd` gives up past `PATH_MAX`.** A chain of relative `cd`s grows the path each step and `normpath` over it is quadratic — 120 ms for one 64 KiB command, on a hook that runs synchronously before every Bash call.

  Without this, `cd <subdir> && <write>` — the normal shape of a write in a repo of submodules — recorded a path with no file behind it. That entry read as a no-op, the settle-window reconcile pruned it, and the edit never reached the pending panel: `hook.log` said `captured` while the panel stayed empty. One workspace had lost 47 captures this way. Verified by replaying 9,091 real `Bash` commands through the old and new scanners: 266 newly resolve to a file that exists, and nothing that used to resolve correctly stopped doing so.
- **`claudegate.exclude` is honoured by the hook, not only by the panel.** The extension writes each window's active globs to `~/.claudegate/excludes.json` (`{ "<root>": [globs] }`, merged across windows like `workspace-roots.json`; `src/excludeSync.ts`), and `capture_file` skips a match with `skip-excluded` before reading it. Before, exclude was display-only: a workspace excluding `.superpowers/sdd` carried 154 invisible pending entries out of 263, each still costing a session write and reload. The matcher in `hook.py` is a port of `src/excludeMatcher.ts`; `hooks/tests/exclude_cases.json` runs against both, so add a case there whenever either changes. Entries captured before a pattern existed stay in the session, hidden, as before.
- If the file is **already pending**, the hook leaves it untouched (preserves the frozen baseline).
- Otherwise (no entry yet, or — for legacy/pre-migration sessions — a non-pending entry) the hook creates a fresh pending entry with the current on-disk `originalContent`. The hook only ever writes `files`; the extension owns `accepted`/`rejected`, and accept/reject remove the entry from `files`, so on a current-model session a re-edit simply finds no entry and creates a new pending one.

---

## Capture-Audit Hook (PostToolUse / PostToolUseFailure)

`hooks/audit.py` runs **after** each `Bash` call and records what the call really
changed, so missed shell captures can be measured. `HookInstaller` registers it
next to the capture hook, through the same `computeSettingsPatch` and guarded
write:

```json
"PostToolUse":        [{ "matcher": "^Bash$", "hooks": [{ "type": "command", "command": "~/.claudegate/audit.sh" }] }],
"PostToolUseFailure": [{ "matcher": "^Bash$", "hooks": [{ "type": "command", "command": "~/.claudegate/audit.sh" }] }]
```

(`audit.bat` on Windows; `POST_TOOL_MATCHER` and `AUDIT_EVENTS` in
`src/hookInstaller.ts`.) A Bash command that exits non-zero fires
`PostToolUseFailure` **instead of** `PostToolUse`, so registering only the latter
would orphan the in-flight record of every failed command.

**Verified 2026-11-26 against https://code.claude.com/docs/en/hooks** (the old
`docs.claude.com/en/docs/claude-code/hooks` URL 301s there):
- `PostToolUseFailure` exists ("After a tool call fails") and matches on tool name, like `PreToolUse`.
- Its stdin carries the same `tool_name`, `tool_input` and `tool_use_id` as `PostToolUse`, plus `error` (first line `Exit code N` for Bash), optional `is_interrupt` and `duration_ms`.
- It does **not** fire for calls rejected before execution (validation failure, permission denial), and cancelling a running tool fires neither event. Those calls leave an in-flight record with no audit row.

How the installer handles these entries:

- **Ownership.** An audit entry counts as ours by **command shape**: `AUDIT_COMMAND_SHAPE`, which is `[\\/]\.claudegate[\\/]audit\.(sh|bat)$`. It never goes by the matcher or by a `claudegate` substring, so a foreign `/x/claudegate/lint.sh` PostToolUse hook is never rewritten.
- **Malformed shapes.** If `hooks` is not a plain object, or an event we touch is not an array, the patch is refused (`parseError` + `shapeError`, with its own "hooks entry ClaudeGate doesn't understand" message). It is neither thrown nor replaced. `null` holds no data, so it counts as absent and is replaced.
- **Missing wrapper.** Settings get the audit entries only once `audit.sh`/`audit.bat` exists, because an entry pointing at a missing wrapper would fail on every Bash call. A missing wrapper counts as out of date, so the hook sync writes it. The silent activation repair (`syncSettingsIfNeeded`) then adds the entries to an existing install.
- **No Python.** If a hook sync finds no Python, it still writes the audit wrapper with the default `python3` command and latches for the rest of the activation. The error pop-up shows at most once, and **Setup Hook** clears the latch.
- **Wrapper generation.** The wrappers are generated like `hook.sh`. They exit 0 when `audit.py` is absent, because `python` on a missing file exits 2, and a PostToolUse hook that exits 2 sends its stderr to Claude after every Bash call.
- **Trust watcher.** `watchSettingsForTrustInvalidation` judges the **capture** registration only. Removing or editing an audit entry is benign and raises no warning.
- **"Registered" means a capture entry.** `isCaptureRegistered(raw)` (a port of the app's `registered()` in `core/src/capture.rs`) is true only when some `hooks.PreToolUse` group mentions `claudegate`; `getStatus`, `isRegistrationCorrect`, `classifySettingsChange`, the not-registered warning and Verify Setup all use it. A bare `raw.includes("claudegate")` also matched the audit entries, so a user who removed only the PreToolUse entry still read as registered and the silent repair re-added it — a first-time install it must never perform. The substring test survives only as the fallback for a file that does not parse. Verify Setup also reports whether `audit.py` and the audit wrapper are present.

What `audit.py` counts, and what it never does:

- **A review decision in the window is `covered`.** Sessions are indexed for `rejected[path].decidedAt` and every `accepted[].decidedAt`, as well as `files`. A changed path whose latest decision is at or after the call's start minus `WINDOW_SLACK_MS` counts as `covered`, never `missed`: a reject or reapply (extension or app) writes the file itself and drops it from `files`, and an accept drops a path that was pending — and so covered — when the call began. The trade-off: a genuine uncaptured Bash write to a file the user also decided on during that same call is not reported.
- **Budgets.** The walk stops at `SCAN_BUDGET_MS` (150 ms, the spec's hard stop). The whole run — walk plus `git check-ignore` — stops at `RUN_BUDGET_MS` (300 ms); each `git check-ignore` call gets `min(GIT_TIMEOUT_S, what is left)`, and files git could not be asked about in time are `uncertain`, never `missed`.
- **Never walked:** `~/.claudegate` and `~/.claude` (Claude Code's transcripts and todos change on every call), each as spelled and as resolved (`default_skip_paths()`), so a workspace containing `$HOME` does not list them as misses.
- **Redaction** of `commandHead` covers `--password`, `--passwd`, `--token`, `--secret`, `--api-key`/`--api_key` (also with a prefix: `--db-password`, `--access-token`) in both `=X` and space-separated `X` forms, plus the header, URL-userinfo, `*_TOKEN=` and glued `mysql -pX` forms. `-p X` is left alone: to mysql that is a prompt followed by a database name.
- **Audit file names** are `md5(normcase(abspath(root))).jsonl`, pinned as literals in `hooks/tests/audit_hash_cases.json`, which the Desktop app's `core/tests/audit.rs` reads too.

**Measuring capture: `hooks/tools/audit_report.py`.** `audit.py` appends one JSON line per Bash call per innermost root to `~/.claudegate/audit/<md5(root)>.jsonl` (rotated to `.1` at 5 MB). Run `python3 hooks/tools/audit_report.py [--days N] [--root PATH]` for a per-day table, a total, and the top 20 two-word command prefixes with misses. It is a dev tool: `.vscodeignore` excludes `hooks/tools/**`, while `hooks/audit.py` ships.
- `recall = captured / (captured + missed)`, `precision = captured / (captured + phantom)`. It sums the `*Count` fields, not the lists (capped at 200 entries).
- `background` lines are skipped; `truncated` lines (the scan ran out of budget) still count in every total and in the command ranking, except `phantom` (an unseen change is no reliable phantom), and the report then flags recall as a lower bound and precision as excluding their phantoms; days are bucketed in local time and `--days N` (at least 1) is a rolling cutoff, not N calendar days; a corrupt line is skipped; `.jsonl` and `.jsonl.1` are both read.
- **Blind spots:** an mtime scan cannot see deletions, or moves/copies that keep mtime. A call rejected before it runs, or cancelled mid-run, leaves an in-flight record and no audit line, so it never appears in the report.
- The no-Python fallback for the audit wrapper is `defaultPythonCommand()`: `python` on Windows, `python3` elsewhere.

**Known risk, deliberately unchanged: PreToolUse ownership is a substring rule.** A
PreToolUse group counts as ours when its JSON contains `claudegate` anywhere. So a
foreign PreToolUse hook whose command merely contains that word (say
`/opt/claudegate-tools/lint.sh`) would have its command and matcher rewritten to
ours, which hijacks it. It stays this way for parity with ClaudeGate Desktop's
capture-status detection, which uses the same rule. Tightening it to a command
shape has to change both apps together. A group that mentions claudegate only
outside a `command` field is not rewritten; ours is appended beside it.

## DocumentTracker (GUI path)

`src/documentTracker.ts` provides GUI extension support without hooks:

1. On `start()`: snapshots all currently open documents (`vscode.workspace.textDocuments`).
2. On `onDidOpenTextDocument`: snapshots newly opened documents — this is the "before Claude edits" capture point.
3. On `FileSystemWatcher` `onDidChange` / `onDidCreate`: if the changed file has a snapshot and is not already in the session, calls `sessionManager.trackFileChange(filePath, originalContent)`.

**Ignored paths**: `node_modules`, `.git`, `dist`, `build`, `out`, `target`, `vendor`, `__pycache__`, and other generated directories are skipped to avoid thousands of spurious events when Claude installs dependencies.

**Coexistence with hook**: whichever path fires first for a file owns it. The other path skips any file already present in the session.

---

## Development Setup

```bash
# Install dependencies
npm install

# Compile TypeScript (with source maps)
npm run compile

# Watch mode (auto-recompile on save)
npm run watch

# Type-check without emitting
npm run typecheck
```

Press **F5** in VS Code to launch the Extension Development Host.

To test the hook manually:

```bash
echo '{"tool_name":"Write","cwd":"/tmp","tool_input":{"file_path":"test.txt"}}' \
  | python3 hooks/hook.py
ls ~/.claudegate/sessions/
```

### Testing

- `npm test` runs `test:unit` (TS) + `test:hook` (Python `unittest` in `hooks/tests/`).
- Unit tests are plain `assert` + `console.log("ok - …")`, bundled per-file by esbuild and run with node. **Each new `src/*.test.ts` must be appended to the `test:unit` script in `package.json`** or it won't run.
- Tests that import VS Code-dependent modules bundle with `--alias:vscode=./src/test-stubs/vscode.ts`; isolate `~/.claudegate` via `process.env.HOME = fs.mkdtempSync(...)`.

### Integration tests: driving a real VS Code

`src/test-stubs/vscode.ts` is 89 lines. It proves the logic is right; it can
never prove that VS Code does what we assumed. Everything that only breaks in a
real editor — a command registered with the wrong argument shape, a tree view
that never refreshes, a diff that opens on the wrong side, an activation event
that does not fire — is currently caught by hand, with `MANUAL-TEST-1.3.0.md`
and a human clicking. Integration tests automate exactly that checklist.

**How it works.** `@vscode/test-electron` downloads a real VS Code, launches it
with this extension loaded from source and a workspace folder open, and then
`require`s one module of ours **inside the extension host**. In that module
`import * as vscode from "vscode"` is the real API, not the stub — so the test
sees what a user sees.

Three processes, and it matters which code runs where:

| Where | File | Can use |
|---|---|---|
| plain node | `src/integration/runTests.ts` | `@vscode/test-electron`, fs, spawn. **No `vscode`.** |
| extension host | `src/integration/index.ts` | exports `run(): Promise<void>`, loads the tests |
| extension host | `src/integration/*.itest.ts` | the **real** `vscode` API |

Tests live under `src/` so `npm run typecheck` and `npm run lint` cover them,
and are named `*.itest.ts` so the `test:unit` file list stays untouched.

#### The hazards, in the order they will bite

**1. Build the bundle first.** The host loads `out/extension.js`, never our
TypeScript. A run that compiles only the tests silently exercises the *previous*
build — the suite stays red against correct code, or green against broken code.
`test:integration` must depend on `compile`.

**2. Isolate `$HOME`. This is the big one for ClaudeGate.** `sessionManager.ts`,
`historyPanel.ts` and `extension.ts` all resolve state under
`os.homedir()/.claudegate`. `os.homedir()` reads `$HOME` on POSIX and
`%USERPROFILE%` on Windows, so pass both through `extensionTestsEnv`. Skip this
and the tests read your real sessions and `acceptAll` accepts your real pending
changes — against your real files. The unit tests already do the equivalent with
`process.env.HOME = fs.mkdtempSync(...)`; the same discipline, one process
further away.

**3. Activate explicitly.** We activate `onStartupFinished`, so whether the
extension is up when a test runs depends on load order. Do not rely on it:

```ts
const ext = vscode.extensions.getExtension("lntvan166.claudegate");
await ext!.activate();
```

**4. Poll, never sleep.** The extension reacts to fs watchers, debounced
refreshes and `setTimeout`. `await sleep(500); assert(...)` is a flake generator
in both directions. Use `waitFor` below. The same applies to the editor itself:
the first `showTextDocument` after the host launches can resolve *before* the
editor is actually active, so poll `vscode.window.activeTextEditor` until it is
the document you asked for.

**5. Assert on observable state.** `activate()` returns `void`, so there is no
API object to inspect, and **context keys like `claudegate.acceptedCount` cannot
be read back** — `setContext` is write-only. Assert on what the API does expose:

- `vscode.commands.getCommands(true)` — registration
- file contents on disk — the actual accept/reject outcome
- the session JSON under the temp `$HOME` — model state
- `vscode.window.tabGroups.all` — which editors and diffs are open
- `vscode.window.activeTextEditor.selection` — where navigation landed

**6. Seed with the script we already have.** `manual-test-seed.py <dir>` builds
the workspace *and* the matching session file, and expands `~`, so running it
with the temp `HOME` puts both in the sandbox. The fixture is already written —
it is the same one the manual checklist uses.

**7. Keep the artifacts out.** `.vscode-test/` is already in `.gitignore` and
`.vscodeignore` — leave it there, it holds a ~1GB VS Code download. Add
`out/integration/**` to `.vscodeignore` so the suite never ships.

#### The runner

```ts
// src/integration/runTests.ts — runs OUTSIDE VS Code. Never import "vscode" here.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, "..", "..");   // out/integration -> repo root
  const extensionTestsPath = path.resolve(__dirname, "index.js");

  // Throwaway HOME and workspace. Without the HOME override these tests would
  // operate on your real ~/.claudegate sessions and your real files.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claudegate-itest-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "claudegate-itest-ws-"));

  const seed = spawnSync("python3", [path.join(repoRoot, "manual-test-seed.py"), workspace], {
    env: { ...process.env, HOME: home },
    encoding: "utf-8",
    stdio: "inherit",
  });
  if (seed.status !== 0) {
    throw new Error("manual-test-seed.py failed");
  }

  await runTests({
    vscodeExecutablePath: await downloadAndUnzipVSCode("stable"),
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath,
    launchArgs: [workspace, "--disable-extensions", "--disable-workspace-trust"],
    extensionTestsEnv: {
      HOME: home,
      USERPROFILE: home,
      CLAUDEGATE_ITEST_WS: workspace,
    },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

`--disable-extensions` turns off every *other* extension; the one under
development still loads.

#### The host entry and helpers

```ts
// src/integration/index.ts — the extension host requires this and calls run().
import * as fs from "fs";
import * as path from "path";
import Mocha = require("mocha");   // `import Mocha from` needs esModuleInterop at runtime; this does not

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: "bdd", color: true, timeout: 60000 });
  for (const file of fs.readdirSync(__dirname)) {
    if (file.endsWith(".itest.js")) {
      mocha.addFile(path.join(__dirname, file));
    }
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} failing`)) : resolve()));
  });
}
```

```ts
// src/integration/helpers.ts
import * as assert from "assert";
import * as vscode from "vscode";

export function workspaceRoot(): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(root, "no workspace folder open in the test host");
  return root;
}

export async function activateExtension(): Promise<void> {
  const ext = vscode.extensions.getExtension("lntvan166.claudegate");
  assert.ok(ext, "claudegate not found in the test host");
  await ext.activate();
}

/** Poll until `probe` returns something truthy. Reports the last error so a
 *  genuine failure is legible instead of a bare timeout. */
export async function waitFor<T>(
  what: string,
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 20000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}${lastError ? ` — last error: ${lastError}` : ""}`);
}
```

#### A test

```ts
// src/integration/review.itest.ts
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { activateExtension, waitFor, workspaceRoot } from "./helpers";

describe("review flow", () => {
  before(async () => activateExtension());

  it("registers its commands", async () => {
    const all = await vscode.commands.getCommands(true);
    for (const id of ["claudegate.acceptFile", "claudegate.rejectFile", "claudegate.acceptAll"]) {
      assert.ok(all.includes(id), `${id} not registered`);
    }
  });

  it("accepting everything keeps Claude's version on disk", async () => {
    const file = path.join(workspaceRoot(), "src", "utils.ts");
    const claudeVersion = fs.readFileSync(file, "utf8");

    await vscode.commands.executeCommand("claudegate.acceptAll");

    await waitFor("the pending set to drain", () => {
      const sessions = path.join(process.env.HOME!, ".claudegate", "sessions");
      return fs
        .readdirSync(sessions)
        .every((f) => !JSON.stringify(
          JSON.parse(fs.readFileSync(path.join(sessions, f), "utf8")),
        ).includes('"pending"'));
    });

    assert.strictEqual(fs.readFileSync(file, "utf8"), claudeVersion);
  });
});
```

Check argument shapes against `registerCommand` in `src/extension.ts` before
writing a test — most of the per-file commands take a tree item, not a `Uri`.

#### Wiring it up

```json
"build:itest": "esbuild src/integration/runTests.ts src/integration/index.ts src/integration/*.itest.ts --bundle --platform=node --format=cjs --external:vscode --external:mocha --external:@vscode/test-electron --outdir=out/integration",
"test:integration": "npm run compile && npm run build:itest && node out/integration/runTests.js"
```

`--external:vscode` is mandatory: the module only exists inside the host and
bundling it produces a build that fails at require time. Add
`@vscode/test-electron` and `mocha` to `devDependencies`.

Keep `test:integration` out of `npm test`. It downloads VS Code on first run and
takes tens of seconds; `npm test` should stay fast enough to run on every save.
Run it before a release, and in CI as its own job.

**Watching it run.** `npm run test:integration` on a machine with a display opens
a real VS Code window: it switches tabs, selects rows and opens diffs, then closes
itself. The whole suite is about three seconds, so it is easy to miss. Prefixing
`xvfb-run -a` renders to a virtual framebuffer instead — nothing appears on
screen. Use `xvfb-run` for CI and headless boxes, and plain
`npm run test:integration` when you want to see the editor being driven.

#### Verifying against a real workspace

The same harness can be pointed at a real folder instead of a generated fixture,
which is how you check behaviour that only shows up at real scale — a repo with
hundreds of pending files, real worktrees, a real session history. Copy
`runTests.ts` to `runReal.ts`, take the path from an environment variable, and
seed nothing:

```ts
const workspace = process.env.CLAUDEGATE_REAL_WS;
if (!workspace) {
  throw new Error("set CLAUDEGATE_REAL_WS to the workspace to verify against");
}
```

Two rules for that variant. Keep the temp `$HOME` — a real *workspace* is fine,
a real `~/.claudegate` is not. And keep the assertions read-only, or point it at
a scratch clone: `acceptAll` against a repo you care about is not a test, it is
an incident.

## Every Panel Action Must Span the Same Sessions the Panel Draws

All three panels render rows from **two** sources: the primary session and every
attached worktree session. Their counts already reflect that —
`worktreeRegistry.totalPending()/totalAccepted()/totalRejected()` are summed into
the badge and into the `claudegate.*Count` context keys that gate view
visibility. An action that reads or writes `sessionManager` alone therefore acts
on a *subset* of what the user is looking at.

The failure is worse than a partial result, because these commands open with a
`count === 0` early return computed from the primary session. With the pending
or record set living entirely inside a worktree, the button did nothing **and
said nothing** — no error, no message, the rows simply stayed. Reported from the
field as "accepted clear not clear file in worktree".

- **Bulk actions** go through `reviewScopes(primary, registry)` in
  `src/reviewScopes.ts` — the primary followed by every attached worktree — and
  apply to each scope. Counts for the confirmation prompt come from
  `countAcceptedAcross` / `countRejectedAcross` / `pendingAcross` over that same
  set, so the number in the modal is the number the panel shows. This covers
  `acceptAll`, `rejectAll`, `clearAccepted`, `clearRejected`, `revertAcceptedAll`
  and `reapplyAll`.
- **Per-file and per-folder actions** resolve their owner with
  `managerFor(path)`. `pendingAcross` pairs each file with its owning manager for
  exactly this reason. `acceptFolder`/`rejectFolder`/`revertAccepted`/
  `reapplyFile` already did; `revertAcceptedFolder` and `reapplyFolder` did not,
  and were silent no-ops on any folder row inside a worktree group.

- **The Explorer decoration is the same question wearing different clothes.**
  `ClaudeGateDecorationProvider` took only the primary `SessionManager`, so a
  pending file inside a worktree matched no entry and came back undecorated — no
  `!` badge, no colour, anywhere in the Explorer. Unlike the bulk actions this was
  invisible even to the person affected, because an undecorated file just looks
  like a normal file; it only surfaced for a user whose worktree parent directory
  is gitignored, where git's ignored-grey filled the vacuum. It now resolves the
  owning session with `managerFor(uri.fsPath)` and repaints on the registry's
  `onChange` as well as the primary's, so a decision taken inside a worktree
  clears the badge.

- **Pending navigation is the same question again.** `orderedPendingPaths` takes
  one `SessionManager`, and `Next`/`Previous Pending File`, the auto-advance
  after a decision, and the `N of M pending` counter in a diff title all read it
  with the primary session. On a workspace with nested worktrees that reached a
  fraction of what was pending — measured on a real one, 27 of 224 files, the
  other 197 unreachable by keyboard at all, with "all caught up" reported while
  they sat in the panel. They now read `orderedPendingAcross(scopes)`, which
  sorts the union as **one list** so stepping crosses worktree boundaries the way
  the panel presents them. `diffProvider` gets the scope set through
  `setPendingScopeProvider()`, wired once at activation, so the counter cannot
  disagree with the navigation it describes.

When adding an action to these panels, ask which of the two shapes it is. There
is no third shape, and "the primary session" is never the answer. That includes
anything keyed by file path rather than by panel row — decorations count, and so
does anything that walks a list of pending files.

---

## Revealing the Active File in the Pending Panel

`onDidChangeActiveTextEditor` reveals the active file's row (`extension.ts`).
Three things about it are load-bearing and each was learned by getting it wrong:

- **`getParent()` is derived, not written.** `TreeView.reveal()` is unusable
  without it, but hand-writing it would duplicate the tree's shape across list
  mode, tree mode, group-by-session, nested folders and worktree groups.
  `FilteredTreeProvider.chainTo()` instead walks `getChildren()` down from the
  root, recording each child→parent link, and prunes branches by path prefix.
  The layout rules stay in one place. The link map is cleared on every
  `onDidChangeTreeData` fire (`fireChanged()`) so a stale parent can never be
  handed to `reveal()`.
- **`{ select: true, focus: true }`.** Focus and selection are *different* things
  in a VS Code tree, and a row shows its inline Accept/Reject actions when it is
  either. Revealing with `focus: false` left the previously clicked row focused
  and the revealed row merely selected — two rows wearing ✓/✗ at once. Measured
  in a real host: `focus: true` does **not** take keyboard focus from the editor;
  `activeTextEditor` is unchanged across the reveal. An earlier comment here
  claimed the opposite, which is why it first shipped as `focus: false`.
  `{ select: false, focus: false }` is worse still — it only scrolls, so a row
  already on screen gets no indication at all and the feature looks dead.
- **Selecting a row is one of two ways its diff opens**, so a selecting reveal
  would pop a diff open on every tab switch. `revealingPath` marks the window in
  which a selection is ours; the selection handler consumes the mark instead of
  opening. It is cleared by the matching event, with `REVEAL_GUARD_MS` only as a
  backstop, because `reveal()` crosses the ext-host/renderer boundary and the
  selection can arrive after its promise resolves.
- **A row also carries a `TreeItem.command`, and must.** `onDidChangeSelection`
  cannot see a click on a row that is *already* selected — measured in a real
  host, selecting the same row twice fires the event exactly once. That was a
  rare edge case until this reveal landed and started selecting the row for
  whatever file you are viewing; after that, clicking the row of the file you
  already had open did nothing at all, which is how it was reported. No TreeView
  open/click event exists, so `TreeItem.command` is the only fix. It had been
  dropped once before (microsoft/vscode#173233, a malformed dispatched id when a
  node went stale mid-refresh) — but the stable row `id`s postdate that decision
  and are precisely what stops a node going stale, so the condition it depended
  on should no longer hold — **confirmed by hand on 1.138**: clicking rows,
  including during refreshes right after an accept, dispatches cleanly with no
  "command not found". The selection path is nonetheless kept as a fallback
  rather than replaced, because one session of clicking is weaker evidence than
  the bug report that removed it, and `openDiff()` collapses the two events one
  click can produce.

The reveal is coalesced and runs only while the panel is visible; `chainTo()` is
pure in-memory work with no disk I/O, so it stays off the expensive-trigger list
in **Extension-Host Responsiveness**.

---

## Subagent / Background-Task Git Safety

Subagents run in the **same working directory** (no worktree isolation by default), so a stray `git checkout`/`reset` — or a race — can land a commit as a **dangling commit on the wrong base**, leaving the branch HEAD unmoved with a clean tree (work recoverable only via `git cherry-pick <sha>`).

- When dispatching a subagent that commits: instruct it to run ONLY `git add <files>` + `git commit` on the current branch, NEVER `checkout/switch/reset/rebase/stash/branch`, and to confirm `git branch --show-current` before committing.
- After each subagent returns, verify HEAD actually advanced on the expected branch (`git log --oneline -1`, clean status, files present) before trusting the work. If not, find the dangling commit (`git log --oneline <sha>`) and `cherry-pick` it.
- Prefer worktree isolation for parallel or file-mutating agents.

---

## Publishing to the Marketplace

**Do NOT cut a release, bump the version, tag, or run `vsce publish` on your own.** Releasing is gated behind the `release` skill and must only happen when the maintainer explicitly invokes it (`/release` or "make a release"). Until then, leave `package.json` version, `CHANGELOG.md`, tags, and publishing untouched — even after landing a fix. Just land the change; the maintainer decides when to release.

When the maintainer does invoke the `release` skill, it owns the whole flow (semver bump → CHANGELOG → tests → bundle → auth → commit → tag → `vsce publish`) and pauses for confirmation before the irreversible publish.

```bash
npm install -g @vscode/vsce   # one-time
vsce login <publisher-id>      # requires Azure DevOps PAT with Marketplace → Manage scope
vsce publish                   # publishes the current package.json version
```

The release also publishes to **Open VSX** (`ovsx publish`) so Cursor/VSCodium/Windsurf auto-update. The Open VSX token is stored as the **`OVSX_PAT`** environment variable (set in `~/.zshrc`); `ovsx` reads it automatically, so no need to pass `-p`. Never commit the token value — only reference the `OVSX_PAT` name.

The `.vscodeignore` file controls what gets packaged. vsce reads `.vscodeignore` (not `.vsixignore`). Keep dev-only directories (`.superpowers/`, `docs/`, `.claude/`, `.qodo/`) listed there.

---

## How Hook Changes Reach a Running Session

`~/.claude/settings.json` does not invoke `hook.py` directly. It invokes a stable
wrapper (`~/.claudegate/hook.sh`, or `hook.bat` on Windows) whose path never
changes and which re-execs `hook.py` **fresh on every tool call**:

```bash
#!/usr/bin/env bash
python3 "$HOME/.claudegate/hook.py"
```

**On Windows the registered command is not the wrapper path** but a launcher,
`windowsLauncher()` in `src/hookInstaller.ts`: `python -I -X utf8 -c "…run_path(~/.claudegate/hook.py)"`.
Claude Code runs hooks in Git Bash there (PowerShell when Git Bash is absent), and
bash eats the backslashes of `C:\Users\…\hook.bat`: exit 127 on every edit, nothing
captured, no visible error (issue #2, every release up to 1.18.0). Do not go back to a path: an
unquoted one breaks on spaces, and PowerShell prints a quoted one instead of
running it. Nor to plain `python "<path>"`: with the file missing it exits 2, which
from `PreToolUse` **blocks the edit**. `src/hookCommand.test.ts` runs the command
through every hook shell of the platform, and **Verify Setup** runs the *registered*
command in that shell (it used to run `hook.py` directly, so it stayed green
throughout).
`python` there may be the Microsoft Store stub ("Python was not found", exit
non-zero), so `pythonCandidates()` also tries `py -3`, and `checkPython()` runs
the *registered* interpreter once per activation: a working one is kept, a broken
one is replaced through `syncSettingsIfNeeded()`. With none at all the health
state is `no-python` (status chip, Settings panel, one error per activation).
The `.bat` wrappers are still written, for registrations not migrated yet; the
silent activation repair migrates them.

| Change | Effect on a **running** Claude session |
|---|---|
| `hooks/hook.py` content | Picked up on the session's next tool call. No restart. |
| `~/.claude/settings.json` hooks block | Picked up on the session's next tool call **on Claude Code 2.1.227+**. Older versions snapshotted hook config at session start and needed a restart. |

**This corrects an earlier rule in this file** that called the settings.json case
"cold" — that a write silently stopped capture in every running session until it
restarted. Measured on 2.1.227:

- every running session (including 25-hour-old ones) holds an `inotify` watch on
  the settings file, mask `c06`;
- a hook added mid-session to the **project** `settings.local.json` fired on the
  very next tool call;
- the same was then verified for the **user-global** `~/.claude/settings.json` —
  the file we actually write — in a session hours old;
- in both cases the pre-existing claudegate hook kept firing throughout: adding
  or repairing a hook does **not** revoke the others.

Consequences:

- `HookInstaller.syncHookIfNeeded()` rewrites `~/.claudegate/*` **silently and
  automatically** (activation + window focus). It must fire `onHealthChange`
  afterwards or the status chip keeps reporting the pre-heal state.
- `HookInstaller.syncSettingsIfNeeded()` may likewise write `settings.json`
  **silently**, at activation, because the change takes effect immediately. It is
  deliberately bounded: at most one attempt per activation, latching off on
  failure, and **repair only** — it never performs a first-time install, which
  stays the explicit **Setup Hook** action. This is how a widened
  `PRE_TOOL_MATCHER` (e.g. adding `Bash`) reaches users who installed earlier;
  nothing else could, since `computeSettingsPatch` is the only code that inspects
  the matcher.
- Every settings.json write still runs the full guarded protocol (ENOENT-only
  fresh install, timestamped backup, realpath write, post-write verify with
  rollback) — that file holds the user's entire Claude config.
- `watchSettingsForTrustInvalidation()` is retained for the older versions, but
  its message is a heads-up, **not** an outage report: do not reintroduce
  "your sessions have stopped tracking, restart them".
- That watcher compares **only claudegate's own hook entries**, not the whole
  `hooks` block, and clears itself once our registration is correct again. It
  used to compare the whole block, so a terminal mod adding its own
  `SessionStart`/`SessionEnd` hooks raised a `⚠ Claude Gate` chip that only a
  window reload could dismiss — while capture kept working the whole time.

When diagnosing "capture stopped", check `~/.claudegate/hook.log` first — daily
entry counts show immediately whether the hook stopped firing or whether the
records are landing somewhere the panel isn't displaying (the far more common
cause historically: worktree sessions, see v1.10.1 / v1.12.0 / v1.12.1).

---

## Adding Features

- **New commands**: Register in `src/extension.ts` and add to `contributes.commands` + `contributes.menus` in `package.json`.
- **Hook changes**: Edit `hooks/hook.py` — the extension auto-syncs it to `~/.claudegate/hook.py` at activation and on window focus, and running Claude sessions pick it up immediately (see **How Hook Changes Reach a Running Session**). Re-running **Setup Hook** is only needed when the `settings.json` registration is missing entirely — a *stale* one (wrong wrapper path, outdated matcher) is repaired automatically at the next activation.
- **Captured tools**: change `PRE_TOOL_MATCHER` in `src/hookInstaller.ts` and teach `hooks/hook.py` to read that tool's `tool_input`. The constant is compared by `computeSettingsPatch`, so existing installs migrate themselves; a matcher hardcoded anywhere else would strand every user who installed before the change.
- **Session behavior**: `src/sessionManager.ts` owns all session read/write logic; keep side effects there.
- **GUI detection changes**: `src/documentTracker.ts` owns all VS Code document/FS watching logic.

---

## Design Decisions

- **File snapshot over git**: No git dependency — works in any directory, including non-git projects.
- **Per-workspace session files** (`~/.claudegate/sessions/<hash>.json`): Multiple simultaneous Claude sessions in different projects stay fully isolated. The hash is `MD5(resolvedWorkspacePath)`, computed identically by `hook.py` and `SessionManager`.
- **Two detection paths**: The `PreToolUse` hook is authoritative for all Claude Code — terminal CLI and in-editor extension both run the same hook, firing synchronously before writes, for `Write`/`Edit`/`MultiEdit` **and** `Bash`. The `DocumentTracker` is a non-Claude fallback for agents like Cursor Composer or Codex that don't run Claude's hooks; it cannot attribute edits, so it's disabled by default.
- **Shell writes captured by extraction, not by watching**: a `Bash` payload is parsed for write intent and target paths rather than resolved by observing the filesystem, so the baseline is still snapshotted *before* the write and stays attributable to the session. Commands that write without naming a file (`make generate`, `prettier --write src/`) are out of scope by design.
- **Only pending files get a badge, and it is always `!`**: Accepted and rejected files are undecorated in the file explorer to avoid clashing with git's own `A`/`R` status indicators. A second badge (`+`) for files Claude *created* was tried and reverted: VS Code merges every provider's badge into one slot, so wherever git also decorates the row reads `+,M`, and with `git.repositoryScanMaxDepth` raised that is most rows on a real workspace. The cost is accepted knowingly — new versus edited is now carried by colour alone (untracked-green vs modified-orange), the pair most confusable for deuteranopia and protanopia, with only the tooltip as a non-colour cue. **Do not reinstate a second badge by citing the colour-only accessibility rule; it was raised, weighed and decided against.** What the badge does carry is still load-bearing: our colours *are* git's colours by design, so colour cannot distinguish "ClaudeGate is waiting on your review" from "git says this file changed".
- **Python for the hook**: Python 3 is pre-installed on macOS/Linux and handles JSON and file I/O without extra dependencies.
- **Nothing expensive runs synchronously on a coarse trigger** — see the section below.

---

## Extension-Host Responsiveness

Every trigger this extension listens to fires far more often than the work behind
it is worth doing. Two of them are load-bearing, and both are rate-limited. Treat
this as a standing constraint, not an optimization: the extension host is a single
thread shared with every other extension, and a synchronous stall there freezes
the editor's UI.

**Window focus** fires on every alt-tab. The sweep behind it (worktree rescan,
reconcile of every attached session, hook health check) is real filesystem work.

- `createThrottle(FOCUS_SWEEP_MIN_INTERVAL_MS)` in `src/extension.ts` drops
  sub-interval focus events outright.
- `WorktreeSessionRegistry.refresh()` applies its own, longer
  `RESCAN_MIN_INTERVAL_MS` on top, coalesces concurrent callers onto one in-flight
  walk, and takes `{ force: true }` for activation and user-driven refreshes so
  nothing a user explicitly asks for is ever delayed.
- `nestedWorktreesUnder()` is **async and must stay async**. It is the single most
  expensive routine here — measured at ~2,500 `readdir` + ~2,700 `lstat` on a real
  `go.work` monorepo. Synchronously that blocked the host for ~42 ms warm (far
  worse with a cold page cache); the bounded-concurrency BFS keeps the worst
  event-loop stall at ~2 ms for the same tree. `worktrees.test.ts` asserts the loop
  keeps turning during a scan.

**Session change** fires at least twice per user decision: once from `persist()`
and once from the `fs.watch` reload that write triggers. Both consumers coalesce
via `createCoalescer` (`src/scheduling.ts`):

- `FilteredTreeProvider` collapses the burst into one `onDidChangeTreeData` fire.
  Firing each change separately raced inside VS Code's async tree and threw
  `TreeError [claudegate.acceptedPanel] Data tree node not found` /
  `Tree element not found` during multi-file accepts. `setViewMode()` deliberately
  fires directly — a button press must repaint at once and cannot storm.
- The badge/context fan-out and the "Review All Pending" multi-diff rebuild in
  `extension.ts` likewise. The multi-diff one matters most: `pendingReviewPaths()`
  reads **every** pending file off disk to test it for a real change.

Note the coalescer is not a debounce — it does not extend its deadline on each
call, so a continuous stream still runs at a steady cadence instead of starving.

**Logging must never throw.** VS Code closes the host's IPC channel *before*
running `dispose()` on subscriptions, so `appendLine` from a teardown path raises
`Error: Channel has been closed`. That escaped `WorktreeSessionRegistry.detach()`
and aborted `dispose()` mid-loop, leaking an `fs.watch` handle and a reconcile
timer per un-detached worktree on every window reload. `activate()` wraps the
channel in `failSoftLog()` (`src/safeLog.ts`) and passes only the wrapper
downstream; `dispose()` additionally guards each detach.

When diagnosing "the editor feels slow with ClaudeGate installed", check in this
order: the Claude Gate output channel for a `Session file is large` warning (a
multi-MB session re-parses on every watch event), then `~/.claudegate/hook.log`
for bogus captures driving that churn, then whether a new synchronous filesystem
walk has crept onto a focus or session-change path.
