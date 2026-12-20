import { describe, expect, it } from 'vitest'
import { defaultSpawn, OsaHelper } from '../src/backends/osa-helper.js'

const live = process.env.TERMBUS_E2E === '1' && process.platform === 'darwin' ? describe : describe.skip

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

live('osascript helper (real osascript)', () => {
  it('runs run handlers with argv as osascript does, and reports errors as osascript prints them', async () => {
    const h = new OsaHelper()
    try {
      expect(await h.run('on run argv\nreturn (item 1 of argv) & "|" & (count of argv)\nend run', ['héllo ✓ 😀\u001f', 'x'])).toBe('héllo ✓ 😀\u001f|2')
      const err = await h.run('on run argv\nerror "session not found: " & (item 1 of argv) number -1719\nend run', ['S']).catch((e) => e)
      expect(err.stderr).toBe('execution error: session not found: S (-1719)')
    } finally {
      h.close()
    }
  }, 30_000)

  it('exits when its stdin closes (a retired helper, or a parent that died, leaves no process behind)', async () => {
    const pids: number[] = []
    const h = new OsaHelper(() => {
      const c = defaultSpawn()
      pids.push(c.pid!)
      return c
    }, 1)
    expect(await h.run('on run argv\nreturn "a"\nend run', [])).toBe('a')
    expect(await h.run('on run argv\nreturn "b"\nend run', [])).toBe('b')
    h.close()
    expect(pids).toHaveLength(2)
    await new Promise((r) => setTimeout(r, 1500))
    expect(pids.filter(alive)).toEqual([])
  }, 30_000)
})
