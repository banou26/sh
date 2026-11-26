type Shimmable = { global?: unknown; process?: Record<string, unknown> }

const root = globalThis as unknown as Shimmable
root.global ??= root
const proc = (root.process ??= {})
proc.env ??= { NODE_DEBUG: '' }
proc.nextTick ??= (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
  queueMicrotask(() => fn(...args))

export {}
