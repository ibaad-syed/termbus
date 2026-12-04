export interface Pane {
  id: string          // terminal-native session UUID
  label: string       // stable auto-label, e.g. "w1.t2.p1"
  title: string       // session name/title as shown by the terminal
  tty: string         // e.g. "/dev/ttys009"
  isSelf: boolean
  windowIndex: number
  tabIndex: number
  paneIndex: number
}

export interface Backend {
  readonly name: string
  listPanes(): Promise<Pane[]>
  readScreen(paneId: string): Promise<string>
  sendText(paneId: string, text: string, submit: boolean): Promise<void>
  /** Optional: set the terminal's own name/title for a pane. */
  setPaneName?(paneId: string, name: string): Promise<void>
  /** Like listPanes, but null instead of launching a terminal that is not running. */
  listPanesIfRunning?(): Promise<Pane[] | null>
  /** Optional layout creation (used by restore). Each returns the new pane's id. */
  createWindow?(opts?: CreatePaneOptions): Promise<string>
  createTab?(nearPaneId: string, opts?: CreatePaneOptions): Promise<string>
  /** stacked: new pane below (iTerm "split horizontally"); default: beside it */
  splitPane?(paneId: string, opts?: CreatePaneOptions & { stacked?: boolean }): Promise<string>
  /** Optional: per-pane size/profile and window shape, for layout capture. */
  paneGeometry?(): Promise<Map<string, { cols: number; rows: number; windowPx: { w: number; h: number }; profile: string }> | null>
  /** Optional: tabs the user named, by position; null when the terminal is not running. */
  tabTitles?(): Promise<Array<{ windowIndex: number; tabIndex: number; title: string }> | null>
  /** Optional: name the tabs holding these panes (restore). Returns the panes it could not name. */
  setTabTitles?(titles: Array<{ paneId: string; title: string }>): Promise<string[]>
  /** Optional (hosts that own their panes, e.g. Windows): the pane's processes as `ps -o pid=,ppid=,stat=,command=` rows. */
  paneProcesses?(tty: string): Promise<string | null>
  /** Optional: close a pane (its process is ended). */
  closePane?(paneId: string): Promise<void>
}

/** Agent kinds are registry ids (src/core/agents.ts): the built-ins below,
 *  plus any declared in ~/.termbus/agents.json. Check with isAgentKind(). */
export type BuiltinAgentKind = 'claude' | 'codex' | 'devin'
export type AgentKind = BuiltinAgentKind | (string & {})
export type OccupantKind = AgentKind | 'shell' | 'command' | 'unknown'

export interface Occupant {
  kind: OccupantKind
  command: string | null // full foreground command line, null for shell/unknown
}

export interface AskResult {
  kind: 'shell' | 'agent'
  response: string
  exitCode?: number // shell asks only
  screen: string    // final screen capture
  /** set when the ask stopped early because the agent hit a modal prompt */
  status?: 'awaiting-input'
}

export interface CreatePaneOptions {
  /** run this instead of the profile's default shell/command */
  command?: string
  /** profile name; unknown names fall back to the default profile */
  profile?: string
  /** Windows host only: run this program directly (no shell line), in cwd, with these extra variables */
  argv?: string[]
  cwd?: string
  env?: Record<string, string>
  /** Windows host only: when the program ends, keep the pane with a shell in it (as a launch script's `exec $SHELL`) */
  thenShell?: boolean
  /** Windows host only: type this into the agent's composer once it is ready (the spawn task) */
  firstMessage?: { kind: string; text: string }
}
