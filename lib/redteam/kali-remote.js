/**
 * Parallels Kali 远程工具桥。
 *
 * 当 Kali 虚拟机运行且 SSH 可用时：
 *   1. 通过 SSH 探测虚拟机内已安装的红队工具；
 *   2. 在宿主机生成同名可执行包装器（本机程序，SSH 到 Kali 执行真实工具）；
 *   3. 供 platform-config 把“虚拟机优先”的环境暴露给 preflight / 面板 / PATH。
 *
 * 包装器使用 BatchMode=yes，不会弹密码；未配置免密登录时自动回退本机工具。
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'

const PROBE_CACHE_TTL_MS = 8000
const SHIM_MARKER = 'dsh-purge-kali-shim'
let probeCache = { key: null, at: 0, value: null }
let appliedShimDir = null

function defaultRun(command, args, options) {
  return execFileSync(command, args, options)
}

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function probeScript(catalog) {
  const specs = []
  for (const tool of catalog || []) {
    const names = (tool.names || [])
      .map((name) => String(name))
      .filter((name) => !/\.exe$/i.test(name))
    if (names.length === 0) continue
    specs.push([tool.id, tool.rejectPython ? '1' : '0', names.join(' ')].join('|'))
  }
  return `PATH="$HOME/go/bin:$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
export PATH
while IFS='|' read -r id reject names; do
  [ -z "$id" ] && continue
  for n in $names; do
    p=$(command -v "$n" 2>/dev/null) || continue
    [ -n "$p" ] || continue
    if [ "$reject" = "1" ]; then
      first=$(head -n 1 "$p" 2>/dev/null || true)
      case "$first" in
        *python*|*Python*) continue ;;
      esac
    fi
    printf '%s|%s|%s\\n' "$id" "$n" "$p"
    break
  done
done <<'DSH_KALI_TOOLS'
${specs.join('\n')}
DSH_KALI_TOOLS
if command -v impacket-secretsdump >/dev/null 2>&1; then
  for p in /usr/bin/impacket-* /usr/local/bin/impacket-*; do
    [ -x "$p" ] || continue
    n=\${p##*/}
    printf '%s|%s|%s\\n' "$n" "$n" "$p"
  done
fi
`
}

export function parseToolProbeOutput(output) {
  const found = {}
  for (const line of String(output || '').split(/\r?\n/)) {
    const parts = line.trim().split('|')
    if (parts.length < 3) continue
    const id = parts[0].trim()
    const name = parts[1].trim()
    const path = parts.slice(2).join('|').trim()
    if (!/^[a-z0-9_-]+$/i.test(id) || !path.startsWith('/')) continue
    if (found[id] === undefined) found[id] = { id, name, path }
  }
  return found
}

function shortError(error) {
  const raw = String((error && (error.stderr || error.message)) || error || 'SSH 探测失败')
  const line = raw.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || 'SSH 探测失败'
  return line.slice(0, 240)
}

export function resetKaliRemoteCache() {
  probeCache = { key: null, at: 0, value: null }
}

/**
 * 通过 SSH 探测 Kali 内工具。
 * @param {object} options ip / catalog / sshTarget / sshTargets / timeout / cache / force / run
 */
export function probeKaliTools(options = {}) {
  const ip = String(options.ip || '').trim()
  const catalog = Array.isArray(options.catalog) ? options.catalog : []
  if (!ip) {
    return { ok: false, ip, target: null, found: {}, count: 0, extraIds: [], error: '虚拟机没有可用 IP' }
  }
  const sshTargets = []
  const addTarget = (target) => {
    const value = String(target || '').trim()
    if (value && !sshTargets.includes(value)) sshTargets.push(value)
  }
  addTarget(options.sshTarget)
  if (Array.isArray(options.sshTargets)) for (const target of options.sshTargets) addTarget(target)
  addTarget(ip)
  addTarget('kali@' + ip)

  const cacheable = options.cache !== false && options.force !== true && !options.run
  const signature = catalog.map((tool) => `${tool.id}:${(tool.names || []).join(',')}`).join(';')
  const cacheKey = [ip, sshTargets.join(','), signature].join('\n')
  const now = Date.now()
  if (cacheable && probeCache.value && probeCache.key === cacheKey
    && now - probeCache.at < PROBE_CACHE_TTL_MS) {
    return probeCache.value
  }

  const run = options.run || defaultRun
  const script = probeScript(catalog)
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 4500
  let lastError = null
  for (const target of sshTargets) {
    try {
      const stdout = run('ssh', [
        '-T',
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=3',
        '-o', 'StrictHostKeyChecking=accept-new',
        target,
        'sh',
        '-s',
      ], {
        input: script,
        timeout,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const found = parseToolProbeOutput(stdout)
      const catalogIds = new Set(catalog.map((tool) => tool.id))
      const extraIds = Object.keys(found).filter((id) => !catalogIds.has(id))
      const result = {
        ok: true,
        ip,
        target,
        found,
        count: Object.keys(found).filter((id) => catalogIds.has(id)).length,
        extraIds,
        error: null,
      }
      if (cacheable) probeCache = { key: cacheKey, at: now, value: result }
      return result
    } catch (error) {
      lastError = shortError(error)
    }
  }
  const result = {
    ok: false,
    ip,
    target: null,
    found: {},
    count: 0,
    extraIds: [],
    error: lastError || 'SSH 探测失败',
  }
  if (cacheable) probeCache = { key: cacheKey, at: now, value: result }
  return result
}

function shimContent(id, target, remotePath) {
  const quotedTool = shellQuote(remotePath)
  const quotedTarget = shellQuote(target)
  return `#!/bin/sh
# ${SHIM_MARKER}: ${id}
# Generated by dsh-purge. Runs the real tool inside the active Parallels Kali VM.
quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\\\\\''/g")"
}
cmd="exec ${quotedTool}"
for arg in "$@"; do
  cmd="$cmd $(quote "$arg")"
done
exec ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o StrictHostKeyChecking=accept-new ${quotedTarget} "$cmd"
`
}

/** 把 Kali 内可用工具写成宿主机可执行包装器，清理过期的插件生成文件。 */
export function writeKaliShims(dir, target, found) {
  const shimDir = String(dir || '').trim()
  if (!shimDir) throw new Error('缺少 Kali shim 目录')
  const sshTarget = String(target || '').trim()
  if (!sshTarget) throw new Error('缺少 Kali SSH target')
  mkdirSync(shimDir, { recursive: true })
  const wanted = new Set()
  const written = {}
  for (const tool of Object.values(found || {})) {
    if (!tool || !tool.id || !tool.path) continue
    const safeId = String(tool.id).replace(/[^A-Za-z0-9_.-]/g, '_')
    const file = join(shimDir, safeId)
    const content = shimContent(safeId, sshTarget, tool.path)
    let current = null
    try { current = readFileSync(file, 'utf8') } catch { /* missing */ }
    if (current !== content) writeFileSync(file, content, { encoding: 'utf8', mode: 0o755 })
    try { chmodSync(file, 0o755) } catch { /* best effort */ }
    wanted.add(safeId)
    written[safeId] = file
  }
  let entries = []
  try { entries = readdirSync(shimDir, { withFileTypes: true }) } catch { entries = [] }
  for (const entry of entries) {
    if (!entry.isFile() || wanted.has(entry.name)) continue
    const stale = join(shimDir, entry.name)
    try {
      if (readFileSync(stale, 'utf8').includes(SHIM_MARKER)) unlinkSync(stale)
    } catch { /* ignore unreadable/foreign file */ }
  }
  return written
}

/**
 * 只在当前 DSH 宿主进程里把 Kali shim 目录放到 PATH 最前面；传 null 撤销。
 * 不改用户 shell 配置，也不影响 DSH 以外的终端。
 */
export function applyPreferredShimPath(dir) {
  const wanted = dir ? String(dir) : null
  const parts = String(process.env.PATH || '').split(delimiter).filter(Boolean)
  if (appliedShimDir) {
    const at = parts.indexOf(appliedShimDir)
    if (at >= 0) parts.splice(at, 1)
  }
  if (wanted) {
    const at = parts.indexOf(wanted)
    if (at >= 0) parts.splice(at, 1)
    parts.unshift(wanted)
  }
  process.env.PATH = parts.join(delimiter)
  appliedShimDir = wanted
  return appliedShimDir
}

export function resetPreferredShimPath() {
  return applyPreferredShimPath(null)
}

export function currentPreferredShimPath() {
  return appliedShimDir
}

export default {
  probeKaliTools,
  writeKaliShims,
  applyPreferredShimPath,
  resetPreferredShimPath,
  currentPreferredShimPath,
  resetKaliRemoteCache,
  parseToolProbeOutput,
  shellQuote,
}
