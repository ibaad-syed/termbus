/**
 * Windows has no `ps -t <tty>` and no foreground process group, so the host
 * turns its process table into the rows `ps -o pid=,ppid=,stat=,command=`
 * prints on macOS, and the rest of termbus (occupant.ts) reads them as is.
 *
 * - command: the program's base name without `.exe`, lower case, then its
 *   arguments (`C:\Users\me\.local\bin\claude.exe --x` → `claude --x`), so the
 *   agent registry's names (`claude`, `codex`) match.
 * - stat `S+` (foreground) marks the pane's own process and everything a
 *   shell in it started; what runs below a program (Claude's tool calls, MCP
 *   servers) gets `S`, so a `git` that Claude runs never reads as the pane's
 *   program.
 * - console hosts (conhost/OpenConsole) are left out.
 */

export interface WinProcess {
  pid: number
  ppid: number
  name: string
  commandLine: string | null
}

export const WINDOWS_SHELLS = new Set(['powershell', 'pwsh', 'cmd'])
const CONSOLE_HOSTS = new Set(['conhost', 'openconsole'])

/** First token of a Windows command line (quoted or not) and the rest. */
export function splitCommandLine(line: string): { program: string; rest: string } {
  const s = line.trimStart()
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1)
    if (end > 0) return { program: s.slice(1, end), rest: s.slice(end + 1).trim() }
  }
  const sp = s.search(/\s/)
  return sp < 0 ? { program: s, rest: '' } : { program: s.slice(0, sp), rest: s.slice(sp + 1).trim() }
}

export function programBase(program: string): string {
  const base = program.split(/[\\/]/).pop() ?? program
  return base.replace(/\.(exe|com)$/i, '').toLowerCase()
}

/** `claude --x` from a process (its command line, or its image name when Windows hides the line). */
export function psCommand(p: WinProcess): string {
  if (!p.commandLine) return programBase(p.name)
  const { program, rest } = splitCommandLine(p.commandLine)
  const base = programBase(program || p.name)
  return rest ? `${base} ${rest}` : base
}

/** The pane's process tree (root = the process the pane started) as ps rows; null when the root is gone. */
export function psRowsForPane(table: WinProcess[], rootPid: number): string | null {
  const byParent = new Map<number, WinProcess[]>()
  for (const p of table) {
    if (p.pid === p.ppid) continue
    byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p])
  }
  const root = table.find((p) => p.pid === rootPid)
  if (!root) return null
  const rows: string[] = []
  const walk = (p: WinProcess, foreground: boolean, depth: number) => {
    if (depth > 64) return
    const base = programBase(p.commandLine ? splitCommandLine(p.commandLine).program || p.name : p.name)
    if (CONSOLE_HOSTS.has(base)) return
    rows.push(`${p.pid} ${p.ppid} ${foreground ? 'S+' : 'S'} ${psCommand(p)}`)
    // a shell's children are in front; a program's children are its own business
    const childrenInFront = foreground && WINDOWS_SHELLS.has(base)
    for (const c of byParent.get(p.pid) ?? []) walk(c, childrenInFront, depth + 1)
  }
  walk(root, true, 0)
  return rows.join('\n')
}

/** The PowerShell that prints the process table as JSON (pid, ppid, name, command line). */
export const PROCESS_TABLE_PS =
  "$ProgressPreference='SilentlyContinue'; " +
  'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; c = $_.CommandLine } } | ConvertTo-Json -Compress'

export function parseProcessTable(json: string): WinProcess[] {
  const raw = JSON.parse(json) as unknown
  const list = Array.isArray(raw) ? raw : [raw]
  return list
    .filter((x): x is { p: number; q: number; n: string; c: string | null } => !!x && typeof (x as { p?: unknown }).p === 'number')
    .map((x) => ({ pid: x.p, ppid: x.q, name: String(x.n ?? ''), commandLine: typeof x.c === 'string' ? x.c : null }))
}
