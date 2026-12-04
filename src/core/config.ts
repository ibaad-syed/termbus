import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** ~/.termbus/config.json — the bridge's relay settings and this Mac's local consents. */
export interface BridgeConfig {
  relay?: string
  secret?: string
  /** this Mac's local consent to run commands the user approves in HQ (also gates remote marks) */
  allowExec?: boolean
  /** this Mac's local consent for HQ's "Full auto" commands (implies allowExec) */
  allowAutoExec?: boolean
  /** where `move` / `restore` open sessions when no --window/--tab/--split is given */
  openIn?: 'tab' | 'window'
  /** folders outside home that `spawn --cwd` may use (e.g. a data drive on Windows) */
  spawnRoots?: string[]
  /** the command that starts each agent kind (default: its name on PATH), e.g. a wrapper script on Windows */
  agentCommands?: Partial<Record<'claude' | 'codex', string>>
  /** the CLAUDE_CONFIG_DIR the agents run with, when not the default (trust and the skill go there) */
  claudeConfigDir?: string
}

export function configFile(env: Record<string, string | undefined> = process.env): string {
  return env.TERMBUS_CONFIG_FILE ?? join(homedir(), '.termbus', 'config.json')
}

export function readConfig(path = configFile()): BridgeConfig {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as BridgeConfig
  } catch {
    return {}
  }
}
