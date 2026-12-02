# Changelog

## Unreleased

## 0.6.3 — 2026-12-02

`termbus move` is safer with git:

- **A git worktree stays a worktree.** Moving an agent that works in a linked worktree no longer clones the whole repo on the other Mac. termbus uses the worktree there that already has the branch, or adds one with `git worktree add` from that Mac's main checkout. It clones only when that Mac has no copy of the repo at all.
- **Pushes only what is new, and never a shared branch.** The branch is pushed only when origin is missing some of its commits. termbus never pushes the default branch, `main`, `master` or `dev`: if one of those has commits origin does not have, the move stops and asks you to commit to a feature branch first.
- **Never switches the branch of a checkout on the other Mac.** Other agents may be working there. termbus uses a folder only when it is already on the branch (or is a clean worktree made for it). Otherwise it uses or adds a worktree at `<main>/.worktrees/<branch>` and resumes the agent there, in the same subfolder.
- `--dry-run` says what would be pushed and where the branch would land on the other Mac.
