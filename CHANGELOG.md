# Changelog

## 0.7.1 — 2026-12-20

- **The bridge no longer crashes macOS's WindowServer.** `termbus bridge` (and `snapshot --watch`, the service, any loop) started a new `osascript` for every pane list and screen read, ~100 a minute. Each one opened a new WindowServer connection; after 31–35 hours WindowServer crashed and logged the user out ("Window Server exited"), three times in four days. Every AppleScript call of a termbus process now goes through one long-lived `osascript` (JXA, each script compiled once), replaced every 1,000 calls to keep its memory flat. Measured on a Mac running the bridge: 72 new `osascript` a minute before, 0 after (one helper for 5 minutes). Reads are also about twice as fast (83 ms vs 185 ms). If the helper cannot start, termbus uses one `osascript` per call as before; `TERMBUS_OSA_HELPER=0` forces that. Commands behave the same.

## 0.7.0 — 2026-12-03

- **Windows PCs are seats.** `termbus machine add <name> <user>@<pc>` from a Mac sets up a Windows PC: termbus there, the termbus host, and the link both ways. The host (`termbus host install`; Task Scheduler at sign-in, in the signed-in person's session) owns the PC's panes — ConPTY panes running PowerShell or an agent, each read through a headless xterm screen — and serves every termbus command over a per-user named pipe. `list`, `check`, `send`, `ask` (PowerShell sentinels with the exit code), `spawn` and `--notify` work there and from a Mac (`windows:w1.t1.p1`). Remote calls pass cmd.exe untouched as one base64url word (`--argv64`). `termbus host show <target>` shows a pane, live, in a Windows Terminal window on the PC's screen. See the README's "Windows PCs".
- **`spawn --kind shell`** opens a plain shell pane in `--cwd` (PowerShell on Windows); `--prompt`, if given, is a command it runs.
- **`~/.termbus/config.json`**: `spawnRoots` (folders outside home that `spawn --cwd` may use), `agentCommands` (what starts each agent kind), `claudeConfigDir` (Claude run with another `CLAUDE_CONFIG_DIR`: trust and the skill go there).
- **Claude's settings file with a byte-order mark** (written by some Windows editors) no longer breaks `--trust`.

## 0.6.6 — 2026-12-03

- **`termbus spawn`: start a new agent session with a task, on this Mac or another.** `termbus spawn <machine|here> --cwd <dir> --prompt "<task>"` (or `--prompt-file`, `-` = stdin) opens Claude Code (or `--kind codex`) in `<dir>` there with the task as its first message, and prints its label, tty and session id (`--json` for programs). Placement like `move` (`--window`, `--tab [<window>]`, `--split <pane>`), `--title`. Refuses a folder that does not exist or is outside the home folder, and a repo's main checkout unless `--in-checkout`; `--worktree <branch> [--base <ref>]` runs it in `<repo>/.worktrees/<branch>`. No agent flags by default (`--flags "…"` to add some, e.g. `--dangerously-skip-permissions`; print/resume/session-id flags refused). `--trust` marks the folder trusted there. `--notify <target>` sends a pane or `bot:<name>` a message with the last screen lines when the worker finishes its turn, exits or stops at a prompt. A path under the caller's home maps to the other Mac's home.
- **Codex folder trust is set where Codex looks.** Codex asks about (and remembers) the repository root, not a folder inside it, and a trusted parent folder does not count for it. Marking trust for Codex (`move`, `restore --on`, `spawn --trust`) now marks the repo root, and termbus reads Codex's trust the same way, so a moved or spawned Codex session in a worktree no longer stops at "Trust this folder?".
- **A dialog at the top of a blank screen is seen.** Codex's trust question is drawn at the top with blank lines below; the busy/prompt check read only the last lines and called it idle. It now skips trailing blank lines, so `list` shows `input!` and `send` refuses to type into it.

## 0.6.5 — 2026-12-02

- **Long messages to Claude and Codex arrive whole.** A message of about 1,000 characters or more lost its start: iTerm wrote it to the pane in pieces, and Claude Code kept only the last piece (seen with `send`, `--queue`, idle or busy). termbus now sends text to Claude and Codex as one bracketed paste, so the whole message arrives. Applies to `send`, `ask`, `broadcast`, `watch --push` and HQ messages. Short `--plain` payloads (slash commands) are still typed as they are. A custom agent in `~/.termbus/agents.json` can opt in with `"bracketedPaste": true`.
- **A moved session keeps its folder trust.** If the folder was trusted on the source Mac — Claude Code's "Is this a project you trust?" accepted for it or a parent (`~/.claude.json`), or Codex's `trust_level = "trusted"` (`~/.codex/config.toml`) — `move` and `restore --on` mark the session's folder trusted on the other Mac before it opens, so it no longer stops at that question. Only that folder, only when the source trusted it; the files are edited atomically and nothing else in them changes (Codex: a one-table edit). `--dry-run` says "carries folder trust" or "folder not trusted on <Mac>: Claude will ask".

## 0.6.4 — 2026-12-02

Includes everything from 0.6.3, which was tagged but never published.

- **`move` never needs git credentials on the other Mac.** Over SSH, git there usually cannot use its credentials (they live in the macOS keychain), so termbus no longer has it fetch. The source's commit goes along: a checkout already on the branch with that commit is left as it is ("already up to date"), one that has it is fast-forwarded with no fetch, and when the commit is missing termbus sends it from this Mac over the same SSH link (`git push` into the other repo's `origin/<branch>`, hooks skipped). Only a first copy of the repo still tries `git clone` there (never prompting); if that cannot reach GitHub, termbus creates the repo there and sends the branch itself.
- **Remote commands find termbus without a login PATH.** Every call to another Mac runs the termbus binary recorded at `machine add`; when none is recorded or it moved, termbus finds it the way an interactive shell there would (nvm, Homebrew), remembers it, and retries.
- **Open a moved session as a tab or a split.** `termbus move` and `restore --on` take `--tab [<window>]` (a new tab of the front window, or of a window given by number or by a pane label in it) or `--split <pane> [--horizontal]`; `--window` stays the default, or set `"openIn": "tab"` in `~/.termbus/config.json`. Names are the other Mac's (`w1.t3.p1` or `mini:w1.t3.p1`; another Mac's label is refused) and are checked before anything is copied; `--dry-run` says where it would open. The tab is named after the session. A local `restore` takes `--tab` too (`--split` is for one session, so restore refuses it).
- **Endpoints: message programs that are not panes.** `termbus endpoint add <name> --exec "<command>" [--on <machine>]` registers a program (a Slack bot, a script) on the Mac where it runs; agents reach it with `termbus send bot:<name> "…"` (another Mac's: `<machine>:bot:<name>`). The program gets the message on stdin and the sender in `TERMBUS_FROM`, `TERMBUS_KIND`, `TERMBUS_ID` and `TERMBUS_ENVELOPE`; exit 0 = taken, its output is the result, 30 s limit. Endpoints show in `termbus list`, are never part of `@all`, and join a department only by name. `ask` and `check` do not apply to them. Also `endpoint list` and `endpoint remove`.

## 0.6.3 — 2026-12-02

Tagged, never published to npm (CI runner unavailable); its changes ship in 0.6.4.

`termbus move` is safer with git:

- **A git worktree stays a worktree.** Moving an agent that works in a linked worktree no longer clones the whole repo on the other Mac. termbus uses the worktree there that already has the branch, or adds one with `git worktree add` from that Mac's main checkout. It clones only when that Mac has no copy of the repo at all.
- **Pushes only what is new, and never a shared branch.** The branch is pushed only when origin is missing some of its commits. termbus never pushes the default branch, `main`, `master` or `dev`: if one of those has commits origin does not have, the move stops and asks you to commit to a feature branch first.
- **Never switches the branch of a checkout on the other Mac.** Other agents may be working there. termbus uses a folder only when it is already on the branch (or is a clean worktree made for it). Otherwise it uses or adds a worktree at `<main>/.worktrees/<branch>` and resumes the agent there, in the same subfolder.
- `--dry-run` says what would be pushed and where the branch would land on the other Mac.
