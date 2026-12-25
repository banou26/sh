import type { PressedKey } from './agreement.ts'

interface PlatformNavigatorLike {
  userAgentData?: { platform?: string }
  platform?: string
  userAgent?: string
}

/** Detect macOS/iPadOS/iOS desktop-style Cmd modifier platforms. */
export function isMacPlatform(nav?: PlatformNavigatorLike): boolean {
  const n = nav ?? (typeof navigator !== 'undefined' ? (navigator as PlatformNavigatorLike) : undefined)
  if (!n) return false
  const hint = n.userAgentData?.platform || n.platform || n.userAgent || ''
  return /mac/i.test(hint)
}

/**
 * Decide whether a keydown should be forwarded to `host.key` instead of staying in the terminal.
 * - Everywhere: `Ctrl+\`` (by `key` or `code: 'Backquote'`) leaves the terminal.
 * - On macOS: `Cmd` combinations except `Cmd+C`, `Cmd+V`, `Cmd+A`, and bare `Meta`.
 * - Everything else (`Escape`, `Ctrl+K`, `Ctrl+C`, `Ctrl+D`, etc.) stays inside the terminal.
 */
export function shouldForwardKey(ev: PressedKey, isMac: boolean): boolean {
  if (
    ev.ctrlKey &&
    !ev.altKey &&
    !ev.metaKey &&
    (ev.key === '`' || ev.code === 'Backquote')
  ) {
    return true
  }
  if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    const keyLower = ev.key.toLowerCase()
    if (keyLower === 'meta') return false
    if (
      keyLower === 'c' ||
      keyLower === 'v' ||
      keyLower === 'a' ||
      ev.code === 'KeyC' ||
      ev.code === 'KeyV' ||
      ev.code === 'KeyA'
    ) {
      return false
    }
    return true
  }
  return false
}

export function extractPressedKey(ev: KeyboardEvent): PressedKey {
  return {
    key: ev.key,
    code: ev.code,
    altKey: ev.altKey,
    ctrlKey: ev.ctrlKey,
    metaKey: ev.metaKey,
    shiftKey: ev.shiftKey,
  }
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const SHELL_PROMPT_RE = /[⇒$#]\s*$/

/** Strip common ANSI CSI/OSC escape sequences so prompt detection matches visible text. */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '').replace(/\r/g, '')
}

/** Return true once the visible terminal transcript ends on an interactive shell prompt. */
export function hasShellPrompt(transcript: string): boolean {
  const clean = stripAnsi(transcript)
  const lines = clean.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.trim().length === 0) continue
    return SHELL_PROMPT_RE.test(line)
  }
  return false
}
