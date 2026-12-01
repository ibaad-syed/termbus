# termbus across several Macs — seats

Date: 2026-12-01. Status: approved design, built on `feat/multi-mac-seats`.

## Problem

termbus drives iTerm2 panes on one Mac. A person with a laptop and an always-on Mac mini (or two macOS users
on one Mac) wants agents on any of them to see and message each other, and to continue a conversation on
another Mac with its memory. Today:

- nothing identifies a Mac or a user: pane labels (`w1.t1.p1`), envelopes (`from=w1.t1.p2`), snapshots and
  the HQ bridge sync carry no machine or user, so two bridges on one HQ secret are indistinguishable;
- Claude Code stores memory by working directory with the username in it
  (`~/.claude/projects/-Users-<user>-Documents-GitHub-Ponder/memory/`), so another user (or Mac) starts empty;
- `restore` only reopens on the Mac that took the snapshot.

## Concepts

**Seat** = one macOS user on one Mac. Seat id `<user>@<localhostname>` (lower case, e.g.
`aaronclaw@aarons-mac-mini`), plus a short **name** the person picks (`mini`, `laptop`). Two users on one Mac
are two seats. Names are what people and agents type; ids are what bridges and snapshots record.

**Seat address** `name:target` (`mini:w1.t2.p1`, `mini:self` is refused). An unprefixed target means this
seat, exactly as in v0.5. A prefix counts as a seat only when it is a registered seat name (or this seat's own
name); anything else (a title containing a colon) resolves as before.

**Groups** gain an optional seat suffix: `@all@mini`, `@api@mini`; comma lists may mix seats
(`w1.t1.p1,mini:w1.t2.p1`). `@all` alone stays this seat only.

## Registry: `~/.termbus/machines.json`

```json
{ "v": 1,
  "self": { "name": "laptop", "seat": "ibrahimibaadsyed@ibrahims-macbook-pro" },
  "machines": { "mini": { "ssh": "aaronclaw@aarons-mac-mini-1", "home": "/Users/aaronclaw",
                          "seat": "aaronclaw@aarons-mac-mini", "bin": ["/opt/homebrew/bin/node", "/opt/.../cli.js"] } } }
```

`TERMBUS_MACHINES_FILE` overrides the path. Without this file every command behaves byte-for-byte as v0.5:
no SSH, no extra columns, no extra fields in snapshots. The seat id is then derived on the fly and never
written anywhere except the bridge sync (an extra field old HQs ignore).

Migration: none needed. When the file exists without `self`, the first read fills `self` from the derived seat.
Memory, snapshots and departments are never moved or rewritten by an update.

## Transport: SSH, no daemon

A remote operation is `ssh <target> <node> <cli.js> <cmd> … --json`, every argument shell-quoted.

- `bin` (absolute node + cli.js) is learned at `machine add` through `zsh -ilc` (nvm lives in `.zshrc`), so
  later calls need no login shell. When it fails with 126/127 (node upgraded), termbus re-learns it once.
  Without `bin`: `/bin/zsh -lc 'termbus …'`.
- Options: `BatchMode=yes`, `ConnectTimeout=3`, `ServerAliveInterval=5`, `ServerAliveCountMax=2`,
  `ControlMaster=auto`, `ControlPath=~/.termbus/ssh/%C`, `ControlPersist=60`.
- ssh exit 255 = offline/unreachable → `MachineOfflineError` (exit 6) with the machine name; nothing hangs:
  every call has a deadline (`list`: 8 s; `ask`: its timeout + 30 s).
- The remote command's stdout/stderr and exit code are passed through, so `ask` exit 3/4/5 mean the same.
- All SSH goes through one injectable `RemoteExec` (tests stub it; no network in tests).

## Commands

- `list`: with machines, all online seats in parallel, a MACHINE column, labels shown `name:label` for other
  seats; offline seats print `<name>  offline`. `--here` = this seat only (and is what the remote call uses).
  `--json` adds `machine` and `target` to each pane; offline seats go to stderr.
- `check / send / ask`: a seat-prefixed target is forwarded to that seat. The sender is passed as
  `--sender <myname>:<mylabel> --sender-kind <kind>` so the recipient sees `from=laptop:w1.t6.p1`.
  `--sender` only accepts `<seat-name>:<label>` (it can never claim `hq`/`conductor`).
- `ask --batch` may mix seats: each remote entry is its own remote ask, in parallel.
- `send/broadcast` group specs are split per seat; each seat's share goes in one remote `broadcast`.
- `dept add|remove <name> mini:<target>…` runs on that seat (departments belong to a seat; all targets of one
  command must be on one seat). `@api@mini` addresses a remote department.
- `whoami` gains `seat` and `seatName` when machines are configured.
- Envelopes: unchanged format; `from=` may be `name:label`. Old `from=w1.t1.p2` still parse.

## `termbus machine`

- `machine add <name> <ssh-target> [--back <ssh-target>] [--from-local] [--yes]`:
  1. names this seat if it has no name yet (`--self-name`, else asks, default from the host name);
  2. Tailscale: if no `tailscale` CLI/app, offers `brew install --cask tailscale` (asks; skipped with
     `--no-tailscale`), and opens the app for sign-in if it is not logged in. Never required: any SSH target works;
  3. Remote Login on this Mac (so the other seat can reach back): probe `127.0.0.1:22`; if closed, open
     `x-apple.systempreferences:com.apple.Sharing-Settings.extension` and say what to switch on (admin needed);
  4. `~/.ssh/id_ed25519` is made if missing (no passphrase, comment `termbus <seat>`);
  5. key login check (`BatchMode`). If it fails, the human installs the key: when termbus runs in a person's
     shell on a TTY it runs `ssh-copy-id` in the foreground (the password goes to ssh, never to termbus); when an
     agent runs it, termbus stops and prints the command for the human (`! ssh-copy-id …`). No password ever
     passes through an agent;
  6. learns the other seat (`whoami`, home, host name, node, termbus, version). Installs or updates termbus
     there when missing or older (asks; `npm install -g termbus@<this version>`, or with `--from-local` a
     `npm pack` of this install copied over), then `termbus install-skill` there;
  7. the reverse direction: the other seat's public key is fetched (made if missing) and appended to this Mac's
     `~/.ssh/authorized_keys` (asks), and the other seat registers this one (`machine link`) with the SSH target
     it should use to reach back (`--back`, default `<user>@<tailscale DNS name>` or `<user>@<host>.local`);
  8. both-directions check: here → there → here (`machine ping`), reported per leg.
- `machine list [--json]`: registered seats with online/offline and version.
- `machine remove <name>`: drops it from the registry and closes its SSH master. Keys are left (printed how to
  remove).
- `machine name <name>`: sets this seat's name. Internal: `machine link`, `machine ping`, `seat --json`.

## Shared memory

Opt-in per project: `termbus memory share [path]` (default: cwd's repo). Global: `termbus memory share --global`
(`~/.claude/CLAUDE.md`, `~/.claude/skills/`).

- Store `~/.termbus/shared/` (one copy per project), synced between seats:
  - `projects/<key>/memory/…` where `<key>` is the repo's normalised git remote (`github.com/org/repo`, slugged
    to `github.com__org__repo`), not its folder path;
  - `global/CLAUDE.md`, `global/skills/…`;
  - `seats/<seat-id>/org.json`, `seats/<seat-id>/snapshots.json` (each seat's own, mirrored read-only for
    `restore --on` and backup).
- Local mapping `~/.termbus/memory.json` (`TERMBUS_MEMORY_FILE`): `{ v, global, projects: { key: { remote, cwd } } }`.
  A seat with sharing on also maps keys it receives by finding a local checkout with the same remote (it reads
  the cwd of each `~/.claude/projects/*` transcript).
- `share` copies the existing memory into the store; it never moves or deletes the original.
- Sync runs inside the existing background snapshot service (`snapshot --watch`), every 60 s, when
  `memory.json` exists. Each step is a three-way per-file merge against the last synced state (a base manifest
  of sha256 per path):
  - changed on one side only → copied over (mtime kept);
  - changed on both, different → newer mtime wins, the other is kept next to it as
    `<name>.conflict-<seat-name>-<yyyymmddHHMMSS><ext>` on both sides;
  - deleted on one side and unchanged on the other → deleted there too (moved to `~/.termbus/shared/.trash/`);
  - deleted on one side and changed on the other → the change wins.
  Steps: Claude dir ↔ store (per mapped project, and global), then store ↔ each online seat's store (rsync over
  the same SSH master with `--files-from`, preserving times). Either seat may start a sync with the other (so it
  works when only one direction is reachable): it takes the other seat's sync lock first (`memory lock`, the same
  lock that seat's own rounds take; busy = try next round), and afterwards both seats store the same base for the
  pair, keyed by seat id (`memory set-base`), so whichever starts next sees the same "last synced" state. The
  service runs a round every 60–80 s (jitter, so two Macs drift apart instead of colliding).
- `memory status`, `memory sync` (now), `memory unshare <key>` (stops syncing; files stay).

## Move and restore across seats

`termbus move <pane> <machine> [--allow-dirty] [--dry-run]` (claude and codex panes on this seat):

1. the pane's conversation id and cwd (as restore reads them);
2. git: in a repo, refuses a dirty tree unless `--allow-dirty`; pushes the current branch (`git push -u origin
   <branch>`); on the target, clones into the mapped path if missing, else refuses a dirty tree there, then
   `fetch` + `checkout <branch>` + `merge --ff-only`;
3. the transcript: Claude `~/.claude/projects/<enc(cwd)>/<id>.jsonl` and its `<id>/` folder (tool results);
   Codex `~/.codex/sessions/…/rollout-…-<id>.jsonl`. Copies are written with `<srcHome>` → `<dstHome>` rewritten
   (text files only); the originals are untouched. Claude's directory name is re-encoded for the target path
   (`/` and `.` → `-`). An existing different transcript on the target is refused (`--overwrite` replaces it,
   keeping a `.bak`);
4. project memory: copied to the target's memory folder for the same project, adding missing files only (when
   memory sharing is on it is already there);
5. opens `claude --resume <id>` (or `codex resume <id>`) with the original posture flags in a new iTerm2 window
   on the target (`termbus open-agent`, which reuses restore's launch scripts). The original pane keeps running;
   termbus says so (two live copies of one conversation diverge).

Path mapping: a path under the source home maps to the same path under the target home; other paths are kept.

`termbus restore [--generation N] --on <machine> [--allow-dirty] [--dry-run]`: the same per agent (git once per
repo; an agent whose repo cannot be synced is skipped with the reason), then the generation (paths rewritten,
`instance: "from:<seat>"`, `seat` kept) is merged into the target's `snapshots.json` with a new id after a
backup (`snapshots.json.bak-<ts>`), keeping all its own generations (`snapshot --import`; it goes in before the running terminal's own
generations, so it never triggers the "agents were open before iTerm restarted" notification), and the target runs
`restore --generation <new id>`.

## HQ bridge

`/api/bridge/sync` gains `seat: { id, name, user, host }`. Pane ids are iTerm UUIDs (unique), but labels
collide across seats; HQ should key a bridge by `seat.id` (default seat when absent) and show `name:label`.
Old HQ ignores the field. This repo does not change HQ.

## Not in scope

Moving a pane that lives on another seat (run `move` there); syncing Codex/Devin memory (they have none of
Claude's kind); departments spanning seats; tmux backends.
