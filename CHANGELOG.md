# Changelog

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
