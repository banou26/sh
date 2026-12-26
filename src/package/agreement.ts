export type PressedKey = Pick<
  KeyboardEvent,
  'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'
>

/** From hitch/viewers/agreement.ts (commit 37f31ea). */
export type Look = {
  theme: 'light' | 'dark'
  accent?: string
  language: string
  size: 'small' | 'large'
  canEdit: boolean
}

/** From hitch/viewers/agreement.ts (commit 37f31ea). */
export type Host = {
  drawn: () => void
  failed: (words: string) => void
  at: (place: string) => void
  open: (url: string) => void
  key: (pressed: PressedKey) => void
}

/** Every path begins with a slash. */
export type Folder = {
  /** All that is in it, in any order. The type of a file is `file`. It has another `stamp` for each content, and keeps it when it is only moved. `read` is the last `stamp` that a program read over 9p, kept across moves and replacements at the same path. */
  walk: () => Promise<{ path: string; type: string; stamp: string; read?: string }[]>
  read: (path: string) => Promise<Uint8Array>
  /** Makes a file, with the folders that it needs, or replaces the one that has this `stamp`. Answers with the new `stamp`, or false without doing anything when another one is there by then. */
  write: (path: string, data: Uint8Array, stamp?: string) => Promise<string | false>
  /** Takes away the file that has this `stamp`, or a folder that has nothing in it. Answers false when it stays. */
  remove: (path: string, stamp?: string) => Promise<boolean>
}

export type Shown = {
  look: (next: Partial<Look>) => void
  focus: () => void
  /** Ends it, and answers when all that it keeps is stored. */
  close: () => Promise<void>
  /** The folder that was asked for, where the package has a use for one. */
  folder?: Folder
}

/** What an app and a package that fills a page say to each other. */
export type PageView = {
  /**
   * Draws into the whole frame and answers at once. The frame shows how far it is, and the host hears what becomes of it.
   * With a `folder`, the package makes one with that name, empty at first, and the app keeps its own files in it. `changed` hears what programs change there, and not what the app does.
   */
  show: (
    look: Look,
    host: Host,
    folder?: { name: string; changed: () => void },
  ) => Promise<Shown>
}
