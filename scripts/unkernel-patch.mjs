import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const UNKERNEL_PIN = '0.3.0-261211-8c60aa6'

const hex = (s) => Buffer.from(s, 'hex')
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

// Patch 1 (APP-2265 part 1): move iocb->ki_pos load after generic_write_checks / netfs_clear_stale_isize.
const P1_POS = hex('200042087ca72903002107')
const P1_CHK = hex(
  '2000a7290300220442107ca72903002208a7290300220510b725220941004804402009ac0f0b02402000200110c71722064200570d00200410cb1a22094100480440200510b6252009ac0f0b200410ce1a22094100480440200510b6252009ac0f0b0240200042087c2204a7290300200542d0007c2206a7290300570d0020052006a72903002004a7290300200042207ca728020041087141037610ca25220941004e0d00200510b6252009ac0f0b',
)
const P1_BEFORE = Buffer.concat([P1_POS, P1_CHK])
const P1_AFTER = Buffer.concat([P1_CHK, P1_POS])

// Patch 2 (APP-2265 part 2): netfs_read_to_pagecache zp = rreq->i_size instead of umin(zero_point, rreq->i_size).
const P2_BEFORE = hex('42a8047ca729030022042015a7290300220120012004561b2001201aa72d00004103471b2203')
const P2_AFTER = hex('42a8047ca729030022042015a7290300220120012001561b2001201aa72d00004103471b2203')

// Patch 3 (APP-2266): kw9p metadata cache timeout 1000 ms -> 10 ms (0x0a).
const P3_BEFORE = Buffer.from('metatimeout=1000', 'ascii')
const P3_AFTER = Buffer.from('metatimeout=0x0a', 'ascii')

// Patch 4 (APP-2330): clear v9fs_inode.attr_expire (offset 600 = 0x258, LEB128 d8 04) after write.
const P4_DEAD = hex('200542d0007ca72903001a')
const P4_STORE = hex('2005a742003703d8040101')
const P4_BODY_PREFIX = hex('027e')
const P4_BODY_LEN = 719
const P4_BODY_SHA256 = '3305dc6251bdac30536d02482829b9e7bf6a454f1a46ae9d83076a124f3e3426'
const P4_AFTER_ANCHOR = hex('200510b625')

function findAll(haystack, needle) {
  const hits = []
  let off = 0
  while (off <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, off)
    if (idx < 0) break
    hits.push(idx)
    off = idx + 1
  }
  return hits
}

function replaceUnique(buf, before, after, label) {
  const beforeHits = findAll(buf, before)
  const afterHits = findAll(buf, after)
  if (beforeHits.length === 1 && afterHits.length === 0) {
    after.copy(buf, beforeHits[0])
    return true
  }
  if (beforeHits.length === 0 && afterHits.length === 1) {
    return false
  }
  throw new Error(
    `unkernel patch "${label}" failed to match uniquely (before=${beforeHits.length}, after=${afterHits.length})`,
  )
}

function patchAttrExpire(buf) {
  const deadHits = findAll(buf, P4_DEAD)
  if (deadHits.length === 1) {
    const bodyStart = deadHits[0] + P4_DEAD.length
    const bodyEnd = bodyStart + P4_BODY_LEN
    const anchorEnd = bodyEnd + P4_AFTER_ANCHOR.length
    if (anchorEnd > buf.length) {
      throw new Error('unkernel patch "attr_expire" truncated past end of wasm')
    }
    const body = buf.subarray(bodyStart, bodyEnd)
    const anchor = buf.subarray(bodyEnd, anchorEnd)
    if (
      !body.subarray(0, P4_BODY_PREFIX.length).equals(P4_BODY_PREFIX) ||
      sha256Hex(body) !== P4_BODY_SHA256 ||
      !anchor.equals(P4_AFTER_ANCHOR)
    ) {
      throw new Error('unkernel patch "attr_expire" body or anchor mismatch')
    }
    const bodyCopy = Buffer.from(body)
    bodyCopy.copy(buf, deadHits[0])
    P4_STORE.copy(buf, deadHits[0] + P4_BODY_LEN)
    return true
  }
  if (deadHits.length === 0) {
    const storeAnchor = Buffer.concat([P4_STORE, P4_AFTER_ANCHOR])
    const patchedHits = findAll(buf, storeAnchor).filter((idx) => {
      const bodyStart = idx - P4_BODY_LEN
      if (bodyStart < 0) return false
      const body = buf.subarray(bodyStart, idx)
      return body.subarray(0, P4_BODY_PREFIX.length).equals(P4_BODY_PREFIX) && sha256Hex(body) === P4_BODY_SHA256
    })
    if (patchedHits.length === 1) {
      return false
    }
    throw new Error(`unkernel patch "attr_expire" not found in patched form (hits=${patchedHits.length})`)
  }
  throw new Error(`unkernel patch "attr_expire" matched dead load ${deadHits.length} times`)
}

/**
 * Apply the 4 verified 9p/netfs fixes (APP-2265, APP-2266, APP-2330) to unkernel.wasm bytes.
 * Idempotent: returns a validated copy without mutating the input buffer.
 */
export function patchUnkernelWasmBytes(input) {
  const out = Buffer.from(input)
  let changed = false
  changed = replaceUnique(out, P1_BEFORE, P1_AFTER, 'o-append-ki-pos') || changed
  changed = replaceUnique(out, P2_BEFORE, P2_AFTER, 'read-zero-point') || changed
  changed = replaceUnique(out, P3_BEFORE, P3_AFTER, 'metatimeout-10ms') || changed
  changed = patchAttrExpire(out) || changed

  if (!WebAssembly.validate(out)) {
    throw new Error('Patched unkernel.wasm failed WebAssembly.validate()')
  }
  return changed ? new Uint8Array(out) : new Uint8Array(input)
}

/**
 * Patch node_modules/unkernel/dist/unkernel.wasm in place (idempotently and atomically).
 */
export function patchUnkernel(rootDir = resolve(import.meta.dirname, '..')) {
  const pkgPath = join(rootDir, 'node_modules/unkernel/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (pkg.version !== UNKERNEL_PIN) {
    throw new Error(`unkernel patch expects unkernel ${UNKERNEL_PIN}, found ${pkg.version}`)
  }
  const wasmPath = join(rootDir, 'node_modules/unkernel/dist/unkernel.wasm')
  const current = readFileSync(wasmPath)
  const patched = patchUnkernelWasmBytes(current)
  if (Buffer.compare(current, patched) === 0) {
    return { path: wasmPath, patched: false }
  }
  const tmpPath = `${wasmPath}.tmp-${process.pid}`
  writeFileSync(tmpPath, patched)
  renameSync(tmpPath, wasmPath)
  return { path: wasmPath, patched: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = patchUnkernel()
  console.log(`unkernel ${UNKERNEL_PIN}: ${res.patched ? 'patched' : 'already patched'} (${res.path})`)
}
