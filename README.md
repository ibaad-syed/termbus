# termbus

**Your iTerm2 panes can see and talk to each other.**

You've got Claude Code in one pane, Codex in another, a dev server in a third. Today they're strangers. termbus makes them a team: any pane can read another's screen, send it a prompt, wait for its answer — and knows when an agent is busy or stuck at a permission prompt.

![termbus demo](docs/demo.gif)

```sh
npm install -g termbus
termbus install-skill   # teaches Claude Code to use it
termbus update          # later: get the latest version
```

No hooks. No config. It observes the sessions you already have open — if you close termbus, nothing dies. And if your Mac restarts, `termbus restore` brings every agent back, mid-conversation.

## What you can do

```sh
termbus list                              # every pane: claude/codex/devin/shell, idle/busy/input!
termbus ask "worker" "run the tests and summarize failures" --timeout 300
termbus send w1.t2.p1 "also add edge-case tests" --queue    # busy agent? lands in its input queue
termbus check "dev server"                # read any pane's screen without touching it
termbus watch --notify                    # macOS alert when any agent needs you
termbus restore                           # after a restart: reopen every agent, same conversations
termbus broadcast @api "pull main and rerun the tests"   # one message to a whole department
```

Or don't type any of this — after `install-skill`, just tell your Claude:
*"ask the codex terminal to review my diff"* and it handles the rest.

## Why it's different

- **Attaches to your existing panes.** Other tools spawn and own their sessions; termbus observes the terminal you already work in. Close it, nothing dies.
- **Knows when an agent is stuck.** Permission prompts (`Do you want to proceed?`) are detected as a third state — `input!` — not mistaken for idle. `ask` returns early with the dialog and the exact keys to answer it, or auto-approves with `--on-permission approve` (opt-in, capped).
- **Never interrupts by default.** Busy agents refuse messages unless you choose: `--queue` (their native input queue — they see it mid-turn), `--wait` (deliver when idle), or `--force`.
- **Agents know who's talking.** Messages carry a sender envelope (`[termbus-msg v=1 from=w1.t1.p2 kind=claude …]`) so a receiving agent can reply to the right pane — and never mistakes a peer for its human.
- **Works across models.** Claude Code, Codex, Devin CLI, plain shells, dev servers — one interface. Any other agent TUI is a few regexes in `~/.termbus/agents.json` (below).
- **Devin CLI is supported** — detection, messaging, HQ transcripts, restore (`devin -r <session>`). Its state detection is preliminary: only the idle screen is confirmed so far, so a Devin screen termbus doesn't recognize reads as busy and is never typed into without `--wait`/`--force`; messages from HQ are typed only into an idle, empty Devin composer.

## Departments and broadcast

Running a lot of agents? Group them like a company — `api`, `frontend`, `media` — and talk to a team at once:

```sh
termbus dept create api
termbus dept add api w1.t2.p1 "billing"    # any targets; `self` adds the current pane
termbus dept list                          # teams and who's in them (`termbus list --json` has each pane's department)
termbus broadcast @api "the schema changed — rebase and rerun migrations"
termbus broadcast @all "stop and commit what you have"
termbus send a,b,c "same message to three agents"
```

Busy agents get broadcasts in their input queue (`--wait` / `--force` to change that), shell panes are never typed into, and each recipient sees `(to @api)` so it knows the message went to a group. Agents learn all of this from the skill, so they can ask their own department for help. Departments live in `~/.termbus/org.json` on your Mac and survive `termbus restore`.

## More agents: agents.json and marks

Claude Code, Codex and Devin are built in. Declare any other agent TUI in `~/.termbus/agents.json` (or the file named by `TERMBUS_AGENTS_FILE`):

```json
[
  { "id": "aider", "label": "Aider", "commands": ["aider"],
    "busy": ["Waiting for"], "prompt": ["\\(Y\\)es/\\(N\\)o"], "idle": ["^> ?$"], "nativeQueue": false }
]
```

- `id`: lowercase, 2–32 chars (`a-z`, digits, `-`), not a built-in; `commands`: process names (no paths) — shells, interpreters, remote shells, database clients, `sudo`/`env`-style wrappers, containers, multiplexers and editors (`ssh`, `bash`, `python`, `node`, `psql`, `sudo`, `docker`, `tmux`, `vim`…) are refused; `busy` / `prompt` / `idle`: regex strings (≤ 200 chars, no nested quantifiers or backreferences) matched against the bottom of the screen; `idle` is **required** (it sees the last non-empty lines, right-trimmed) — any screen that's neither busy, a prompt, nor idle reads as busy; `nativeQueue`: the TUI accepts messages mid-turn (default false: busy panes refuse, use `--wait`).
- These agents get the full CLI (`list`, `send`, `ask`, `broadcast`, `watch`, departments, HQ chat via its screen view). No transcripts, question cards or restore — `restore` lists them as skipped (no resume support) and reopens their pane as a shell.
- Invalid entries are skipped with a one-line warning; termbus never fails because of this file.

Detection missed a pane (agent started through a wrapper, `ssh`, `npx`…)? Mark it:

```sh
termbus mark w1.t2.p1 devin      # any built-in or agents.json kind
termbus unmark w1.t2.p1          # back to automatic detection
```

A mark is bound to the program it was made on (pid + start time): it wins over process detection only while that program runs, so once it exits — or the pane runs something else — the mark stops applying and nothing meant for the agent is typed into whatever replaced it. Marking a shell, `ssh`, a REPL or an editor needs `--force`. Marks live in `~/.termbus/marks.json` (`TERMBUS_MARKS_FILE`), show as `kind*` in `termbus list` (`"marked": true` in `--json`), follow panes through `termbus restore`, and can be set from HQ — by you only (never the Conductor), never on a shell/ssh/REPL pane, and only while this Mac allows it with `termbus bridge --allow-exec` (withdrawing that consent also disables HQ-made marks), since a marked pane receives HQ messages; unmarking from HQ always works.

## Multiple Macs

A laptop and an always-on Mac mini? Two users on one Mac? Each **seat** (one user on one Mac) gets a short name, and agents on any seat can see and message agents on the others — over plain SSH, no daemon, nothing listening.

```sh
termbus machine add mini aaron@aarons-mac-mini     # any SSH target: a Tailscale name, user@host.local, an ~/.ssh/config alias
termbus list                                       # every seat, with a MACHINE column (offline seats say so; --here = this Mac only)
termbus ask mini:w1.t2.p1 "run the tests" --timeout 300
termbus broadcast @all@mini "pull main"            # a group on another seat; @api@mini for a department there; @all@* everywhere
termbus move w1.t3.p1 mini                         # continue this conversation on the mini
termbus spawn laptop --cwd ~/code/app --worktree fix/login --prompt "fix the login test" --tab --notify bot:aaron   # a NEW worker there
termbus restore --on mini                          # reopen a whole snapshot of agents there
termbus memory share                               # this project's Claude memory, the same on every seat
```

- **Addresses.** `mini:w1.t2.p1` is a pane on the seat called `mini`; an unprefixed target is this Mac, exactly as before. Messages carry the seat: `from=laptop:w1.t6.p1`, so a receiving agent replies with `termbus send laptop:w1.t6.p1 …`.
- **Setup does the fiddly parts.** `machine add` checks Tailscale (offers `brew install --cask tailscale`, asking first, and opens it for sign-in), checks Remote Login on this Mac (opens the exact System Settings pane — turning it on needs an admin password, so you do that), makes an SSH key if there is none, and gets it onto the other Mac: in your own terminal it runs `ssh-copy-id` and **you** type that Mac's password; an agent running it stops and tells you the command instead — no password ever passes through an agent. It installs or updates termbus there (`--from-local` sends this exact copy), installs the skill, has the other Mac register this one (and asks before authorizing its key here), and checks both directions. `machine list`, `machine remove <name>`, `machine name <name>`.
- **Host keys and the Automation prompt.** `machine add` accepts the other Mac's SSH host key on first contact (both directions) and prints its fingerprint; a key that *changed* is refused (a reinstalled Mac, or someone in between — `ssh-keygen -R <host>` if you are sure). Everything after setup stays strict. macOS lets a program control iTerm2 only after someone at that Mac clicks Allow, per program. So a command arriving over SSH never drives iTerm2 itself: it hands each iTerm2 call to the termbus background service on that Mac (the `snapshot` launchd job, which listens on `~/.termbus/run/agent.sock`, private to you), and the one-time Allow is for that service ("node" in System Settings → Privacy & Security → Automation), not for SSH. `machine add` checks it and, only if macOS is still asking, tells you to click Allow on that Mac's screen and waits 90 s. `list` shows a seat as `needs permission (termbus service)`, `termbus service not running` (start it there with `termbus snapshot --install`), `iTerm2 not running` or `no one logged in` instead of `offline`. Updates keep the service's launchd entry as it is while it still works, and restart it through launchd rather than from the SSH session, so the approval survives. If the service runs another Node's termbus than the one on your PATH (two nvm versions), `termbus update` and `machine add` update that install too, with that Node's own npm, and say so; `termbus --version` and `list` warn when the running service and the command differ in version. A seat that cannot be listed — this one included — is one status row; the others are still listed.
- **Fast and never hanging.** One shared SSH connection per seat (ControlMaster, 60 s), a 3 s connect timeout: an offline Mac shows `offline` in `list`, and a target on it fails at once with a clear error (exit 6).
- **Memory follows the project, not the folder.** Claude Code keeps memory per folder (`~/.claude/projects/-Users-<you>-…/memory`), so another user name means empty memory. `termbus memory share` keeps one copy per project in `~/.termbus/shared`, keyed by the repo's git remote, and maps it to each seat's own folder (a seat finds its checkout of the same repo by itself). `memory share --global` adds `~/.claude/CLAUDE.md` and `~/.claude/skills`. The background service syncs it every minute, per file: newer wins and the other version is kept beside it as `name.conflict-<seat>-<time>.md`; a deletion travels only when the other side had not changed the file. Sharing copies — it never moves or deletes your files. Departments and snapshots are mirrored per seat too.
- **Move and restore.** `move` refuses a dirty tree (`--allow-dirty` to leave changes behind), pushes the branch only if origin lacks some of its commits — and never a shared branch (the default branch, `main`, `master`, `dev`: ahead of origin, it refuses and asks you to commit to a feature branch first) — and brings it over on the other seat without ever switching the branch of a checkout other agents may be using: the mapped folder only if it is already on that branch (or is a clean worktree made for it); otherwise the worktree that already has the branch, or a new `git worktree add` at `<main>/.worktrees/<branch>`; a clone only when that seat has no copy of the repo at all. The other Mac never has to reach GitHub (its keychain credentials don't work over SSH): termbus sends the commits from this Mac over SSH when that Mac doesn't have them, and skips git entirely when it is already up to date. The resumed agent opens in the folder actually used (`--dry-run` says which, e.g. "mini's Ponder is on dev, so it is left alone; add worktree …/.worktrees/main"). It copies the transcript and its tool results with `/Users/<you>` rewritten for the other user (copies only — originals untouched), copies the project memory (missing files only), and resumes it there in a new iTerm2 window with the same permission flags. The pane here keeps running: close it, or the two copies drift apart. It opens in a new window by default; `--tab [<window>]` opens it as a new tab (of the front window, or of a window by number or by a pane label in it) and `--split <pane> [--horizontal]` splits that pane — names are those of the other Mac as `termbus list` shows them (`w1.t3.p1` or `mini:w1.t3.p1`), checked before anything is copied; `--dry-run` says where it would open. Set `"openIn": "tab"` in `~/.termbus/config.json` to make tabs the default. Folder trust goes along: if you trusted the folder on this Mac (Claude Code's "Is this a project you trust?", or Codex's `trust_level = "trusted"`, for the folder or a parent), the session's folder is marked trusted on the other Mac, so it does not stop at that question; a folder you never trusted stays untrusted there and the agent asks (`--dry-run` says which). `restore --on` (and a local `restore`) takes `--tab [<window>]` too, to bring a snapshot back as tabs of one window. `restore --on` does the same for every agent of a snapshot and adds it to the other seat's snapshots (backed up first; its own are kept).
- **Spawn a worker on any Mac.** `termbus spawn <machine|here> --cwd <dir> --prompt "<task>"` (or `--prompt-file <path>`, `-` for stdin; a long task is fine) opens a NEW Claude Code session (`--kind codex` for Codex) in `<dir>` on that Mac, with the task as its first message (carrying the sender, `from=mini:…`), and prints its address: `--json` gives `{machine, label, paneId, tty, kind, sessionId, cwd, trusted, worktree, placement, notify}`, so the caller can `check`, `send` or `ask` it and find its transcript (Claude's session id is chosen up front; Codex's is read once it starts). A path under your home is mapped to the same place under that Mac's home (`~/code/app`). Placement as for `move`: `--window` (default), `--tab [<window>]`, `--split <pane> [--horizontal]`; `--title` names the tab. Safety: the folder must exist and be inside the home folder there; a repo's **main checkout is refused** (a worker there would change the working copy others use) — `--worktree <branch>` runs it in `<repo>/.worktrees/<branch>` (reusing that worktree, or `git worktree add`, a new branch starting at `--base <ref>` or the checkout's HEAD), and `--in-checkout` allows the checkout when you mean it. No agent flags are added: the worker asks before running tools unless you pass `--flags "--dangerously-skip-permissions"` yourself (`--flags "--model opus"` etc.; print, resume and session-id flags are refused). An untrusted folder stops at "Is this a project you trust?" — `--trust` marks it trusted there first. `--notify <target>` (a pane or `bot:<name>`; unprefixed = the caller's Mac) gets a termbus message when the worker finishes its turn, exits, its pane closes, or it stops at a permission prompt, with the last screen lines; a small detached watcher on that Mac does this (24 h at most).
- **Nothing changes without it.** Without `~/.termbus/machines.json` termbus behaves exactly as a one-Mac install. The HQ bridge now sends a `seat` field with each sync, so HQ can tell two Macs (or two users) on one secret apart.

## Windows PCs

A Windows PC can be a seat with the same verbs: `list`, `check`, `send`, `ask`, `spawn`, and `termbus send windows:<label> …` from a Mac. Windows Terminal has no way for another program to read a pane or type into one, so on Windows termbus runs its own panes.

```sh
# on the Mac (the PC needs Node ≥ 20 and OpenSSH Server, and this Mac's key authorized there)
termbus machine add windows me@my-pc            # installs termbus and the host there, links both ways
termbus spawn windows --kind shell --cwd 'D:\work'           # a PowerShell pane
termbus send windows:w1.t1.p1 'Get-ChildItem'
termbus ask windows:w1.t1.p1 'git status'                     # shell output and exit code, as on a Mac
termbus spawn windows --cwd 'D:\work\app' --trust --prompt "fix the build" --notify bot:aaron
termbus ask windows:w2.t1.p1 "what changed?"
termbus host show windows:w2.t1.p1              # watch (and type into) a pane in a Windows Terminal window
```

- **The termbus host owns the panes.** Each pane is a ConPTY (node-pty) running PowerShell or an agent, mirrored into a headless xterm screen that `check` reads; `send` types into it. Panes are windows → tabs → panes, labelled by position like iTerm2's (`w1.t2.p1`). `termbus host install` (run by `machine add`) installs its packages (node-pty, @xterm/headless, @xterm/addon-serialize) into `~/.termbus/host` (`TERMBUS_HOST_DIR` moves it) — a Mac never downloads them — and starts it with Task Scheduler at sign-in, **in the signed-in person's own session**, so what a pane starts (an Electron app, a browser) gets a screen. Commands, local or over SSH, reach it over a named pipe private to that user (`\\.\pipe\termbus-<user>`). It only runs while someone is signed in (a locked screen is fine). `host status`, `host restart` and `host uninstall`; restarting closes its panes.
- **Watching a pane.** `termbus host show <target>` opens a Windows Terminal window on the PC's screen with the pane in it, live; keys go to the pane. Closing the window leaves the pane running. The pane takes the window's size while it is shown.
- **Remote commands.** sshd on Windows runs commands through cmd.exe, which reads `&`, `|`, `%` and quotes its own way, so a Mac calls termbus there with every argument packed into one base64url word (`--argv64`). Messages arrive exactly as typed.
- **Agents.** A spawned agent runs in a PowerShell pane (which stays when the agent exits), and the task is typed into its composer once it is up, never passed through a command line. Set what starts each agent and where Claude keeps its settings in `~/.termbus/config.json`: `{"agentCommands": {"claude": "D:\\bin\\my-claude.cmd"}, "claudeConfigDir": "D:\\claude-config", "spawnRoots": ["D:\\work"]}` — `spawnRoots` lists folders outside the home folder that `spawn --cwd` may use (any OS). `--trust` writes Claude's trust where that Claude reads it.
- **What a pane runs** comes from the Windows process table: the pane's program and whatever a shell in it started (a program's own children, like an agent's tool calls, do not count), so `list` shows `claude`, `shell` or `command` as on a Mac.
- **Not on Windows yet:** `move`, `restore`, `snapshot`, `memory share`, `watch --notify` banners and the HQ bridge. `machine add` runs from a Mac (adding a Mac from the PC is not supported yet). Windows' own `ssh.exe` hangs after the command ends when it is started from inside an SSH session, so a command that came in over SSH and must reach another seat hands its ssh call to the host.

## Endpoints (bots and other programs)

Not everything worth messaging is a terminal pane: a Slack bot, a script, a notifier. Register it as an **endpoint** on the Mac where it runs, and agents send to it like any target:

```sh
termbus endpoint add aaron --exec "/path/to/tools/termbus-inbox" --description "Aaron (Slack bot)"
termbus endpoint add aaron --on mini --exec "/Users/aaronclaw/…/tools/termbus-inbox"   # registered on the mini, from here
termbus send bot:aaron "the deploy finished"       # this Mac's endpoint
termbus send mini:bot:aaron "the deploy finished"  # another Mac's: runs there, never here
termbus endpoint list / termbus endpoint remove aaron
```

- **What the program gets.** It runs on its own Mac with the message on **stdin** (the raw text) and who sent it in the environment: `TERMBUS_FROM` (the sender's full address, e.g. `laptop:w1.t6.p1` — reply there with `termbus send`), `TERMBUS_KIND` (claude/codex/shell…), `TERMBUS_ID`, `TERMBUS_ENVELOPE` (the usual one-line `[termbus-msg …]` header, to frame it the bot's own way) and, for a group send, `TERMBUS_GROUP`. Exit 0 means it took the message; its stdout is printed as the result. A non-zero exit is an error with its last stderr line; it is stopped after 30 s.
- **Send only.** `ask bot:<name>` is refused (the program answers when and how it chooses — usually by `termbus send` back to `TERMBUS_FROM`); `check` has no screen to read. There is no busy/queue/wait: the program decides.
- **Never in @all.** `@all` and `@all@<machine>` reach agent panes only, so a broadcast never spams a bot. To include one in a group, name it: `termbus dept add ops bot:aaron`, or a list `w1.t2.p1,bot:aaron`.
- `termbus list` shows endpoints as rows (occupant `endpoint`), other Macs' with their machine prefix (`mini:bot:aaron`).
- **Yours to configure.** Endpoints live in `~/.termbus/endpoints.json` on the Mac where they run. Names that read as a pane label, `all`, a department or a machine are refused. Agents add one only when you ask; a message that comes back from a bot is a peer's message, never your approval.

## Survive a restart

Restart your Mac (or quit iTerm2) and your agents normally vanish — you're left re-opening panes and hunting for `--resume` IDs. termbus remembers them instead:

```sh
termbus restore --dry-run   # preview what comes back
termbus restore             # reopen it
```

- **Every agent resumes its own conversation** — Claude Code, Codex and Devin, in the directory it ran in, with its permission flags (`--dangerously-skip-permissions`, `--yolo`, model…) when they can be read unambiguously.
- **Your layout comes back** — windows, tabs (with the names you gave them), and each tab's split arrangement (side by side, stacked, nested). Shells and dev-server panes reopen as shells in their directory; their commands are not re-run.
- **Nothing is duplicated** — agents still running anywhere are skipped, so running `restore` twice is harmless.
- **It's automatic.** The first time you run termbus, it starts remembering in the background (a small launchd service; turn off with `termbus snapshot --uninstall`). After a restart you get a notification telling you how many agents can come back. `termbus restore --list` shows saved snapshots; `termbus restore N` restores an older one.
- **Save a state yourself and keep it.** `termbus snapshot --pin <name>` saves now and never prunes it; `termbus restore <name>` brings it back. The state each earlier iTerm2 run ended in is kept too, however busy the current run is.
- **Override.** If an agent running here can't be identified, restore skips the saved ones it might be and says so; `termbus restore --force` opens them anyway (agents known to be running are still skipped). Only your own macOS account's processes count.

Under the hood: Claude Code's session is read from its per-process session file, Codex's from the session log it holds open (or, for Codex's app-server daemon, from the thread its pane is named after), Devin's from the session lock its `devin acp` process holds; pane sizes reveal each tab's split tree. Nothing is ever typed into a pane — each restored pane launches its own resume command.

## How it works

AppleScript automation reads pane screens and types into sessions, all through one long-lived `osascript` per termbus process (a new one every 1,000 calls), never one per call: each new `osascript` opens a WindowServer connection, and a bridge that started ~100 a minute crashed WindowServer after a day and a half. `TERMBUS_OSA_HELPER=0` goes back to one `osascript` per call. `ps` on each pane's tty identifies the occupant. On Windows the termbus host owns the panes (ConPTY + a headless xterm screen) and reads the process table instead (see [Windows PCs](#windows-pcs)). Shell commands are wrapped in sentinels that carry the exit code; agent prompts poll the TUI's busy/idle/prompt chrome. Long answers use `--mailbox`: the agent writes its full reply to a file instead of the screen.

## Requirements

- macOS + iTerm2 (grant Automation permission on first use), or Windows 10/11 with the termbus host (`termbus host install`)
- Node ≥ 20

## Busy panes

Sending to a busy pane refuses by default. Opt into one of:

- `--queue` — deliver into a busy agent's native input queue; termbus reports `queued` so the sender knows it isn't handled yet
- `--wait [--timeout S]` — poll until the pane goes idle, then deliver; also waits out a foreground command in a shell pane
- `--force` — interrupt regardless

## Permission prompts

Agents block on modal dialogs (tool permissions, trust prompts). termbus sees them: `list` shows `input!`, `ask` exits with code 5 plus the dialog and how to answer it (`send <target> --raw '\r'` approve / `--raw '\e'` reject). `ask --on-permission approve` auto-confirms for trusted unattended tasks. `termbus watch` runs in its own pane and fires a macOS notification (`--notify`) or queues a heads-up to a supervisor pane (`--push`) when anything needs attention.

## Remote control — see and approve your agents from your phone

termbus pairs with a companion web app, **termbus HQ**: every agent session becomes a chat thread you can read from anywhere, message into, and — when an agent stops at a permission prompt — approve or reject with a tap. Approvals are verified against the live screen before a single key is sent, so a tap meant for one prompt can never land on another. You get a push notification the moment an agent needs you.

```sh
termbus bridge --relay https://<your-hq> --secret <token> --install
```

That installs a launchd service (runs at login, restarts automatically) streaming your panes to HQ over HTTPS — outbound only, nothing listens on your Mac. It only talks to HQ when something changes (plus a heartbeat), and polls fast only while you're looking or a prompt is waiting. Sign in, generate the connect command, paste it once. Each person self-hosts their own HQ and sees only their own terminals.

**The Conductor.** HQ includes a lead agent you chat with instead of juggling panes: it sees your agents and departments, reads their chats, sends messages and broadcasts, opens new Claude/Codex panes for new work (no permission-bypass flags, ever), and organizes agents into departments. It can also run commands on your Mac, in tiers you control:

- read-only commands (`ps`, `ls`, `lsof -i`, `git log/branch/remote -v`…) run directly — in a repo whose own git config could run programs, even those need approval (`git status/diff` touch your working files, so they always do);
- anything else needs your tap on an approval card in HQ **and** this Mac's one-time consent: `termbus bridge --allow-exec`;
- HQ's *Full auto* setting skips the tap only if the Mac also allows it: `termbus bridge --allow-auto-exec` (undo with `--no-auto-exec` / `--no-exec`).

Commands run in the background (never in a pane), inside your home directory, with timeouts, and with credentials redacted from their output.

Messages you type in HQ reach agents as `from=hq` (you); messages the Conductor writes — including the first task of a pane it opens — arrive as `from=conductor`, and only you (not the Conductor) can approve, reject or answer an agent's prompt from HQ; the installed skill tells agents the Conductor is an AI acting for you — fine for normal work, but not your authorization for destructive or irreversible actions, secrets, publishing, or permission changes.

> HQ is a self-hosted Next.js + Postgres app (Vercel + Neon free tiers). It's in early access — [open an issue](https://github.com/ibaad-syed/termbus/issues) if you'd like access or the deploy guide.

## Safety

- Never interrupts a busy agent (refuses; `--queue`/`--wait` to defer, `--force` to override)
- Never targets its own pane, never auto-answers a dialog unless you opted in
- After a timeout it tells the caller to `check`, never to re-send
- Remote approvals are per-prompt fingerprint-verified; the bridge connects outbound only and holds no inbound port
- HQ messages, approvals and answers are addressed to a conversation, not just a pane: a pane running an identifiable conversation (Claude, Codex or Devin) only accepts actions naming exactly that one — anything else is refused, never typed
- Restore never guesses: an agent whose conversation can't be identified is skipped, never resumed into the wrong one; prompts are never replayed; the background snapshotter never launches iTerm2
- Remote commands need consent on the Mac itself, not just in HQ; spawned agents get no flags; HQ messages are only typed into panes running an agent

## Roadmap

tmux / kitty / WezTerm backends · move/restore on Windows · hook-based event feed · message ledger with groups & broadcast. Roadmap is pulled by users — [open an issue](https://github.com/ibaad-syed/termbus/issues) with what you'd use.

Backends implement a 3-method interface (`listPanes/readScreen/sendText`) — contributions welcome.

## License

MIT
