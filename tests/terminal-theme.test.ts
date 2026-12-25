import type { GhosttyCell, Terminal } from 'ghostty-web'
import { describe, expect, it, vi } from 'vitest'

import {
  buildThemeRemapTable,
  createLiveThemeController,
  DARK_THEME,
  LIGHT_THEME,
  parseHexRgb,
  resolveTerminalTheme,
  THEME_COLOR_SLOTS,
} from '../src/terminal-theme.ts'

function makeCell(fg: string, bg: string): GhosttyCell {
  const [fg_r, fg_g, fg_b] = parseHexRgb(fg)
  const [bg_r, bg_g, bg_b] = parseHexRgb(bg)
  return {
    codepoint: 65,
    fg_r,
    fg_g,
    fg_b,
    bg_r,
    bg_g,
    bg_b,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  } as GhosttyCell
}

describe('terminal theme', () => {
  it('uses 18 unique non-#000000 colors in both dark and light palettes', () => {
    for (const theme of [DARK_THEME, LIGHT_THEME]) {
      const seen = new Set<string>()
      for (const slot of THEME_COLOR_SLOTS) {
        const hex = theme[slot].toLowerCase()
        expect(hex).not.toBe('#000000')
        expect(seen.has(hex)).toBe(false)
        seen.add(hex)
      }
      expect(seen.size).toBe(18)
    }
  })

  it('applies valid accent colors to cursor and rejects invalid ones', () => {
    expect(resolveTerminalTheme('light', '#0969da').cursor).toBe('#0969da')
    expect(resolveTerminalTheme('dark', 'oklch(0.6 0.2 250)').cursor).toBe('oklch(0.6 0.2 250)')
    expect(resolveTerminalTheme('dark', '').cursor).toBe(DARK_THEME.cursor)
  })

  it('remaps active and scrollback cells on live switch while preserving transparent bg and truecolor', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const lineCells = () => [
        makeCell(DARK_THEME.foreground, '#000000'),
        makeCell(DARK_THEME.red, DARK_THEME.black),
        makeCell('#0c2238', '#112233'),
      ]
      const scrollCells = () => [makeCell(DARK_THEME.blue, '#000000')]

      const renderer = {
        setTheme: vi.fn(),
        clear: vi.fn(),
        render: vi.fn(),
      }
      const wasmTerm = {
        getLine: () => lineCells(),
        getScrollbackLine: () => scrollCells(),
      }
      const fakeTerm = {
        renderer,
        wasmTerm,
        viewportY: 3,
        getScrollbackLength: () => 1,
        getScrollbackLine: () => scrollCells(),
      } as unknown as Pick<Terminal, 'renderer' | 'wasmTerm' | 'viewportY' | 'getScrollbackLength' | 'getScrollbackLine'>

      const ctrl = createLiveThemeController(fakeTerm, 'dark')

      // Initial mode has no remap table.
      expect(buildThemeRemapTable('dark', 'dark')).toBeNull()
      expect(wasmTerm.getLine()[0]!.fg_r).toBe(parseHexRgb(DARK_THEME.foreground)[0])

      // Switch to light.
      ctrl.apply('light', '#0969da')
      expect(ctrl.getMode()).toBe('light')
      expect(renderer.setTheme).toHaveBeenLastCalledWith(resolveTerminalTheme('light', '#0969da'))
      expect(renderer.clear).toHaveBeenCalledTimes(1)
      expect(renderer.render).toHaveBeenLastCalledWith(wasmTerm, true, 3, fakeTerm)

      const lightLine = wasmTerm.getLine()
      expect([lightLine[0]!.fg_r, lightLine[0]!.fg_g, lightLine[0]!.fg_b]).toEqual(
        parseHexRgb(LIGHT_THEME.foreground),
      )
      expect([lightLine[0]!.bg_r, lightLine[0]!.bg_g, lightLine[0]!.bg_b]).toEqual([0, 0, 0])
      expect([lightLine[1]!.fg_r, lightLine[1]!.fg_g, lightLine[1]!.fg_b]).toEqual(parseHexRgb(LIGHT_THEME.red))
      expect([lightLine[1]!.bg_r, lightLine[1]!.bg_g, lightLine[1]!.bg_b]).toEqual(parseHexRgb(LIGHT_THEME.black))
      expect([lightLine[2]!.fg_r, lightLine[2]!.fg_g, lightLine[2]!.fg_b]).toEqual([0x0c, 0x22, 0x38])
      expect([lightLine[2]!.bg_r, lightLine[2]!.bg_g, lightLine[2]!.bg_b]).toEqual([0x11, 0x22, 0x33])

      const lightScroll = wasmTerm.getScrollbackLine()
      expect([lightScroll[0]!.fg_r, lightScroll[0]!.fg_g, lightScroll[0]!.fg_b]).toEqual(
        parseHexRgb(LIGHT_THEME.blue),
      )

      // Switch back to dark restores original dark colors.
      ctrl.apply('dark')
      const darkLine = wasmTerm.getLine()
      expect([darkLine[0]!.fg_r, darkLine[0]!.fg_g, darkLine[0]!.fg_b]).toEqual(
        parseHexRgb(DARK_THEME.foreground),
      )
      expect(warnSpy).not.toHaveBeenCalled()
      ctrl.dispose()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
