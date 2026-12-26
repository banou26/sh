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
    expect(folder.write('/dir/note.md', enc.encode('v1'))).toBe(true)
    expect(folder.write('/dir/note.md', enc.encode('overwrite'))).toBe(false)
    expect(folder.write('/dir', enc.encode('as-file'))).toBe(false)
    expect(folder.write('/dir/note.md/child', enc.encode('bad-parent'))).toBe(false)
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v1')

    const entries = folder.walk()
    const fileEntry = entries.find((e) => e.path === '/dir/note.md')
    const dirEntry = entries.find((e) => e.path === '/dir')
    expect(fileEntry?.type).toBe('file')
    expect(dirEntry?.type).toBe('dir')
    expect(fileEntry?.stamp).toBeTruthy()

    expect(folder.write('/dir/note.md', enc.encode('v2'), '999:999')).toBe(false)
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v1')

    expect(folder.write('/dir/note.md', enc.encode('v2'), fileEntry!.stamp)).toBe(true)
    expect(dec.decode(folder.read('/dir/note.md'))).toBe('v2')
    const updated = folder.walk().find((e) => e.path === '/dir/note.md')!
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

    expect(folder.write('/a.md', enc.encode('hello'))).toBe(true)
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
    expect(folder.write('/log.txt', enc.encode('aa'))).toBe(true)

    const fh = folder.open('/log.txt', { read: true, write: true, truncate: false, append: true })
    // Host grows the file before guest writes with a stale offset.
    const st = folder.walk().find((e) => e.path === '/log.txt')!
    expect(folder.write('/log.txt', enc.encode('aabbcc'), st.stamp)).toBe(true)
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
    expect(folder.write('/h.txt', enc.encode('host'))).toBe(true)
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
    expect(folder.write('/open.md', enc.encode('initial'))).toBe(true)
    const stamp = folder.walk().find((e) => e.path === '/open.md')!.stamp

    // Read-only handles do not block removal.
    const rd = folder.open('/open.md', { read: true, write: false, truncate: false, append: false })
    expect(folder.removeEntry('/open.md', stamp)).toBe(true)
    rd.close?.()

    // Re-create and open two writable handles, plus test rename preserves protection.
    expect(folder.write('/open.md', enc.encode('v1'))).toBe(true)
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
})
