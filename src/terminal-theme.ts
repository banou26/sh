import type { GhosttyCell, ITheme, Terminal } from 'ghostty-web'

export type ThemeMode = 'light' | 'dark'

export const TERMINAL_FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'

const TERMINAL_BASELINE_PAD_PX = 2
const patchedRenderers = new WeakSet<object>()

interface PatchableRenderer {
  renderScrollbar?: () => void
  measureFont?: () => { width: number; height: number; baseline: number }
  remeasureFont?: () => void
  resize?: (cols: number, rows: number) => void
  getMetrics?: () => { width: number; height: number; baseline?: number } | undefined
}

/**
 * Patch a `ghostty-web` 0.4.0 terminal renderer in place:
 * - Disable `renderScrollbar`, which unconditionally paints over the rightmost 14 px when scrollback > 0.
 * - Add 2 px of headroom to `measureFont` (`height` and `baseline`) so WebKit does not clip the top row.
 */
export function patchTerminalRenderer(
  term: Pick<Terminal, 'renderer' | 'cols' | 'rows'>,
): void {
  const renderer = term.renderer as unknown as PatchableRenderer | undefined
  if (!renderer || typeof renderer !== 'object' || patchedRenderers.has(renderer)) return
  patchedRenderers.add(renderer)

  renderer.renderScrollbar = () => {}

  if (typeof renderer.measureFont === 'function') {
    const origMeasureFont = renderer.measureFont.bind(renderer)
    renderer.measureFont = () => {
      const m = origMeasureFont()
      return {
        width: m.width,
        height: m.height + TERMINAL_BASELINE_PAD_PX,
        baseline: m.baseline + TERMINAL_BASELINE_PAD_PX,
      }
    }
    renderer.remeasureFont?.()
    if (term.cols > 0 && term.rows > 0) {
      renderer.resize?.(term.cols, term.rows)
    }
  }
}

/**
 * Compute terminal grid dimensions using the container's full inner width instead of
 * `FitAddon.proposeDimensions()` (which subtracts 15 px for the disabled scrollbar).
 */
export function proposeFullWidthDimensions(
  container: HTMLElement,
  term: Pick<Terminal, 'renderer' | 'element'>,
): { cols: number; rows: number } | null {
  const renderer = term.renderer as unknown as PatchableRenderer | undefined
  const metrics = renderer?.getMetrics?.()
  if (!metrics || metrics.width <= 0 || metrics.height <= 0) return null

  const el = term.element ?? container
  if (!el || typeof el.clientWidth !== 'number' || el.clientWidth <= 0 || el.clientHeight <= 0) {
    return null
  }
  const style = window.getComputedStyle(el)
  const padTop = Number.parseFloat(style.getPropertyValue('padding-top')) || 0
  const padBottom = Number.parseFloat(style.getPropertyValue('padding-bottom')) || 0
  const padLeft = Number.parseFloat(style.getPropertyValue('padding-left')) || 0
  const padRight = Number.parseFloat(style.getPropertyValue('padding-right')) || 0
  const availWidth = el.clientWidth - padLeft - padRight
  const availHeight = el.clientHeight - padTop - padBottom
  if (availWidth <= 0 || availHeight <= 0) return null

  return {
    cols: Math.max(2, Math.floor(availWidth / metrics.width)),
    rows: Math.max(1, Math.floor(availHeight / metrics.height)),
  }
}

/** Format a `pty:exit` summary (usually JSON `PtyEnd`) into plain text for the user. */
export function formatShellExitMessage(summary: string): string {
  const trimmed = summary.trim()
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; code?: unknown; signal?: unknown } | null
    if (parsed && typeof parsed === 'object') {
      if (parsed.type === 'exit' && typeof parsed.code === 'number') {
        return parsed.code === 0
          ? 'Shell exited. Press Enter to start a new one.'
          : `Shell exited with code ${parsed.code}. Press Enter to start a new one.`
      }
      if (parsed.type === 'signal' && (typeof parsed.signal === 'string' || typeof parsed.signal === 'number')) {
        return `Shell stopped by signal ${parsed.signal}. Press Enter to start a new one.`
      }
      if (parsed.type === 'closed') {
        return 'Shell closed. Press Enter to start a new one.'
      }
      if (parsed.type === 'lost') {
        return 'Shell connection lost. Press Enter to start a new one.'
      }
    }
  } catch {
    // Fall through to plain text summary.
  }
  return trimmed.length > 0
    ? `Shell exited (${trimmed}). Press Enter to start a new one.`
    : 'Shell exited. Press Enter to start a new one.'
}

/**
 * 18 mutually distinct, non-#000000 hex colors per theme (`background`, `foreground`, plus 16 ANSI slots)
 * so live theme switching can remap every Ghostty cell cleanly without colliding with transparent (0, 0, 0).
 */
export const DARK_THEME: Required<
  Pick<
    ITheme,
    | 'background'
    | 'foreground'
    | 'cursor'
    | 'cursorAccent'
    | 'selectionBackground'
    | 'selectionForeground'
    | 'black'
    | 'red'
    | 'green'
    | 'yellow'
    | 'blue'
    | 'magenta'
    | 'cyan'
    | 'white'
    | 'brightBlack'
    | 'brightRed'
    | 'brightGreen'
    | 'brightYellow'
    | 'brightBlue'
    | 'brightMagenta'
    | 'brightCyan'
    | 'brightWhite'
  >
> = {
  background: '#0d1014',
  foreground: '#e6edf3',
  cursor: '#e6edf3',
  cursorAccent: '#0d1014',
  selectionBackground: '#264f78',
  selectionForeground: '#ffffff',
  black: '#161b22',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
}

export const LIGHT_THEME: typeof DARK_THEME = {
  background: '#f8fafc',
  foreground: '#1f2328',
  cursor: '#1f2328',
  cursorAccent: '#f8fafc',
  selectionBackground: '#b6d5fb',
  selectionForeground: '#0f172a',
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#7d4e00',
  brightBlue: '#218bff',
  brightMagenta: '#6639ba',
  brightCyan: '#3192aa',
  brightWhite: '#d0d7de',
}

export const THEME_COLOR_SLOTS = [
  'background',
  'foreground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

const HEX6_RE = /^#([0-9a-f]{6})$/i

export type RgbTuple = readonly [number, number, number]

export function parseHexRgb(hex: string): RgbTuple {
  const m = HEX6_RE.exec(hex.trim())
  if (!m) {
    throw new Error(`Expected #rrggbb color, got ${hex}`)
  }
  const n = Number.parseInt(m[1]!, 16)
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

export function rgbKey(r: number, g: number, b: number): number {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)
}

export function isValidCssColor(color: string | undefined): color is string {
  if (typeof color !== 'string') return false
  const trimmed = color.trim()
  if (trimmed.length === 0 || trimmed.length > 128) return false
  if (HEX6_RE.test(trimmed) || /^#[0-9a-f]{3}$/i.test(trimmed)) return true
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    return CSS.supports('color', trimmed)
  }
  return /^(?:rgb|rgba|hsl|hsla|oklch|oklab)\([^)]+\)$/i.test(trimmed)
}

export function resolveTerminalTheme(mode: ThemeMode, accent?: string): ITheme {
  const base = mode === 'light' ? LIGHT_THEME : DARK_THEME
  const validAccent = isValidCssColor(accent) ? accent.trim() : undefined
  if (!validAccent) {
    return { ...base }
  }
  return {
    ...base,
    cursor: validAccent,
  }
}

export function buildThemeRemapTable(
  fromMode: ThemeMode,
  toMode: ThemeMode,
): Map<number, RgbTuple> | null {
  if (fromMode === toMode) return null
  const from = fromMode === 'light' ? LIGHT_THEME : DARK_THEME
  const to = toMode === 'light' ? LIGHT_THEME : DARK_THEME
  const table = new Map<number, RgbTuple>()
  for (const slot of THEME_COLOR_SLOTS) {
    const [fr, fg, fb] = parseHexRgb(from[slot])
    table.set(rgbKey(fr, fg, fb), parseHexRgb(to[slot]))
  }
  return table
}

function remapCells(cells: GhosttyCell[] | null, table: Map<number, RgbTuple> | null): GhosttyCell[] | null {
  if (!cells || !table) return cells
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!
    const fgNext = table.get(rgbKey(cell.fg_r, cell.fg_g, cell.fg_b))
    if (fgNext) {
      cell.fg_r = fgNext[0]
      cell.fg_g = fgNext[1]
      cell.fg_b = fgNext[2]
    }
    if (cell.bg_r !== 0 || cell.bg_g !== 0 || cell.bg_b !== 0) {
      const bgNext = table.get(rgbKey(cell.bg_r, cell.bg_g, cell.bg_b))
      if (bgNext) {
        cell.bg_r = bgNext[0]
        cell.bg_g = bgNext[1]
        cell.bg_b = bgNext[2]
      }
    }
  }
  return cells
}

export interface LiveThemeController {
  apply(mode: ThemeMode, accent?: string): void
  getMode(): ThemeMode
  dispose(): void
}

/**
 * Enable live light/dark and accent switching on an open `ghostty-web` Terminal without calling
 * `term.options.theme = ...` (which is a warning no-op in ghostty-web 0.4.0).
 *
 * Wraps `term.wasmTerm.getLine` and `getScrollbackLine` once to remap the 18 initial theme RGB slots
 * while leaving default transparent bg `(0, 0, 0)` and arbitrary 24-bit truecolor cells untouched.
 */
export function createLiveThemeController(
  term: Pick<Terminal, 'renderer' | 'wasmTerm' | 'viewportY' | 'getScrollbackLength' | 'getScrollbackLine'>,
  initialMode: ThemeMode,
  initialAccent?: string,
): LiveThemeController {
  let activeMode: ThemeMode = initialMode
  let activeAccent = initialAccent
  let remapTable: Map<number, RgbTuple> | null = null

  const wasmTerm = term.wasmTerm
  const origGetLine = wasmTerm?.getLine.bind(wasmTerm)
  const origGetScrollbackLine = wasmTerm?.getScrollbackLine.bind(wasmTerm)

  if (wasmTerm && origGetLine && origGetScrollbackLine) {
    wasmTerm.getLine = (y: number) => remapCells(origGetLine(y), remapTable)
    wasmTerm.getScrollbackLine = (offset: number) => remapCells(origGetScrollbackLine(offset), remapTable)
  }

  const apply = (mode: ThemeMode, accent?: string): void => {
    activeMode = mode
    activeAccent = accent
    remapTable = buildThemeRemapTable(initialMode, activeMode)
    const renderer = term.renderer
    if (renderer) {
      renderer.setTheme(resolveTerminalTheme(activeMode, activeAccent))
      if (term.wasmTerm) {
        renderer.clear()
        renderer.render(term.wasmTerm, true, term.viewportY, term)
      }
    }
  }

  return {
    apply,
    getMode: () => activeMode,
    dispose: () => {
      if (wasmTerm && origGetLine && origGetScrollbackLine) {
        wasmTerm.getLine = origGetLine
        wasmTerm.getScrollbackLine = origGetScrollbackLine
      }
    },
  }
}

export function applyDocumentThemeVars(
  root: HTMLElement,
  mode: ThemeMode,
  accent?: string,
): void {
  const theme = mode === 'light' ? LIGHT_THEME : DARK_THEME
  root.dataset.theme = mode
  root.style.colorScheme = mode
  root.style.setProperty('--sh-bg', theme.background)
  root.style.setProperty('--sh-fg', theme.foreground)
  if (isValidCssColor(accent)) {
    root.style.setProperty('--sh-accent', accent.trim())
  } else {
    root.style.setProperty('--sh-accent', mode === 'light' ? '#0969da' : '#3b82f6')
  }
}
