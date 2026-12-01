# Multi-Mac seats — implementation plan

Spec: `docs/superpowers/specs/2026-12-01-multi-mac-seats-design.md`. One commit per step, tests next to the
existing ones (`tests/`), SSH stubbed through `RemoteExec`, tmp dirs for `~/.termbus` and `~/.claude`.

1. `src/core/seat.ts` + `src/core/machines.ts`: seat id, registry load/save (`TERMBUS_MACHINES_FILE`),
   `splitSeatTarget`, `splitGroupSeats`. Test: no file → null registry, unprefixed targets unchanged.
2. `src/core/remote.ts`: `RemoteExec`, `sshArgs`, `runTermbus` (bin / zsh fallback, 126/127 re-learn,
   255 → `MachineOfflineError`), `--sender` validation.
3. Commands: `list` (MACHINE column, `--here`), `check`, `send`, `ask` (+ batch), `broadcast` / group sends,
   `dept add/remove` forwarding, `whoami`, envelope `--sender`. Test: forwarding argv, offline handling,
   v0.5 output with no registry.
4. Bridge: `seat` field in `/api/bridge/sync`; snapshots record `seat` when a registry exists.
5. `src/core/merge.ts` (three-way per-file plan) + `src/memory/*` (store, mapping, git-remote keys, local fold,
   remote sync over rsync) + `memory share|status|sync|unshare`; sync hook in `snapshot --watch`.
6. `src/move/*`: path mapping, Claude dir encoding, transcript locate + rewrite, git sync, `move`, `open-agent`,
   `snapshot import`, `restore --on`.
7. `machine add|list|remove|name|link|ping`, `seat` with injectable steps (Tailscale, Remote Login, keys, install).
8. README "Multiple Macs", skill text, CLI help. Full suite + typecheck.
