import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { TermbusError } from '../core/errors.js'
import type { Backend, CreatePaneOptions, Pane } from '../core/types.js'
import { setTabTitlesViaPython } from './iterm-python.js'
import { HelperLostError, HelperScriptError, HelperUnavailableError, sharedOsaHelper } from './osa-helper.js'

const execFileP = promisify(execFile)

const FS = String.fromCharCode(31) // unit separator between fields
const RS = String.fromCharCode(30) // record separator between panes

const LIST_SCRIPT = `
on run argv
  set fieldSep to character id 31
  set recSep to character id 30
  set out to ""
  tell application "iTerm2"
    set wIdx to 0
    repeat with w in windows
      set wIdx to wIdx + 1
      set tIdx to 0
      repeat with t in tabs of w
        set tIdx to tIdx + 1
        set pIdx to 0
        repeat with s in sessions of t
          set pIdx to pIdx + 1
          set out to out & wIdx & fieldSep & tIdx & fieldSep & pIdx & fieldSep & (id of s) & fieldSep & (tty of s) & fieldSep & (name of s) & recSep
        end repeat
      end repeat
    end repeat
  end tell
  return out
end run
`

// Same as LIST_SCRIPT, but never launches iTerm2: \`tell application\` would
// start it, so check first. Background snapshots must not reopen a terminal
// the user just quit.
const LIST_IF_RUNNING_SCRIPT = LIST_SCRIPT.replace(
  'on run argv\n',
  'on run argv\n  if application "iTerm2" is not running then return "NOT_RUNNING"\n',
)

const READ_SCRIPT = `
on run argv
  set target to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (id of s) is target then return contents of s
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found: " & target
end run
`

// ONE write per run, as the script's last action, to the session resolved by
// id and re-checked by id immediately before writing (a `repeat` reference is
// positional — if a sibling pane closed mid-walk it could point elsewhere).
// argv: id, payload, newline ("1" = write text with newline, i.e. Enter).
const WRITE_SCRIPT = `
on run argv
  set target to item 1 of argv
  set payload to item 2 of argv
  set withNewline to item 3 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (id of s) is target then
            if (id of s) is not target then error "session moved: " & target
            if withNewline is "1" then
              tell s to write text payload
            else
              tell s to write text payload newline NO
            end if
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found: " & target
end run
`

const RENAME_SCRIPT = `
on run argv
  set target to item 1 of argv
  set newName to item 2 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (id of s) is target then
            tell s to set name to newName
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found: " & target
end run
`

// Layout creation. argv: command ("" = profile default), profile ("" =
// default profile; an unknown name falls back to default), then the target.
// With a command, the pane runs it instead of the profile's shell, so nothing
// has to be typed into a pane whose readiness is unknown.
const CREATE_WINDOW_SCRIPT = `
on run argv
  set cmd to item 1 of argv
  set prof to item 2 of argv
  tell application "iTerm2"
    set w to missing value
    if prof is not "" then
      try
        if cmd is "" then
          set w to (create window with profile prof)
        else
          set w to (create window with profile prof command cmd)
        end if
      end try
    end if
    if w is missing value then
      if cmd is "" then
        set w to (create window with default profile)
      else
        set w to (create window with default profile command cmd)
      end if
    end if
    return id of current session of w
  end tell
end run
`

const CREATE_TAB_SCRIPT = `
on run argv
  set cmd to item 1 of argv
  set prof to item 2 of argv
  set target to item 3 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (id of s) is target then
            set nt to missing value
            if prof is not "" then
              try
                if cmd is "" then
                  tell w to set nt to (create tab with profile prof)
                else
                  tell w to set nt to (create tab with profile prof command cmd)
                end if
              end try
            end if
            if nt is missing value then
              if cmd is "" then
                tell w to set nt to (create tab with default profile)
              else
                tell w to set nt to (create tab with default profile command cmd)
              end if
            end if
            return id of current session of nt
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found: " & target
end run
`

const SPLIT_SCRIPT = `
on run argv
  set cmd to item 1 of argv
  set prof to item 2 of argv
  set target to item 3 of argv
  set stacked to (item 4 of argv) is "h"
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (id of s) is target then
            set ns to missing value
            if prof is not "" then
              try
                if stacked then
                  if cmd is "" then
                    tell s to set ns to (split horizontally with profile prof)
                  else
                    tell s to set ns to (split horizontally with profile prof command cmd)
                  end if
                else
                  if cmd is "" then
                    tell s to set ns to (split vertically with profile prof)
                  else
                    tell s to set ns to (split vertically with profile prof command cmd)
                  end if
                end if
              end try
            end if
            if ns is missing value then
              if stacked then
                if cmd is "" then
                  tell s to set ns to (split horizontally with default profile)
                else
                  tell s to set ns to (split horizontally with default profile command cmd)
                end if
              else
                if cmd is "" then
                  tell s to set ns to (split vertically with default profile)
                else
                  tell s to set ns to (split vertically with default profile command cmd)
                end if
              end if
            end if
            return id of ns
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found: " & target
end run
`

// Sizes, profiles and window shapes for layout capture. Never launches iTerm2.
const GEOMETRY_SCRIPT = `
on run argv
  if application "iTerm2" is not running then return "NOT_RUNNING"
  set fieldSep to character id 31
  set recSep to character id 30
  set out to ""
  tell application "iTerm2"
    repeat with w in windows
      set b to bounds of w
      set ww to (item 3 of b) - (item 1 of b)
      set wh to (item 4 of b) - (item 2 of b)
      repeat with t in tabs of w
        repeat with s in sessions of t
          set out to out & (id of s) & fieldSep & (columns of s) & fieldSep & (rows of s) & fieldSep & ww & fieldSep & wh & fieldSep & (profile name of s) & recSep
        end repeat
      end repeat
    end repeat
  end tell
  return out
end run
`

// Tabs the user named (Edit Tab Title), by position. An unnamed tab has an empty
// override and is left out. Never launches iTerm2.
const TAB_TITLES_SCRIPT = `
on run argv
  if application "iTerm2" is not running then return "NOT_RUNNING"
  set fieldSep to character id 31
  set recSep to character id 30
  set out to ""
  tell application "iTerm2"
    set wIdx to 0
    repeat with w in windows
      set wIdx to wIdx + 1
      set tIdx to 0
      repeat with t in tabs of w
        set tIdx to tIdx + 1
        set nm to ""
        try
          tell current session of t to set nm to (variable named "tab.titleOverride")
        end try
        if nm is missing value then set nm to ""
        if nm is not "" then set out to out & wIdx & fieldSep & tIdx & fieldSep & nm & recSep
      end repeat
    end repeat
  end tell
  return out
end run
`

export function parseTabTitlesOutput(raw: string): Array<{ windowIndex: number; tabIndex: number; title: string }> {
  const out: Array<{ windowIndex: number; tabIndex: number; title: string }> = []
  for (const rec of raw.split(RS)) {
    const f = rec.split(FS)
    if (f.length < 3) continue
    const windowIndex = Number(f[0])
    const tabIndex = Number(f[1])
    const title = f.slice(2).join(FS).trim()
    if (Number.isInteger(windowIndex) && Number.isInteger(tabIndex) && title) out.push({ windowIndex, tabIndex, title })
  }
  return out
}

export interface PaneGeometry {
  cols: number
  rows: number
  windowPx: { w: number; h: number }
  profile: string
}

export function parseGeometryOutput(raw: string): Map<string, PaneGeometry> {
  const out = new Map<string, PaneGeometry>()
  for (const rec of raw.split(RS)) {
    const f = rec.split(FS)
    if (f.length < 6) continue
    out.set(f[0], {
      cols: Number(f[1]),
      rows: Number(f[2]),
      windowPx: { w: Number(f[3]), h: Number(f[4]) },
      profile: f.slice(5).join(FS),
    })
  }
  return out
}

/**
 * iTerm raises -1719 "Invalid index" when a window/tab/session disappears
 * while a script is walking `every window` (another app opening or closing
 * panes at the same moment). Only scripts whose sole side effect is their
 * final action may be retried: LIST/READ have none, and WRITE_SCRIPT performs
 * exactly one write as its last step, so a -1719 means that write didn't
 * happen. A multi-write sequence (text, then Enter) must never be retried as
 * a whole — sendText retries each single write on its own.
 */
type OsaRunner = (script: string, args: string[]) => Promise<string>

async function osascriptRetrying(script: string, args: string[], attempts = 3, run: OsaRunner = osascript): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return await run(script, args)
    } catch (err) {
      if (i >= attempts || !(err instanceof Error) || !err.message.includes('(-1719)')) throw err
      await new Promise((r) => setTimeout(r, 150 * i))
    }
  }
}

/**
 * Set by another Mac running termbus here over SSH: osascript can sit for
 * minutes behind macOS's one-time Automation prompt, so each call gets a
 * deadline and is killed at it (never piling up). Unset locally: no change.
 */
export function osaTimeoutMs(env: Record<string, string | undefined> = process.env): number | undefined {
  const n = Number(env.TERMBUS_OSA_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export const AUTOMATION_WAIT_MESSAGE = (ms: number) =>
  `iTerm2 did not answer within ${Math.round(ms / 1000)}s — macOS is probably asking on this Mac's screen whether "sshd-keygen-wrapper" may control iTerm2: click Allow (once). ` +
  'If it was dismissed: System Settings → Privacy & Security → Automation → sshd-keygen-wrapper → iTerm2.'

async function osascript(script: string, args: string[], timeout: number | undefined = osaTimeoutMs()): Promise<string> {
  // One long-lived osascript for the whole process (see osa-helper.ts): a
  // process per call opened a WindowServer connection per call, and a polling
  // bridge's ~100 a minute crashed WindowServer after a day and a half.
  const helper = sharedOsaHelper()
  if (helper) {
    try {
      return await helper.run(script, args, timeout)
    } catch (err) {
      if (err instanceof HelperScriptError) throw osascriptFailure(err.stderr, err.message)
      if (err instanceof HelperLostError) {
        if (err.timedOut && timeout) throw new TermbusError(AUTOMATION_WAIT_MESSAGE(timeout), 7)
        throw new TermbusError(`osascript failed: ${err.message}`)
      }
      if (!(err instanceof HelperUnavailableError)) throw err
      // the helper cannot start here: one osascript for this call, as before
    }
  }
  try {
    const { stdout } = await execFileP('osascript', ['-e', script, ...args], {
      maxBuffer: 10 * 1024 * 1024,
      ...(timeout ? { timeout, killSignal: 'SIGKILL' as const } : {}),
    })
    return stdout.replace(/\n$/, '')
  } catch (err) {
    if (timeout && err && typeof err === 'object' && (err as { killed?: boolean }).killed) {
      throw new TermbusError(AUTOMATION_WAIT_MESSAGE(timeout), 7)
    }
    const stderr =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : ''
    throw osascriptFailure(stderr, err instanceof Error ? err.message : String(err))
  }
}

/** termbus's words for a failed osascript, from what it printed on stderr. */
export function osascriptFailure(stderr: string, fallbackDetail: string): TermbusError {
  const detail = stderr.trim() || fallbackDetail
  if (stderr.includes('-1728') || /can.t get application|application .*(isn.t|not) running|-600/i.test(stderr)) {
    return new TermbusError(
      'iTerm2 is not available. termbus needs iTerm2 installed (and running) on macOS — install from https://iterm2.com, then retry.',
    )
  }
  if (stderr.includes('-1743') || /not allowed|authoriz/i.test(stderr)) {
    return new TermbusError(
      'macOS blocked automation of iTerm2. Fix: System Settings → Privacy & Security → Automation → allow your terminal to control iTerm2, then retry.',
    )
  }
  if (stderr.includes('session not found')) {
    return new TermbusError('pane disappeared (session not found) — run `termbus list` again', 2)
  }
  return new TermbusError(`osascript failed: ${detail}`)
}

export function selfSessionIdFromEnv(env: Record<string, string | undefined>): string | null {
  const raw = env.ITERM_SESSION_ID // e.g. "w0t0p0:DAEADA41-…"
  if (!raw) return null
  const idx = raw.indexOf(':')
  return idx >= 0 ? raw.slice(idx + 1) : raw
}

export function parseListOutput(raw: string, selfSessionId: string | null): Pane[] {
  return raw
    .split(RS)
    .filter((rec) => rec.trim().length > 0)
    .map((rec) => rec.split(FS))
    .filter((parts) => parts.length >= 6)
    .map((parts) => {
      const [w, t, p, id, tty] = parts
      const title = parts.slice(5).join(FS)
      return {
        id,
        title,
        tty,
        windowIndex: Number(w),
        tabIndex: Number(t),
        paneIndex: Number(p),
        label: `w${w}.t${t}.p${p}`,
        isSelf: selfSessionId !== null && id === selfSessionId,
      }
    })
}

export class AppleScriptBackend implements Backend {
  readonly name = 'applescript'
  private readonly run: OsaRunner
  constructor(
    private readonly selfSessionId: string | null,
    /** injectable for tests; defaults to the real osascript */
    run?: OsaRunner,
    /** a deadline for every osascript (the termbus service sets one per request) */
    opts: { timeoutMs?: number } = {},
  ) {
    this.run = run ?? ((script, args) => osascript(script, args, opts.timeoutMs ?? osaTimeoutMs()))
  }

  async listPanes(): Promise<Pane[]> {
    const raw = await osascriptRetrying(LIST_SCRIPT, [], 3, this.run)
    return parseListOutput(raw, this.selfSessionId)
  }

  async listPanesIfRunning(): Promise<Pane[] | null> {
    // background snapshots walk every tab while panes open and close: retry a walk that lost its place
    const raw = await osascriptRetrying(LIST_IF_RUNNING_SCRIPT, [], 3, this.run)
    return raw === 'NOT_RUNNING' ? null : parseListOutput(raw, this.selfSessionId)
  }

  async readScreen(paneId: string): Promise<string> {
    return osascriptRetrying(READ_SCRIPT, [paneId], 3, this.run)
  }

  async sendText(paneId: string, text: string, submit: boolean): Promise<void> {
    // Two separate writes: agent TUIs (claude/codex) treat a chunk that
    // arrives with its trailing CR as a paste, so the CR becomes a line break
    // in the composer instead of Enter. A standalone CR after a short delay
    // registers as a real keypress. Each write is its own single-write script,
    // retried on its own — the text is never written twice.
    await osascriptRetrying(WRITE_SCRIPT, [paneId, text, '0'], 3, this.run)
    if (submit) {
      await new Promise((r) => setTimeout(r, 200))
      await osascriptRetrying(WRITE_SCRIPT, [paneId, '', '1'], 3, this.run)
    }
  }

  async setPaneName(paneId: string, name: string): Promise<void> {
    await this.run(RENAME_SCRIPT, [paneId, name.slice(0, 120)])
  }

  async createWindow(opts: CreatePaneOptions = {}): Promise<string> {
    return this.run(CREATE_WINDOW_SCRIPT, [opts.command ?? '', opts.profile ?? ''])
  }

  async createTab(nearPaneId: string, opts: CreatePaneOptions = {}): Promise<string> {
    return this.run(CREATE_TAB_SCRIPT, [opts.command ?? '', opts.profile ?? '', nearPaneId])
  }

  async splitPane(paneId: string, opts: CreatePaneOptions & { stacked?: boolean } = {}): Promise<string> {
    return this.run(SPLIT_SCRIPT, [opts.command ?? '', opts.profile ?? '', paneId, opts.stacked ? 'h' : 'v'])
  }

  async tabTitles(): Promise<Array<{ windowIndex: number; tabIndex: number; title: string }> | null> {
    const raw = await osascriptRetrying(TAB_TITLES_SCRIPT, [], 3, this.run)
    return raw.trim() === 'NOT_RUNNING' ? null : parseTabTitlesOutput(raw)
  }

  async setTabTitles(titles: Array<{ paneId: string; title: string }>): Promise<string[]> {
    return setTabTitlesViaPython(titles)
  }

  async paneGeometry(): Promise<Map<string, PaneGeometry> | null> {
    const raw = await osascriptRetrying(GEOMETRY_SCRIPT, [], 3, this.run)
    return raw === 'NOT_RUNNING' ? null : parseGeometryOutput(raw)
  }
}
