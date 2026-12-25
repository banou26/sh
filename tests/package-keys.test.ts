import { describe, expect, it } from 'vitest'

import type { PressedKey } from '../src/package/agreement.ts'
import { hasShellPrompt, isMacPlatform, shouldForwardKey, stripAnsi } from '../src/package/keys.ts'

const key = (overrides: Partial<PressedKey>): PressedKey => ({
  key: '',
  code: '',
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...overrides,
})

describe('package key forwarding', () => {
  it('detects mac platforms', () => {
    expect(isMacPlatform({ userAgentData: { platform: 'macOS' } })).toBe(true)
    expect(isMacPlatform({ platform: 'MacIntel' })).toBe(true)
    expect(isMacPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' })).toBe(true)
    expect(isMacPlatform({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false)
    expect(isMacPlatform({ userAgentData: { platform: 'Windows' } })).toBe(false)
  })

  it('forwards Ctrl+Backquote everywhere', () => {
    expect(shouldForwardKey(key({ ctrlKey: true, key: '`', code: 'Backquote' }), false)).toBe(true)
    expect(shouldForwardKey(key({ ctrlKey: true, key: '~', code: 'Backquote', shiftKey: true }), true)).toBe(true)
    expect(shouldForwardKey(key({ ctrlKey: true, key: '`', code: 'IntlBackslash' }), false)).toBe(true)
    expect(shouldForwardKey(key({ ctrlKey: true, altKey: true, key: '`', code: 'Backquote' }), false)).toBe(false)
    expect(shouldForwardKey(key({ ctrlKey: true, metaKey: true, key: '`', code: 'Backquote' }), true)).toBe(false)
  })

  it('forwards Mac Cmd shortcuts except C, V, A, and bare Meta', () => {
    expect(shouldForwardKey(key({ metaKey: true, key: 'k', code: 'KeyK' }), true)).toBe(true)
    expect(shouldForwardKey(key({ metaKey: true, key: 'p', code: 'KeyP', shiftKey: true }), true)).toBe(true)
    expect(shouldForwardKey(key({ metaKey: true, key: '1', code: 'Digit1' }), true)).toBe(true)
    expect(shouldForwardKey(key({ metaKey: true, key: 'c', code: 'KeyC' }), true)).toBe(false)
    expect(shouldForwardKey(key({ metaKey: true, key: 'C', code: 'KeyC', shiftKey: true }), true)).toBe(false)
    expect(shouldForwardKey(key({ metaKey: true, key: 'v', code: 'KeyV' }), true)).toBe(false)
    expect(shouldForwardKey(key({ metaKey: true, key: 'a', code: 'KeyA' }), true)).toBe(false)
    expect(shouldForwardKey(key({ metaKey: true, key: 'Meta', code: 'MetaLeft' }), true)).toBe(false)
    expect(shouldForwardKey(key({ metaKey: true, key: 'k', code: 'KeyK' }), false)).toBe(false)
  })

  it('keeps shell keys in the terminal', () => {
    expect(shouldForwardKey(key({ key: 'Escape', code: 'Escape' }), true)).toBe(false)
    expect(shouldForwardKey(key({ ctrlKey: true, key: 'k', code: 'KeyK' }), true)).toBe(false)
    expect(shouldForwardKey(key({ ctrlKey: true, key: 'k', code: 'KeyK' }), false)).toBe(false)
    expect(shouldForwardKey(key({ ctrlKey: true, key: 'c', code: 'KeyC' }), false)).toBe(false)
    expect(shouldForwardKey(key({ ctrlKey: true, key: 'd', code: 'KeyD' }), false)).toBe(false)
    expect(shouldForwardKey(key({ key: 'Tab', code: 'Tab' }), true)).toBe(false)
  })
})

describe('shell prompt detection', () => {
  it('detects Alpine and POSIX prompts after stripping ANSI codes', () => {
    expect(stripAnsi('\x1b[32m~/pages\x1b[0m ⇒ ')).toBe('~/pages ⇒ ')
    expect(hasShellPrompt('\x1b[?2004h\x1b[32m~/pages\x1b[0m ⇒ ')).toBe(true)
    expect(hasShellPrompt('user@linux:~$ ')).toBe(true)
    expect(hasShellPrompt('root@linux:/# ')).toBe(true)
    expect(hasShellPrompt('booting kernel...')).toBe(false)
    expect(hasShellPrompt('   \n  ')).toBe(false)
  })
})
