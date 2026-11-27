import { describe, expect, it, vi } from 'vitest'

import {
  buildGuestInitScript,
  DEFAULT_SYSCTL_CONF,
  initGuestEnvironment,
} from '../src/guest-init.ts'

describe('guest-init', () => {
  it('builds sysctl + hosts init script without apk when apk asset is absent', () => {
    const script = buildGuestInitScript(false)
    expect(script).toContain('/etc/sysctl.d/99-sh-defaults.conf')
    expect(script).toContain('net.ipv4.ping_group_range = 0 2147483647')
    expect(script).toContain('fs.inotify.max_user_watches = 524288')
    expect(script).toContain('fs.inotify.max_user_instances = 512')
    expect(script).toContain('/etc/hosts')
    expect(script).not.toContain('busybox-suid')
    expect(DEFAULT_SYSCTL_CONF).toContain('net.ipv4.ping_group_range = 0 2147483647')
  })

  it('includes offline apk install and cleanup trap when apk asset is present', () => {
    const script = buildGuestInitScript(true)
    expect(script).toContain('trap cleanup EXIT INT TERM')
    expect(script).toContain('apk add --no-network --quiet "$tmp_apk"')
  })

  it('executes as root with apk stdin bytes when provided', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, signal: null })
    const apk = new Uint8Array([1, 2, 3, 4])

    await initGuestEnvironment({ exec }, { busyboxSuidApk: apk })

    expect(exec).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = exec.mock.calls[0]!
    expect(cmd).toBe('/bin/sh')
    expect(args[0]).toBe('-c')
    expect(args[1]).toContain('apk add --no-network --quiet')
    expect(opts).toEqual({
      user: 'root',
      encoding: 'utf8',
      input: apk,
    })
  })

  it('logs nonzero init exit status instead of crashing VM boot', async () => {
    const exec = vi.fn().mockResolvedValue({
      stdout: '',
      stderr: 'mock warning',
      exitCode: 1,
      signal: null,
    })
    const log = vi.fn()

    await initGuestEnvironment({ exec }, { busyboxSuidApk: null }, log)

    expect(exec).toHaveBeenCalledWith(
      '/bin/sh',
      ['-c', expect.not.stringContaining('apk add')],
      { user: 'root', encoding: 'utf8' },
    )
    expect(log).toHaveBeenCalledWith('[init] guest init exited 1: mock warning')
  })
})
