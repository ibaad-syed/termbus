import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/**
 * One long-lived `osascript` that runs every AppleScript of this process.
 *
 * Why: each `osascript` process opens a new connection to macOS's
 * WindowServer. A bridge or snapshot loop that spawned one per screen read
 * (~100 a minute) pushed WindowServer's connection ids up until it crashed,
 * after ~1.5 days, logging the user out (Dec 2026). One helper per termbus
 * process keeps one connection for its whole life.
 *
 * The helper is JXA: it reads one JSON request per line on stdin
 * ({id, script, args}), compiles each distinct AppleScript once
 * (NSAppleScript) and runs its `on run argv` handler with the args the way
 * `osascript -e script args…` does (an 'aevt'/'oapp' event with the list as
 * its direct parameter), and writes one JSON line back. Requests go one at a
 * time. Same binary, same parent, so macOS's Automation permission is the
 * one the per-call osascript had.
 *
 * Failure policy: when the helper cannot start, the caller falls back to a
 * per-call osascript (`HelperUnavailableError`). When it dies or misses a
 * deadline in the middle of a request, that request fails (a write may or may
 * not have happened, so it is never replayed) and the next one starts a new
 * helper. After 3 failed starts in a row the helper is off for the process.
 * `TERMBUS_OSA_HELPER=0` turns it off.
 */

const HELPER_JS = String.raw`
ObjC.import('Foundation')
function run() {
  var stdin = $.NSFileHandle.fileHandleWithStandardInput
  var stdout = $.NSFileHandle.fileHandleWithStandardOutput
  var cache = {}
  function reply(o) {
    // ASCII only on the wire, so a chunk boundary can never split a character
    var s = JSON.stringify(o).replace(/[\u007f-\uffff]/g, function (c) { return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4) }) + '\n'
    stdout.writeData($(s).dataUsingEncoding($.NSUTF8StringEncoding))
  }
  function errOf(d) {
    var msg = 'unknown error', num = null
    try {
      var m = d.objectForKey('NSAppleScriptErrorMessage')
      if (m && !m.isNil()) msg = m.js
      var n = d.objectForKey('NSAppleScriptErrorNumber')
      if (n && !n.isNil()) num = n.intValue
    } catch (e) {}
    return { msg: msg, num: num }
  }
  function handle(req) {
    var s = cache[req.script]
    if (!s) {
      s = $.NSAppleScript.alloc.initWithSource(req.script)
      var ce = $()
      if (!s.compileAndReturnError(ce)) { var c = errOf(ce); return { id: req.id, ok: false, phase: 'compile', msg: c.msg, num: c.num } }
      cache[req.script] = s
    }
    var list = $.NSAppleEventDescriptor.listDescriptor
    var args = req.args || []
    for (var i = 0; i < args.length; i++) list.insertDescriptorAtIndex($.NSAppleEventDescriptor.descriptorWithString(String(args[i])), i + 1)
    var ev = $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x6f617070, $.NSAppleEventDescriptor.currentProcessDescriptor, -1, 0)
    ev.setParamDescriptorForKeyword(list, 0x2d2d2d2d)
    var ee = $()
    var r = s.executeAppleEventError(ev, ee)
    if (r.isNil()) { var x = errOf(ee); return { id: req.id, ok: false, phase: 'run', msg: x.msg, num: x.num } }
    var sv = r.stringValue
    return { id: req.id, ok: true, out: sv.isNil() ? '' : sv.js }
  }
  reply({ ready: true })
  var buf = ''
  for (;;) {
    var data = stdin.availableData
    // JXA gives NSData's length as a string ("0"): compare as a number, or EOF spins forever
    if (Number(data.length) === 0) return ''
    buf += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js
    var nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      var line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      var req = null
      try { req = JSON.parse(line) } catch (e) { reply({ id: null, ok: false, phase: 'protocol', msg: 'bad request', num: null }); continue }
      var res
      try { res = handle(req) } catch (e) { res = { id: req.id, ok: false, phase: 'run', msg: String(e), num: null } }
      reply(res)
    }
  }
}
`

/** The helper could not be started: run this call the old way. */
export class HelperUnavailableError extends Error {}

/** The script failed: `stderr` is what `osascript -e` would have printed for it. */
export class HelperScriptError extends Error {
  constructor(readonly stderr: string) {
    super(stderr)
  }
}

/** The helper died, or was killed at a deadline, while running this call. */
export class HelperLostError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
  ) {
    super(message)
  }
}

interface Reply {
  id?: number | null
  ready?: boolean
  ok?: boolean
  out?: string
  msg?: string
  num?: number | null
  phase?: string
}

interface Job {
  script: string
  args: string[]
  timeoutMs?: number
  resolve: (out: string) => void
  reject: (err: Error) => void
}

export type SpawnHelper = () => ChildProcessWithoutNullStreams

export const defaultSpawn: SpawnHelper = () => spawn('osascript', ['-l', 'JavaScript', '-e', HELPER_JS], { stdio: ['pipe', 'pipe', 'pipe'] })

/** JSON with every non-ASCII character escaped: the helper decodes chunks as they arrive, and a chunk may end mid-character. */
export function asciiJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** How `osascript -e` reports a failed script on stderr (what the error classifier reads). */
export function stderrFor(r: Reply): string {
  const kind = r.phase === 'compile' ? 'syntax error' : 'execution error'
  return `${kind}: ${r.msg ?? 'unknown error'}${r.num === null || r.num === undefined ? '' : ` (${r.num})`}`
}

const START_TIMEOUT_MS = 15_000
/**
 * JXA never drains its autorelease pool inside a loop (NSAutoreleasePool
 * cannot be made from JXA), so the helper grows ~0.5 KB a call (measured:
 * 44.2 MB → 52.2 MB over 8,000 calls). A fresh helper every 1,000 calls keeps
 * it near 45 MB, and costs one new process (one WindowServer connection) per
 * ~8 minutes of a busy bridge instead of ~100 a minute.
 */
export const CALLS_PER_HELPER = 1000
const MAX_FAILED_STARTS = 3

export class OsaHelper {
  private child: ChildProcessWithoutNullStreams | null = null
  private ready: Promise<void> | null = null
  private buf = ''
  private nextId = 1
  private queue: Job[] = []
  private current: { id: number; job: Job; timer: NodeJS.Timeout | null; child: ChildProcessWithoutNullStreams | null } | null = null
  private failedStarts = 0
  private callsOnChild = 0
  /** processes started, for tests and diagnostics */
  starts = 0

  constructor(
    private readonly spawnHelper: SpawnHelper = defaultSpawn,
    private readonly callsPerHelper: number = CALLS_PER_HELPER,
  ) {}

  get disabled(): boolean {
    return this.failedStarts >= MAX_FAILED_STARTS
  }

  run(script: string, args: string[], timeoutMs?: number): Promise<string> {
    if (this.disabled) return Promise.reject(new HelperUnavailableError('osascript helper is off'))
    return new Promise<string>((resolve, reject) => {
      this.queue.push({ script, args, timeoutMs, resolve, reject })
      this.refreshRef()
      void this.pump()
    })
  }

  /** Stop the helper (tests; a process that is about to exit need not call it). */
  close(): void {
    const c = this.child
    this.child = null
    this.ready = null
    if (c) {
      c.stdin.end()
      c.kill('SIGKILL')
    }
  }

  private async pump(): Promise<void> {
    if (this.current || this.queue.length === 0) return
    const job = this.queue.shift()!
    const id = this.nextId++
    this.current = { id, job, timer: null, child: null }
    try {
      await this.ensureStarted()
    } catch (e) {
      this.current = null
      job.reject(e instanceof Error ? e : new HelperUnavailableError(String(e)))
      this.refreshRef()
      void this.pump()
      return
    }
    const child = this.child!
    this.current.child = child
    if (job.timeoutMs) {
      this.current.timer = setTimeout(() => this.lose(child, `timed out after ${job.timeoutMs} ms`, true), job.timeoutMs)
    }
    child.stdin.write(asciiJson({ id, script: job.script, args: job.args }) + '\n')
  }

  private ensureStarted(): Promise<void> {
    if (this.child && this.ready) return this.ready
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.spawnHelper()
    } catch (e) {
      this.failedStarts++
      return Promise.reject(new HelperUnavailableError(String(e)))
    }
    this.starts++
    this.child = child
    this.callsOnChild = 0
    this.buf = ''
    child.stdout.setEncoding('utf8')
    child.stdin.on('error', () => {}) // a dead helper is handled by 'exit'
    child.stderr.resume() // drain; JXA's own warnings are not ours to show
    this.ready = new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (why: string) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        this.failedStarts++
        if (this.child === child) {
          this.child = null
          this.ready = null
        }
        child.kill('SIGKILL')
        reject(new HelperUnavailableError(why))
      }
      const t = setTimeout(() => fail('osascript helper did not start'), START_TIMEOUT_MS)
      child.once('error', (e) => {
        fail(`osascript helper: ${e.message}`)
        this.lose(child, `osascript helper: ${e.message}`, false)
      })
      child.once('exit', (code, sig) => {
        fail(`osascript helper exited before it started (${sig ?? code})`)
        this.lose(child, `osascript helper exited (${sig ?? code})`, false)
      })
      child.stdout.on('data', (chunk: string) => {
        this.buf += chunk
        let nl: number
        while ((nl = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, nl)
          this.buf = this.buf.slice(nl + 1)
          let msg: Reply
          try {
            msg = JSON.parse(line) as Reply
          } catch {
            continue
          }
          if (msg.ready) {
            if (!settled) {
              settled = true
              clearTimeout(t)
              this.failedStarts = 0
              resolve()
            }
            continue
          }
          this.onReply(child, msg)
        }
      })
    })
    this.refreshRef()
    return this.ready
  }

  private onReply(child: ChildProcessWithoutNullStreams, r: Reply): void {
    const cur = this.current
    if (!cur || cur.child !== child || r.id !== cur.id) return
    if (cur.timer) clearTimeout(cur.timer)
    this.current = null
    if (r.ok) cur.job.resolve(r.out ?? '')
    else cur.job.reject(new HelperScriptError(stderrFor(r)))
    if (++this.callsOnChild >= this.callsPerHelper) {
      // retire it between calls: stdin closed = it exits; the next call starts a new one
      this.child = null
      this.ready = null
      child.stdin.end()
      for (const h of [child, child.stdout, child.stderr] as Array<{ unref?: () => void }>) h.unref?.()
    }
    this.refreshRef()
    void this.pump()
  }

  /** The helper is gone (or must go): fail the call it was running, start fresh for the next. */
  private lose(child: ChildProcessWithoutNullStreams, why: string, timedOut: boolean): void {
    if (this.child === child) {
      this.child = null
      this.ready = null
      child.kill('SIGKILL')
    }
    const cur = this.current
    if (cur && cur.child === child) {
      if (cur.timer) clearTimeout(cur.timer)
      this.current = null
      cur.job.reject(new HelperLostError(why, timedOut))
    }
    this.refreshRef()
    void this.pump()
  }

  /** Keep the process alive only while a call is waiting: an idle helper never holds a CLI open. */
  private refreshRef(): void {
    const c = this.child
    if (!c) return
    const busy = this.current !== null || this.queue.length > 0
    for (const h of [c, c.stdin, c.stdout, c.stderr] as Array<{ ref?: () => void; unref?: () => void }>) {
      if (busy) h.ref?.()
      else h.unref?.()
    }
  }
}

let shared: OsaHelper | null = null

/** The process's helper, or null when it is turned off. */
export function sharedOsaHelper(env: Record<string, string | undefined> = process.env): OsaHelper | null {
  if (env.TERMBUS_OSA_HELPER === '0') return null
  if (process.platform !== 'darwin' && !env.TERMBUS_OSA_HELPER_FORCE) return null
  shared ??= new OsaHelper()
  return shared.disabled ? null : shared
}
