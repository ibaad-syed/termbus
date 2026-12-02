import { describe, expect, it } from 'vitest'
import { AUTOMATION_WAIT_MESSAGE, osaTimeoutMs } from '../src/backends/applescript.js'
import type { RunOptions, Runner } from '../src/core/remote.js'
import { remoteOsaBudgetMs } from '../src/core/remote.js'
import { automationCheck, classifyRemoteFailure } from '../src/machine/automation.js'

const PS_ITERM = '  501 Mon Dec  1 09:00:00 2026     /Applications/iTerm.app/Contents/MacOS/iTerm2\n'

function runner(o: { ps?: string; console?: string; osa: { code?: number; stderr?: string; timedOut?: boolean } }): { run: Runner; osaOpts: RunOptions[] } {
  const osaOpts: RunOptions[] = []
  const run: Runner = async (file, _args, opts) => {
    if (file === 'ps') return { code: 0, stdout: o.ps ?? PS_ITERM, stderr: '' }
    if (file === 'stat') return { code: 0, stdout: `${o.console ?? 'aaron'}\n`, stderr: '' }
    if (file === 'osascript') {
      osaOpts.push(opts ?? {})
      return { code: o.osa.code ?? 0, stdout: '', stderr: o.osa.stderr ?? '', timedOut: o.osa.timedOut }
    }
    return { code: 1, stdout: '', stderr: '' }
  }
  return { run, osaOpts }
}

describe('automationCheck', () => {
  it('ok / waiting (with its own wait) / denied (-1743)', async () => {
    expect((await automationCheck(runner({ osa: {} }).run, 1000)).status).toBe('ok')
    const w = runner({ osa: { code: 124, timedOut: true } })
    expect((await automationCheck(w.run, 90_000)).status).toBe('waiting')
    expect(w.osaOpts[0].timeoutMs).toBe(90_000)
    expect((await automationCheck(runner({ osa: { code: 1, stderr: 'execution error: Not authorized to send Apple events to iTerm2. (-1743)' } }).run, 1000)).status).toBe('denied')
  })
  it('never launches iTerm2, and knows when no one is logged in', async () => {
    const closed = runner({ ps: '', osa: {} })
    expect((await automationCheck(closed.run, 1000)).status).toBe('not-running')
    expect(closed.osaOpts).toHaveLength(0)
    expect((await automationCheck(runner({ console: 'root', osa: {} }).run, 1000)).status).toBe('no-console')
  })
})

describe('osascript deadline over SSH', () => {
  it('only when another seat set it; local runs are unchanged', () => {
    expect(osaTimeoutMs({})).toBeUndefined()
    expect(osaTimeoutMs({ TERMBUS_OSA_TIMEOUT_MS: '' })).toBeUndefined()
    expect(osaTimeoutMs({ TERMBUS_OSA_TIMEOUT_MS: '8000' })).toBe(8000)
  })
  it('ends inside the caller’s own deadline', () => {
    expect(remoteOsaBudgetMs(12_000)).toBe(8000)
    expect(remoteOsaBudgetMs(3000)).toBe(2000)
    expect(remoteOsaBudgetMs(330_000)).toBe(20_000)
  })
  it('the timeout message is what list classifies as "needs permission"', () => {
    expect(classifyRemoteFailure(`termbus: ${AUTOMATION_WAIT_MESSAGE(8000)}`)).toBe('waiting')
    expect(classifyRemoteFailure('termbus: osascript failed: something else')).toBeNull()
  })
})
