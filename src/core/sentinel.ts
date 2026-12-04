const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Both markers are emitted by printf with a leading \n, so each lands at
 * column 0 on its own screen line regardless of how the echoed command
 * wrapped. Output is everything between them — the echo is never consulted.
 */
export function wrapShellCommand(cmd: string, nonce: string, platform: string = process.platform): string {
  if (platform === 'win32') return wrapPowerShellCommand(cmd, nonce)
  return `printf '\\n__termbus_${nonce}_begin__\\n'; ${cmd}; printf '\\n__termbus_${nonce}_%s__\\n' $?`
}

/**
 * The same markers from PowerShell (the Windows host's panes): `n is its
 * newline, and the exit code is 0 on success, else the native program's
 * code (or 1 for a failed cmdlet). LASTEXITCODE is reset first so an earlier
 * program's code never leaks in.
 */
export function wrapPowerShellCommand(cmd: string, nonce: string): string {
  return (
    `Write-Host "\`n__termbus_${nonce}_begin__"; $global:LASTEXITCODE = 0; ${cmd}; $__tb = $?; ` +
    `Write-Host ("\`n__termbus_${nonce}_" + $(if ($__tb) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) + "__")`
  )
}

export function extractShellOutput(
  screen: string,
  nonce: string,
): { output: string; exitCode: number } | null {
  const lines = screen.split('\n')
  const esc = escapeRegExp(nonce)
  const endRe = new RegExp(`^__termbus_${esc}_(\\d+)__$`)
  const beginLine = `__termbus_${nonce}_begin__`

  let endIdx = -1
  let exitCode = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(endRe)
    if (m) {
      endIdx = i
      exitCode = Number(m[1])
      break
    }
  }
  if (endIdx === -1) return null

  let beginIdx = -1
  for (let i = endIdx - 1; i >= 0; i--) {
    if (lines[i].trim() === beginLine) {
      beginIdx = i
      break
    }
  }
  // beginIdx === -1: begin marker scrolled off the visible screen (long
  // output) — return what's visible from the top.
  const output = lines.slice(beginIdx + 1, endIdx).join('\n').trimEnd()
  return { output, exitCode }
}
