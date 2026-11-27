import type { KernelInstance } from 'unkernel/web'

const BUSYBOX_SUID_APK_URL = '/distros/busybox-suid.apk'
const GUEST_TMP_APK_PATH = '/tmp/.sh-busybox-suid.apk'

/** Standard Linux sysctl defaults applied inside the guest before launching a user shell. */
export const DEFAULT_SYSCTL_CONF = [
  '# Normal Linux user and workstation defaults',
  'net.ipv4.ping_group_range = 0 2147483647',
  'fs.inotify.max_user_watches = 524288',
  'fs.inotify.max_user_instances = 512',
  '',
].join('\n')

/** Host-fetched assets staged into the guest during boot initialization. */
export interface GuestBootstrapAssets {
  busyboxSuidApk: Uint8Array | null
}

/** Build the POSIX shell command that configures sysctls, `/etc/hosts`, and offline `busybox-suid`. */
export function buildGuestInitScript(hasBusyboxSuidApk: boolean): string {
  const lines = [
    'set -eu',
    'mkdir -p /etc/sysctl.d',
    "cat <<'EOF' > /etc/sysctl.d/99-sh-defaults.conf",
    DEFAULT_SYSCTL_CONF.trimEnd(),
    'EOF',
    'sysctl -p /etc/sysctl.d/99-sh-defaults.conf >/dev/null',
    'h=$(hostname 2>/dev/null || true)',
    "if [ -n \"$h\" ] && ! awk -v host=\"$h\" '{ for (i = 2; i <= NF; i++) if ($i == host) found = 1 } END { exit !found }' /etc/hosts 2>/dev/null; then",
    "  printf '127.0.1.1\\t%s\\n' \"$h\" >> /etc/hosts",
    'fi',
  ]

  if (hasBusyboxSuidApk) {
    lines.push(
      `tmp_apk=${GUEST_TMP_APK_PATH}`,
      'cleanup() { rm -f "$tmp_apk"; }',
      'trap cleanup EXIT INT TERM',
      'cat > "$tmp_apk"',
      'apk add --no-network --quiet "$tmp_apk"',
    )
  }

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
 * Errors are logged rather than aborting boot so a degraded asset fetch never locks out the shell.
 */
export async function initGuestEnvironment(
  kernel: Pick<KernelInstance, 'exec'>,
  assets: GuestBootstrapAssets,
  log?: (msg: string) => void,
): Promise<void> {
  const hasApk = Boolean(assets.busyboxSuidApk && assets.busyboxSuidApk.byteLength > 0)
  const script = buildGuestInitScript(hasApk)
  const res = await kernel.exec('/bin/sh', ['-c', script], {
    user: 'root',
    encoding: 'utf8',
    ...(hasApk && assets.busyboxSuidApk ? { input: assets.busyboxSuidApk } : {}),
  })
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim()
    log?.(`[init] guest init exited ${String(res.exitCode)}${detail ? `: ${detail}` : ''}`)
  }
}
