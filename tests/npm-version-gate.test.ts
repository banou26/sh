import { describe, expect, it } from 'vitest'

import { decide, fetchPackument } from '../scripts/npm-version-gate.mjs'

describe('npm-version-gate decide', () => {
  it('refuses when the package does not exist on the registry yet', () => {
    const res = decide(null, '0.1.0')
    expect(res.action).toBe('refuse')
    expect(res.reason).toContain('publish the first version by hand')
  })

  it('skips when the target version is already published', () => {
    const res = decide({ versions: { '0.1.0': {} }, time: { '0.1.0': '2026-12-10T00:00:00.000Z' } }, '0.1.0')
    expect(res).toEqual({ action: 'skip', reason: '0.1.0 is already published' })
  })

  it('refuses when the version exists only as an unpublished tombstone in time', () => {
    const res = decide(
      {
        versions: { '0.1.0': {} },
        time: { '0.1.0': '2026-12-10T00:00:00.000Z', '0.1.1': '2026-12-10T01:00:00.000Z' },
      },
      '0.1.1',
    )
    expect(res.action).toBe('refuse')
    expect(res.reason).toContain('unpublished; npm reserves the number forever')
  })

  it('publishes when the package exists and the target version is free', () => {
    const res = decide({ versions: { '0.1.0': {} }, time: { '0.1.0': '2026-12-10T00:00:00.000Z' } }, '0.1.1')
    expect(res).toEqual({ action: 'publish', reason: '0.1.1 has never been used' })
  })
})

describe('npm-version-gate fetchPackument', () => {
  it('returns null on 404', async () => {
    const fetchMock = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch
    await expect(fetchPackument('@banou/sh', fetchMock)).resolves.toBeNull()
  })

  it('returns parsed packument JSON on 200', async () => {
    const payload = { name: '@banou/sh', versions: { '0.1.0': {} }, time: { '0.1.0': '2026-12-10T00:00:00.000Z' } }
    const fetchMock = (async () => new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch
    await expect(fetchPackument('@banou/sh', fetchMock)).resolves.toEqual(payload)
  })

  it('throws on upstream errors instead of guessing', async () => {
    const fetchMock = (async () => new Response('error', { status: 500 })) as unknown as typeof fetch
    await expect(fetchPackument('@banou/sh', fetchMock)).rejects.toThrow('the registry answered 500 for @banou/sh')
  })
})
