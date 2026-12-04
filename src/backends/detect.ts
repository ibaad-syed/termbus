import { TermbusError } from '../core/errors.js'
import type { Backend } from '../core/types.js'
import { serviceSocketPath } from '../service/protocol.js'
import { AppleScriptBackend, osaTimeoutMs, selfSessionIdFromEnv } from './applescript.js'
import { reachedOverSsh, ServiceBackend } from './service.js'
import { selfPaneIdFromEnv, WindowsHostBackend } from './winhost.js'

export function detectBackend(env: Record<string, string | undefined> = process.env): Backend {
  // Controlling iTerm2 does not require running inside it: launchd services,
  // agent sandboxes (which strip env vars), and other terminals all work via
  // AppleScript. On macOS, always use it; a missing/blocked iTerm2 surfaces
  // as a clear osascript error. selfSessionId is only for self-pane safety.
  if (process.platform === 'darwin') {
    const self = selfSessionIdFromEnv(env)
    if (reachedOverSsh(env)) {
      // macOS lets this Mac's termbus service drive iTerm2, not sshd: hand the calls to it
      const timeoutMs = osaTimeoutMs(env) ?? 20_000
      return new ServiceBackend(serviceSocketPath(env), new AppleScriptBackend(self, undefined, { timeoutMs }), self, timeoutMs)
    }
    return new AppleScriptBackend(self)
  }
  if (process.platform === 'win32') {
    // the termbus host owns the panes (src/host); every call, local or over SSH, goes to its pipe
    return new WindowsHostBackend(serviceSocketPath(env), selfPaneIdFromEnv(env), osaTimeoutMs(env) ?? 20_000)
  }
  throw new TermbusError(
    'unsupported platform — termbus supports iTerm2 on macOS and its own host on Windows. (tmux/kitty/wezterm backends are on the roadmap; PRs welcome.)',
  )
}
