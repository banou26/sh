import type { KernelInstance } from 'unkernel/web'

/**
 * The guest machine. zram (lz4 swap inside the 512 MiB) measured as free in Chromium, WebKit and Firefox and lets a
 * job a little over free memory finish instead of being OOM-killed. A second CPU stays off: it slowed single-threaded
 * commands by 6 to 25% (2026-12-13).
 */
export const GUEST_MACHINE = { memoryMiB: 512, zram: true } as const

const BUSYBOX_SUID_APK_URL = '/distros/busybox-suid.apk'
const GUEST_TMP_APK_PATH = '/tmp/.sh-busybox-suid.apk'
const DEFAULT_GUEST_INIT_TIMEOUT_MS = 10_000

/** Standard Linux sysctl defaults applied inside the guest before launching a user shell. */
export const DEFAULT_SYSCTL_CONF = [
  '# Normal Linux user and workstation defaults',
  'net.ipv4.ping_group_range = 0 2147483647',
  'fs.inotify.max_user_watches = 524288',
  'fs.inotify.max_user_instances = 512',
  '',
].join('\n')

/** Shell profile snippet so interactive shells route `help` to `/run/kw/bin/help` and print intro once at startup. */
export const SH_TOOLS_PROFILE_SCRIPT = [
  'help() { /run/kw/bin/help "$@"; }',
  'case "$-" in',
  '  *i*)',
  '    if [ -t 1 ] && [ -z "${_sh_help_shown-}" ]; then',
  '      export _sh_help_shown=1',
  "      /run/kw/bin/help && printf '\\n'",
  '    fi',
  '    ;;',
  'esac',
  '',
].join('\n')

/** Host-fetched assets staged into the guest during boot initialization. */
export interface GuestBootstrapAssets {
  busyboxSuidApk: Uint8Array | null
}

/** Build the POSIX shell command that configures sysctls, `/etc/hosts`, profile hooks, and offline `busybox-suid`. */
export function buildGuestInitScript(hasBusyboxSuidApk: boolean): string {
  const lines = [
    'set -u',
    'rc=0',
    'mkdir -p /etc/sysctl.d /etc/profile.d',
    "cat <<'EOF' > /etc/sysctl.d/99-sh-defaults.conf || rc=1",
    DEFAULT_SYSCTL_CONF.trimEnd(),
    'EOF',
    "cat <<'EOF' > /etc/profile.d/kw-sh-tools.sh || rc=1",
    SH_TOOLS_PROFILE_SCRIPT.trimEnd(),
    'EOF',
    'sysctl -p /etc/sysctl.d/99-sh-defaults.conf >/dev/null || rc=1',
    'if [ ! -e /etc/hosts ]; then',
    "  printf '127.0.0.1\\tlocalhost localhost.localdomain\\n::1\\t\\tlocalhost localhost.localdomain\\n' > /etc/hosts || rc=1",
    'fi',
    'h=$(hostname 2>/dev/null || true)',
    "if [ -n \"$h\" ] && ! awk -v host=\"$h\" '{ for (i = 2; i <= NF; i++) if ($i == host) found = 1 } END { exit !found }' /etc/hosts 2>/dev/null; then",
    "  printf '127.0.1.1\\t%s\\n' \"$h\" >> /etc/hosts || rc=1",
    'fi',
  ]

  if (hasBusyboxSuidApk) {
    lines.push(
      `tmp_apk=${GUEST_TMP_APK_PATH}`,
      'cleanup() { rm -f "$tmp_apk"; }',
      'trap cleanup EXIT INT TERM',
      'if cat > "$tmp_apk"; then',
      '  apk add --no-network --quiet "$tmp_apk" || rc=1',
      'else',
      '  rc=1',
      'fi',
    )
  }

  lines.push('exit "$rc"')
  return lines.join('\n')
}

/** Fetch optional offline packages needed for normal unprivileged user commands. */
export async function fetchGuestBootstrapAssets(
  log?: (msg: string) => void,
): Promise<GuestBootstrapAssets> {
  try {
    const res = await fetch(BUSYBOX_SUID_APK_URL, { cache: 'no-cache' })
    if (!res.ok) {
      log?.(`[init] ${BUSYBOX_SUID_APK_URL} returned HTTP ${res.status}; skipping offline busybox-suid install`)
      return { busyboxSuidApk: null }
    }
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength === 0) {
      log?.(`[init] ${BUSYBOX_SUID_APK_URL} was empty; skipping offline busybox-suid install`)
      return { busyboxSuidApk: null }
    }
    return { busyboxSuidApk: buf }
  } catch (err: unknown) {
    log?.(
      `[init] failed to fetch ${BUSYBOX_SUID_APK_URL}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { busyboxSuidApk: null }
  }
}

/**
 * Apply normal Linux user defaults inside a booted kernel before spawning the login shell.
 * Rejections and timeouts are caught and logged so initialization failures never lock out the shell.
 */
export async function initGuestEnvironment(
  kernel: Pick<KernelInstance, 'exec'>,
  assets: GuestBootstrapAssets,
  log?: (msg: string) => void,
  timeoutMs = DEFAULT_GUEST_INIT_TIMEOUT_MS,
): Promise<void> {
  const hasApk = Boolean(assets.busyboxSuidApk && assets.busyboxSuidApk.byteLength > 0)
  const script = buildGuestInitScript(hasApk)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)

  try {
    const res = await kernel.exec('/bin/sh', ['-c', script], {
      user: 'root',
      encoding: 'utf8',
      timeout: timeoutMs,
      signal: ac.signal,
      ...(hasApk && assets.busyboxSuidApk ? { input: assets.busyboxSuidApk } : {}),
    })
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim()
      log?.(`[init] guest init exited ${String(res.exitCode)}${detail ? `: ${detail}` : ''}`)
    }
  } catch (err: unknown) {
    log?.(`[init] guest init failed: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    clearTimeout(timer)
  }
}
