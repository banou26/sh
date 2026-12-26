import { describe, expect, it, vi } from 'vitest'

import { folderMountPath, normalizeFolderPath, PageFolderFs, validateFolderName } from '../src/page-folder.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()

describe('validateFolderName', () => {
  it('accepts valid folder names', () => {
    expect(validateFolderName('pages')).toBe('pages')
    expect(validateFolderName('notes-1')).toBe('notes-1')
    expect(validateFolderName('my_docs')).toBe('my_docs')
    expect(folderMountPath('pages')).toBe('/home/user/pages')
  })

  it('rejects reserved, dot-prefixed, separator, control, empty, and overlong names', () => {
    for (const bad of ['', 'files', '.', '..', '.hidden', 'a/b', 'a\\b', 'a\0b', 'a\nb', 'x'.repeat(129)]) {
      expect(() => validateFolderName(bad)).toThrow()
    }
  })
})

describe('normalizeFolderPath', () => {
  it('normalizes valid paths and rejects root or unsafe segments', () => {
    expect(normalizeFolderPath('/a/b.md')).toBe('/a/b.md')
    expect(normalizeFolderPath('/a/b/')).toBe('/a/b')
    expect(normalizeFolderPath('/')).toBeNull()
    expect(normalizeFolderPath('a/b')).toBeNull()
    expect(normalizeFolderPath('/a/../b')).toBeNull()
    expect(normalizeFolderPath('/a/./b')).toBeNull()
    expect(normalizeFolderPath('/a//b')).toBeNull()
    expect(normalizeFolderPath('/a\\b')).toBeNull()
    expect(normalizeFolderPath('/a\0b')).toBeNull()
    expect(normalizeFolderPath(`/${'a'.repeat(256)}`)).toBeNull()
  })
})

describe('PageFolderFs', () => {
  it('enforces CAS write and remove semantics without firing onGuestChange', () => {
    const onGuestChange = vi.fn()
    const folder = new PageFolderFs({ onGuestChange })

    expect(folder.walk()).toEqual([])
    const createdStamp = folder.write('/dir/note.md', enc.encode('v1'))
    expect(typeof createdStamp).toBe('string')
    expect(folder.write('/dir/note.md', enc.encode('overwrite'))).toBe(false)
    expect(folder.write('/dir', enc.encode('as-file'))).toBe(false)
    expect(folder.write('/dir/note.md/child', enc.encode('bad-parent'))).toBe(false)
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v1')

    const entries = folder.walk()
    const fileEntry = entries.find((e) => e.path === '/dir/note.md')
    const dirEntry = entries.find((e) => e.path === '/dir')
    expect(fileEntry?.type).toBe('file')
    expect(dirEntry?.type).toBe('dir')
    expect(fileEntry?.stamp).toBe(createdStamp)

    expect(folder.write('/dir/note.md', enc.encode('v2'), '999:999')).toBe(false)
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v1')

    const replacedStamp = folder.write('/dir/note.md', enc.encode('v2'), fileEntry!.stamp)
    expect(typeof replacedStamp).toBe('string')
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v2')
    const updated = folder.walk().find((e) => e.path === '/dir/note.md')!
    expect(updated.stamp).toBe(replacedStamp)
    expect(updated.stamp).not.toBe(fileEntry!.stamp)

    // Write with stamp on missing or dir fails
    expect(folder.write('/missing.md', enc.encode('x'), fileEntry!.stamp)).toBe(false)
    expect(folder.write('/dir', enc.encode('x'), dirEntry!.stamp)).toBe(false)

    // Remove without stamp refuses files and non-empty dirs, allows absent and empty dirs
    expect(folder.removeEntry('/dir/note.md')).toBe(false)
    expect(folder.removeEntry('/dir')).toBe(false)
    expect(folder.removeEntry('/does-not-exist')).toBe(true)

    // Remove with stale stamp refuses, matching stamp succeeds
    expect(folder.removeEntry('/dir/note.md', fileEntry!.stamp)).toBe(false)
    expect(folder.removeEntry('/missing.md', fileEntry!.stamp)).toBe(false)
    expect(folder.removeEntry('/dir/note.md', updated.stamp)).toBe(true)
    expect(folder.removeEntry('/dir')).toBe(true)
    expect(folder.walk()).toEqual([])

    expect(onGuestChange).not.toHaveBeenCalled()
  })

  it('preserves stamp across guest rename and reports version 0 over 9p', () => {
    const onGuestChange = vi.fn()
    const folder = new PageFolderFs({ onGuestChange })

    expect(typeof folder.write('/a.md', enc.encode('hello'))).toBe('string')
    const before = folder.walk().find((e) => e.path === '/a.md')!
    expect(folder.getattr('/a.md').version).toBe(0)

    const fh = folder.open('/a.md', { read: true, write: false, truncate: false, append: false })
    expect((fh.getattr!() as { version?: number }).version).toBe(0)

    folder.rename('/a.md', '/b.md')
    const after = folder.walk().find((e) => e.path === '/b.md')!
    expect(after.stamp).toBe(before.stamp)
    expect(onGuestChange).toHaveBeenCalledTimes(1)
  })

  it('appends at the live file size when opened with O_APPEND', () => {
    const folder = new PageFolderFs()
    expect(typeof folder.write('/log.txt', enc.encode('aa'))).toBe('string')

    const fh = folder.open('/log.txt', { read: true, write: true, truncate: false, append: true })
    // Host grows the file before guest writes with a stale offset.
    const st = folder.walk().find((e) => e.path === '/log.txt')!
    expect(typeof folder.write('/log.txt', enc.encode('aabbcc'), st.stamp)).toBe('string')
    fh.write!(2, enc.encode('dd'))
    expect(dec.decode(folder.read('/log.txt'))).toBe('aabbccdd')
  })

  it('enforces live readOnly on guest mutations and open writable handles while allowing host writes', () => {
    const onGuestChange = vi.fn()
    const folder = new PageFolderFs({ readOnly: true, onGuestChange })

    expect(folder.isReadOnly()).toBe(true)
    expect(() => folder.create('/g.txt', 0o644)).toThrow(/EROFS/)
    expect(() => folder.mkdir('/sub', 0o755)).toThrow(/EROFS/)
    expect(() => folder.symlink('/lnk', '/g.txt')).toThrow(/EROFS/)
    expect(typeof folder.write('/h.txt', enc.encode('host'))).toBe('string')
    expect(() => folder.open('/h.txt', { read: true, write: true, truncate: false, append: false })).toThrow(/EROFS/)
    expect(() => folder.open('/h.txt', { read: true, write: false, truncate: true, append: false })).toThrow(/EROFS/)
    expect(() => folder.setattr('/h.txt', { mode: 0o600 })).toThrow(/EROFS/)
    expect(() => folder.remove('/h.txt', false)).toThrow(/EROFS/)
    expect(() => folder.rename('/h.txt', '/h2.txt')).toThrow(/EROFS/)
    expect(onGuestChange).not.toHaveBeenCalled()

    // Toggle writable, open handle, toggle read-only again
    folder.setReadOnly(false)
    const fh = folder.open('/h.txt', { read: true, write: true, truncate: false, append: true })
    fh.write!(0, enc.encode('1'))
    expect(onGuestChange).toHaveBeenCalledTimes(1)

    folder.setReadOnly(true)
    expect(() => fh.write!(0, enc.encode('2'))).toThrow(/EROFS/)
    expect(() => fh.setattr!({ mode: 0o600 })).toThrow(/EROFS/)
    expect(dec.decode(folder.read('/h.txt'))).toBe('host1')
  })

  it('refuses removeEntry while a file has open writable handles', () => {
    const folder = new PageFolderFs()
    expect(typeof folder.write('/open.md', enc.encode('initial'))).toBe('string')
    const stamp = folder.walk().find((e) => e.path === '/open.md')!.stamp

    // Read-only handles do not block removal.
    const rd = folder.open('/open.md', { read: true, write: false, truncate: false, append: false })
    expect(folder.removeEntry('/open.md', stamp)).toBe(true)
    rd.close?.()

    // Re-create and open two writable handles, plus test rename preserves protection.
    expect(typeof folder.write('/open.md', enc.encode('v1'))).toBe('string')
    const v1Stamp = folder.walk().find((e) => e.path === '/open.md')!.stamp
    const w1 = folder.open('/open.md', { read: true, write: true, truncate: false, append: true })
    const w2 = folder.open('/open.md', { read: false, write: true, truncate: false, append: true })

    expect(folder.removeEntry('/open.md', v1Stamp)).toBe(false)
    folder.rename('/open.md', '/moved.md')
    expect(folder.removeEntry('/moved.md', v1Stamp)).toBe(false)

    // Calling close twice on w1 only decrements once.
    w1.close?.()
    w1.close?.()
    expect(folder.removeEntry('/moved.md', v1Stamp)).toBe(false)

    w2.close?.()
    expect(folder.removeEntry('/moved.md', v1Stamp)).toBe(true)

    // releaseOpenHandles clears tracking after shutdown/restart without letting stale closes drift counts.
    const created = folder.create('/created.md', 0o644)
    const createdStamp = folder.walk().find((e) => e.path === '/created.md')!.stamp
    expect(folder.removeEntry('/created.md', createdStamp)).toBe(false)
    folder.releaseOpenHandles()
    const fresh = folder.open('/created.md', { read: true, write: true, truncate: false, append: true })
    created.close?.()
    expect(folder.removeEntry('/created.md', createdStamp)).toBe(false)
    fresh.close?.()
    expect(folder.removeEntry('/created.md', createdStamp)).toBe(true)
  })

  it('tracks last-read stamps on files across moves, replacements, recreates, and writes', () => {
    const folder = new PageFolderFs()
    folder.mkdir('/sub', 0o755)
    folder.symlink('/link', '/a.md')
    const v1 = folder.write('/a.md', enc.encode('v1'))
    expect(typeof v1).toBe('string')

    // Unread files, dirs, and symlinks omit `read`.
    const initial = folder.walk()
    for (const entry of initial) {
      expect('read' in entry).toBe(false)
    }

    // Reading records the live stamp at read time; 0-byte read at offset 0 records too.
    const rd = folder.open('/a.md', { read: true, write: false, truncate: false, append: false })
    expect(dec.decode(rd.read(0, 64) as Uint8Array)).toBe('v1')
    expect(folder.walk().find((e) => e.path === '/a.md')?.read).toBe(v1)

    const emptyStamp = folder.write('/empty.md', new Uint8Array(0))
    const emptyRd = folder.open('/empty.md', { read: true, write: false, truncate: false, append: false })
    expect(emptyRd.read(0, 64)).toEqual(new Uint8Array(0))
    expect(folder.walk().find((e) => e.path === '/empty.md')?.read).toBe(emptyStamp)

    // Host write, EOF probe at offset > 0, and guest append all leave `read` at v1.
    const v2 = folder.write('/a.md', enc.encode('v2'), v1 as string)
    expect(v2).not.toBe(v1)
    expect(rd.read(2, 64)).toEqual(new Uint8Array(0))
    const wf = folder.open('/a.md', { read: true, write: true, truncate: false, append: true })
    wf.write!(0, enc.encode('+'))
    wf.close?.()
    expect(folder.walk().find((e) => e.path === '/a.md')?.read).toBe(v1)

    // Vim / sed -i save via temp file + rename over `/a.md` inherits `v1`.
    const tmp = folder.create('/a.md.tmp', 0o644)
    tmp.write!(0, enc.encode('vim'))
    tmp.close?.()
    folder.rename('/a.md.tmp', '/a.md')
    const afterVim = folder.walk().find((e) => e.path === '/a.md')!
    expect(afterVim.stamp).not.toBe(v1)
    expect(afterVim.stamp).not.toBe(v2)
    expect(afterVim.read).toBe(v1)

    // Reading the replaced file updates `read` to the current stamp.
    const rd2 = folder.open('/a.md', { read: true, write: false, truncate: false, append: false })
    expect(dec.decode(rd2.read(0, 64) as Uint8Array)).toBe('vim')
    expect(folder.walk().find((e) => e.path === '/a.md')?.read).toBe(afterVim.stamp)

    // Backup-move + recreate at `/a.md` preserves the stamp from before the move on both paths.
    const beforeBackup = afterVim.stamp
    folder.rename('/a.md', '/a.md~')
    expect(folder.walk().find((e) => e.path === '/a.md~')?.read).toBe(beforeBackup)
    const recreated = folder.create('/a.md', 0o644)
    recreated.write!(0, enc.encode('recreated'))
    recreated.close?.()
    expect(folder.walk().find((e) => e.path === '/a.md')?.read).toBe(beforeBackup)

    // Remove + recreate by guest preserves `read`.
    folder.remove('/a.md', false)
    const recreated2 = folder.create('/a.md', 0o644)
    recreated2.close?.()
    expect(folder.walk().find((e) => e.path === '/a.md')?.read).toBe(beforeBackup)

    // Renaming a read file over an existing unread file clears `read`.
    folder.write('/unread.md', enc.encode('u'))
    folder.rename('/a.md', '/unread.md')
    expect('read' in folder.walk().find((e) => e.path === '/unread.md')!).toBe(false)

    // Reading a renamed open fd updates the moved inode without overwriting the old path memory.
    const moved = folder.open('/a.md~', { read: true, write: false, truncate: false, append: false })
    folder.rename('/a.md~', '/a-renamed.md')
    const renamedHostStamp = folder.write('/a-renamed.md', enc.encode('newer'), beforeBackup)
    expect(dec.decode(moved.read(0, 64) as Uint8Array)).toBe('newer')
    expect(folder.walk().find((e) => e.path === '/a-renamed.md')?.read).toBe(renamedHostStamp)
    const freshAtOld = folder.create('/a.md~', 0o644)
    freshAtOld.close?.()
    expect(folder.walk().find((e) => e.path === '/a.md~')?.read).toBe(beforeBackup)

    // Directory rename preserves `read` on children across remove + recreate.
    const childStamp = folder.write('/sub/item.md', enc.encode('item'))
    const childRd = folder.open('/sub/item.md', { read: true, write: false, truncate: false, append: false })
    childRd.read(0, 64)
    childRd.close?.()
    folder.rename('/sub', '/sub2')
    expect(folder.walk().find((e) => e.path === '/sub2/item.md')?.read).toBe(childStamp)
    folder.remove('/sub2/item.md', false)
    const subChildRecreated = folder.create('/sub2/item.md', 0o644)
    subChildRecreated.close?.()
    expect(folder.walk().find((e) => e.path === '/sub2/item.md')?.read).toBe(childStamp)

    // Host removeEntry remembers path for guest recreate, while host-recreated untouched file omits `read`.
    const hostStamp = folder.walk().find((e) => e.path === '/a-renamed.md')!.stamp
    expect(folder.removeEntry('/a-renamed.md', hostStamp)).toBe(true)
    const hostRecreated = folder.write('/a-renamed.md', enc.encode('host-new'))
    expect(typeof hostRecreated).toBe('string')
    expect('read' in folder.walk().find((e) => e.path === '/a-renamed.md')!).toBe(false)
    expect(folder.removeEntry('/a-renamed.md', hostRecreated as string)).toBe(true)
    const guestAfterHostRm = folder.create('/a-renamed.md', 0o644)
    guestAfterHostRm.close?.()
    expect(folder.walk().find((e) => e.path === '/a-renamed.md')?.read).toBe(renamedHostStamp)
  })
})
