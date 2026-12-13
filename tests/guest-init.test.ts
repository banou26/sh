import { existsSync, readFileSync } from 'node:fs'
import { createKernel } from 'unkernel/node'
import { describe, expect, it, vi } from 'vitest'

import {
  buildGuestInitScript,
  GUEST_MACHINE,
  DEFAULT_SYSCTL_CONF,
  initGuestEnvironment,
  SH_TOOLS_PROFILE_SCRIPT,
} from '../src/guest-init.ts'

describe('guest-init', () => {
  it('builds sysctl + hosts init script without set -e abort or apk when asset is absent', () => {
    const script = buildGuestInitScript(false)
    expect(script).toContain('set -u')
    expect(script).not.toContain('set -eu')
    expect(script).toContain('/etc/sysctl.d/99-sh-defaults.conf')
    expect(script).toContain('/etc/profile.d/kw-sh-tools.sh')
    expect(script).toContain('help() { /run/kw/bin/help "$@"; }')
    expect(SH_TOOLS_PROFILE_SCRIPT).toContain('/run/kw/bin/help')
    expect(SH_TOOLS_PROFILE_SCRIPT).toContain('_sh_help_shown')
    expect(SH_TOOLS_PROFILE_SCRIPT).toContain('[ -t 1 ]')
    expect(script).toContain('net.ipv4.ping_group_range = 0 2147483647')
    expect(script).toContain('fs.inotify.max_user_watches = 524288')
    expect(script).toContain('fs.inotify.max_user_instances = 512')
    expect(script).toContain('sysctl -p /etc/sysctl.d/99-sh-defaults.conf >/dev/null || rc=1')
    expect(script).toContain('if [ ! -e /etc/hosts ]; then')
    expect(script).toContain('127.0.0.1\\tlocalhost localhost.localdomain')
    expect(script).not.toContain('busybox-suid')
    expect(DEFAULT_SYSCTL_CONF).toContain('net.ipv4.ping_group_range = 0 2147483647')
  })

  it('includes offline apk install and cleanup trap when apk asset is present', () => {
    const script = buildGuestInitScript(true)
    expect(script).toContain('trap cleanup EXIT INT TERM')
    expect(script).toContain('apk add --no-network --quiet "$tmp_apk" || rc=1')
  })

  it('executes as root with timeout signal and apk stdin bytes when provided', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, signal: null })
    const apk = new Uint8Array([1, 2, 3, 4])

    await initGuestEnvironment({ exec }, { busyboxSuidApk: apk }, undefined, 5000)

    expect(exec).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = exec.mock.calls[0]!
    expect(cmd).toBe('/bin/sh')
    expect(args[0]).toBe('-c')
    expect(args[1]).toContain('apk add --no-network --quiet')
    expect(opts).toMatchObject({
      user: 'root',
      encoding: 'utf8',
      timeout: 5000,
      input: apk,
    })
    expect(opts.signal).toBeInstanceOf(AbortSignal)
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
      expect.objectContaining({ user: 'root', encoding: 'utf8' }),
    )
    expect(log).toHaveBeenCalledWith('[init] guest init exited 1: mock warning')
  })

  it('catches rejected exec and aborts hung init on timeout without failing boot', async () => {
    const rejectExec = vi.fn().mockRejectedValue(new Error('PtyError: ENODEV'))
    const log = vi.fn()

    await expect(
      initGuestEnvironment({ exec: rejectExec }, { busyboxSuidApk: null }, log),
    ).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledWith('[init] guest init failed: PtyError: ENODEV')

    const hungExec = vi.fn(
      (_cmd, _args, opts) =>
        new Promise<never>((_, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true })
        }),
    )
    const timeoutLog = vi.fn()

    await expect(
      initGuestEnvironment({ exec: hungExec }, { busyboxSuidApk: null }, timeoutLog, 25),
    ).resolves.toBeUndefined()
    expect(timeoutLog).toHaveBeenCalledWith('[init] guest init failed: ABORTED')
  })

  // The apk ships from the repo because Alpine's CDN drops old revisions: r31 went 404 by 2026-12-13, and the
  // build had fetched it as optional, so a deploy would have lost setuid su/passwd/traceroute without failing.
  // It must also match the image's busybox revision (r32 refuses to install over r31's busybox).
  it('installs the shipped busybox-suid apk in the real Alpine image so setuid applets work for uid 1000', async () => {
    const alpinePath = 'public/distros/alpine.erofs'
    if (!existsSync(alpinePath)) return

    const apk = new Uint8Array(readFileSync('public/distros/busybox-suid.apk'))
    const kernel = await createKernel({ distro: alpinePath })
    try {
      const log = vi.fn()
      await initGuestEnvironment(kernel, { busyboxSuidApk: apk }, log, 30_000)
      expect(log).not.toHaveBeenCalled()

      const suid = await kernel.exec('sh', ['-c', 'test -u /bin/bbsuid && readlink /bin/su'], { user: 'user' })
      expect(suid.exitCode).toBe(0)
      expect(suid.stdout.trim()).toBe('/bin/bbsuid')
    } finally {
      await kernel.stop().catch(() => {})
    }
  }, 60_000)

  it('lets two 256 MiB processes finish in the 512 MiB guest instead of OOM-killing one', async () => {
    const alpinePath = 'public/distros/alpine.erofs'
    if (!existsSync(alpinePath)) return

    const kernel = await createKernel({ distro: alpinePath, ...GUEST_MACHINE })
    try {
      const hold256 = `(n=0; while [ $n -lt 100 ]; do cat /tmp/c.bin || break; n=$((n+1)); done | dd of=/dev/null bs=256M count=1 iflag=fullblock 2>/dev/null; echo "dd=$?")`
      const res = await kernel.exec(
        'sh',
        ['-c', `cat /bin/busybox /usr/lib/libcrypto.so.3 /lib/ld-musl-aarch64.so.1 > /tmp/c.bin && timeout -s KILL 60 sh -c '${hold256} & ${hold256} & wait'`],
        { encoding: 'utf8', timeout: 90_000 },
      )
      expect(res.stdout.trim().split('\n').sort()).toEqual(['dd=0', 'dd=0'])
    } finally {
      await kernel.stop().catch(() => {})
    }
  }, 120_000)
})
