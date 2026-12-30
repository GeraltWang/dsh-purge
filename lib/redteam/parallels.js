/**
 * macOS Parallels 虚拟机发现（红队环境适配用）。
 *
 * 目标：宿主机是 macOS、Kali 跑在 Parallels 里时，插件能自动认出正在运行的
 * Kali 虚拟机及其地址，而不要求用户手填 IP。
 *
 * 数据来源（按可靠性取并集）：
 *   1. `prlctl list -j -a`：Parallels 官方接口，含 running 状态与已配置 IP；
 *   2. `~/Parallels/*.pvm/config.pvs`：虚拟机名称、UUID、网卡 MAC；
 *   3. `/Library/Preferences/Parallels/parallels_dhcp_leases`：租约 IP；
 *   4. 对候选 IP 做一次 ICMP 探测，确认虚拟机当前可达。
 *
 * 只读取本机 Parallels 元数据，不做网段扫描；默认结果有 4 秒缓存，避免
 * 面板轮询反复拉起子进程。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir, platform as osPlatform } from 'node:os'
import { basename, join } from 'node:path'

const DEFAULT_LEASE_FILE = '/Library/Preferences/Parallels/parallels_dhcp_leases'
const DEFAULT_PRLCTL = '/Applications/Parallels Desktop.app/Contents/MacOS/prlctl'
const DEFAULT_HOSTS_FILE = '/etc/hosts'
const CACHE_TTL_MS = 4000
let sharedCache = { key: null, at: 0, value: null }

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function unescapeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function normalizeMac(value) {
  return String(value || '').replace(/[^0-9a-f]/gi, '').toLowerCase()
}

function formatMac(value) {
  const mac = normalizeMac(value)
  if (mac.length !== 12) return String(value || '')
  return mac.match(/.{2}/g).join(':')
}

function xmlTag(xml, tag) {
  const match = String(xml || '').match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return match ? unescapeXml(match[1].trim()) : ''
}

function defaultVmRoots() {
  const roots = []
  const add = (value) => {
    if (value && !roots.includes(value)) roots.push(value)
  }
  add(process.env.DSH_PARALLELS_VM_DIR)
  add(join(homedir(), 'Parallels'))
  add(join(homedir(), 'Documents', 'Parallels'))
  return roots
}

function listVmDirs(roots) {
  const dirs = []
  for (const root of roots || []) {
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/\.pvm$/i.test(entry.name)) continue
      const dir = join(root, entry.name)
      if (!dirs.includes(dir)) dirs.push(dir)
    }
  }
  return dirs
}

/** 解析一份 config.pvs，提取名称、UUID、网卡 MAC 与 Kali 线索。 */
export function parseParallelsVmConfig(xml, vmDir = '') {
  const text = String(xml || '')
  const name = xmlTag(text, 'VmName') || basename(String(vmDir || '')).replace(/\.pvm$/i, '')
  const uuid = xmlTag(text, 'VmUuid')
  const macs = []
  const adapters = text.matchAll(/<NetworkAdapter\b[^>]*>([\s\S]*?)<\/NetworkAdapter>/gi)
  for (const adapter of adapters) {
    for (const macMatch of adapter[1].matchAll(/<MAC>\s*([^<]+?)\s*<\/MAC>/gi)) {
      const normalized = normalizeMac(macMatch[1])
      if (normalized && !macs.includes(normalized)) macs.push(normalized)
    }
  }
  const description = xmlTag(text, 'VmDescription')
  const systemNames = Array.from(text.matchAll(/<SystemName>([^<]*)<\/SystemName>/gi))
    .map((m) => unescapeXml(m[1]))
  const base = basename(String(vmDir || '')).replace(/\.pvm$/i, '')
  const isKali = /kali/i.test(name)
    || /kali/i.test(base)
    || /kali/i.test(description)
    || systemNames.some((value) => /kali/i.test(value))
  return {
    dir: vmDir,
    name: name || base || '未命名虚拟机',
    uuid,
    macs,
    description,
    osType: xmlTag(text, 'OsType'),
    isKali,
  }
}

/** 解析 Parallels 共享网络的 DHCP 租约；第一列是到期时间（秒）。 */
export function parseParallelsLeases(text, nowMs = Date.now()) {
  const leases = []
  const re = /^\s*([0-9a-fA-F:.]+)\s*=\s*"([^"]*)"\s*$/gm
  let match
  while ((match = re.exec(String(text || ''))) !== null) {
    const ip = match[1]
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) continue
    const parts = match[2].split(',')
    const expiry = Number(parts[0])
    const duration = Number(parts[1])
    const expiresAt = Number.isFinite(expiry) && expiry > 0 ? expiry * 1000 : null
    leases.push({
      ip,
      mac: normalizeMac(parts[2]),
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      active: expiresAt === null ? true : expiresAt > nowMs,
    })
  }
  return leases
}

function isIpv4(value) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(value || ''))
}

function ipsOf(value, out = []) {
  if (!value) return out
  if (typeof value === 'string') {
    for (const token of value.split(/[\s,]+/)) {
      if (isIpv4(token) && !out.includes(token)) out.push(token)
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) ipsOf(item, out)
    return out
  }
  if (typeof value === 'object') {
    for (const key of ['ip_configured', 'ipConfigured', 'ip', 'ip_address', 'address']) {
      if (value[key] !== undefined) ipsOf(value[key], out)
    }
    if (value.networks !== undefined) ipsOf(value.networks, out)
  }
  return out
}

/**
 * 解析 `/etc/hosts` 中 Parallels 写入的共享网络条目。
 * Parallels 在虚拟网卡启用时把 guest 主机名登记为 `IP host #prl_hostonly shared`；
 * 租约文件被 Parallels 停更时，这一行仍可能指向当前地址。
 */
export function parseParallelsHosts(text) {
  const entries = []
  const re = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+(.+?)\s*$/gm
  let match
  while ((match = re.exec(String(text || ''))) !== null) {
    const ip = match[1]
    if (!isIpv4(ip)) continue
    const commentAt = match[2].indexOf('#')
    const names = (commentAt >= 0 ? match[2].slice(0, commentAt) : match[2])
      .split(/\s+/)
      .filter(Boolean)
    if (!names.some((name) => /kali/i.test(name))) continue
    entries.push({ ip, names, prlHostonly: /prl_hostonly/i.test(match[2]) })
  }
  return entries
}

/** 解析 `prlctl list -j -a` 的 JSON 输出；忽略命令前缀里的警告文本。 */
export function parsePrlctlList(output) {
  const text = String(output || '')
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let rows
  try {
    rows = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({
    uuid: String(row.uuid || row.UUID || '').toLowerCase(),
    name: String(row.name || row.Name || ''),
    status: String(row.status || row.state || '').toLowerCase(),
    ips: ipsOf([row.ip_configured, row.ip, row.ip_address, row.networks]),
  }))
}

function runCapture(run, command, args, timeout) {
  try {
    const out = run(command, args, {
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out === undefined || out === null ? null : String(out).trim()
  } catch {
    return null
  }
}

function defaultRun(command, args, options) {
  return execFileSync(command, args, options)
}

function readRuntimeVms(run, options) {
  if (options.prlctl === false) return []
  const bin = typeof options.prlctl === 'string' && options.prlctl
    ? options.prlctl
    : (process.env.PRLCTL_BIN || DEFAULT_PRLCTL)
  if (!options.prlctl && !existsSync(bin)) return []
  const output = runCapture(run, bin, ['list', '-j', '-a'], options.prlctlTimeout || 1500)
  return output === null ? [] : parsePrlctlList(output)
}

function pingHost(run, ip, options) {
  if (options.skipPing === true) return null
  const timeout = options.pingTimeout || 1100
  const output = runCapture(run, 'ping', ['-c', '1', '-W', String(timeout), ip], timeout + 500)
  return output !== null
}

function emptyResult(supported, detail, nowMs) {
  return {
    supported,
    installed: false,
    vms: [],
    kaliVm: null,
    detail,
    checkedAt: new Date(nowMs).toISOString(),
  }
}

/** 清空进程内缓存（测试或用户显式刷新时使用）。 */
export function resetParallelsDiscoveryCache() {
  sharedCache = { key: null, at: 0, value: null }
}

/**
 * 发现 macOS Parallels 中正在运行的 Kali 虚拟机。
 * @param {object} [options] 测试/调用选项：platform, now, vmRoots, leaseFile, prlctl, skipPing, cache, force, run
 */
export function discoverParallelsKali(options = {}) {
  const platform = options.platform || osPlatform()
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
  if (platform !== 'darwin') {
    return emptyResult(false, 'Parallels 虚拟机发现仅支持 macOS 宿主机', nowMs)
  }

  const useCache = options.cache !== false
    && options.force !== true
    && !options.vmRoots
    && !options.leaseFile
    && !options.run
  const roots = options.vmRoots || defaultVmRoots()
  const leaseFile = options.leaseFile === undefined ? DEFAULT_LEASE_FILE : options.leaseFile
  const cacheKey = [homedir(), roots.join('|'), leaseFile || ''].join('\n')
  if (useCache && sharedCache.value && sharedCache.key === cacheKey
    && nowMs - sharedCache.at < CACHE_TTL_MS) {
    return sharedCache.value
  }

  const run = options.run || defaultRun
  const vmDirs = listVmDirs(roots)
  if (vmDirs.length === 0) {
    const result = emptyResult(true, '未找到 Parallels 虚拟机（~/Parallels/*.pvm）', nowMs)
    if (useCache) sharedCache = { key: cacheKey, at: nowMs, value: result }
    return result
  }

  const configs = vmDirs
    .map((dir) => {
      const xml = readText(join(dir, 'config.pvs'))
      return xml === null ? null : parseParallelsVmConfig(xml, dir)
    })
    .filter(Boolean)
  const leaseText = leaseFile ? readText(leaseFile) : null
  const leases = leaseText === null ? [] : parseParallelsLeases(leaseText, nowMs)
  const hostsFile = options.hostsFile === undefined ? DEFAULT_HOSTS_FILE : options.hostsFile
  const hostsEntries = hostsFile ? parseParallelsHosts(readText(hostsFile)) : []
  const runtimeVms = readRuntimeVms(run, options)

  const vms = configs.map((vm) => {
    const runtime = runtimeVms.find((entry) =>
      (entry.uuid && vm.uuid && entry.uuid === vm.uuid.toLowerCase())
      || (entry.name && entry.name === vm.name))
    const candidates = []
    const addCandidate = (ip, source) => {
      if (!isIpv4(ip) || candidates.some((item) => item.ip === ip)) return
      candidates.push({ ip, source })
    }
    if (runtime) for (const ip of runtime.ips) addCandidate(ip, 'prlctl')
    for (const lease of leases) {
      if (vm.macs.includes(lease.mac)) addCandidate(lease.ip, lease.active ? 'lease' : 'stale-lease')
    }
    if (vm.isKali) {
      for (const entry of hostsEntries) {
        if (entry.names.some((name) => /^kali(?:-|$)/i.test(name) || /^kali\./i.test(name))) {
          addCandidate(entry.ip, 'hosts')
        }
      }
    }

    for (const candidate of candidates) {
      candidate.reachable = pingHost(run, candidate.ip, options)
    }
    const confirmedByPing = candidates.some((item) => item.reachable === true)
    const runtimeStatus = runtime && runtime.status ? runtime.status : ''
    let state = 'stopped'
    if (runtimeStatus && runtimeStatus !== 'running') state = runtimeStatus
    else if (runtimeStatus === 'running' || confirmedByPing) state = 'running'
    else if (candidates.length > 0) state = 'lease-active'
    else if (existsSync(join(vm.dir, 'vm.lock'))) state = 'unconfirmed'
    const reachable = candidates.find((item) => item.reachable === true) || null
    const chosen = reachable || candidates[0] || null
    // state=unconfirmed 时即使手上有候选地址（过期租约/hosts）也不算确认可达：
    // 这些地址只用于继续探测，不能让 confirmed=true 骗过后面的 SSH 步骤。
    const confirmed = state === 'running' && (runtimeStatus === 'running' || confirmedByPing)
    return {
      name: vm.name,
      uuid: vm.uuid,
      isKali: vm.isKali,
      osType: vm.osType,
      macs: vm.macs.map(formatMac),
      ip: chosen ? chosen.ip : null,
      ips: candidates.map((item) => ({ ip: item.ip, source: item.source, reachable: item.reachable })),
      source: chosen ? chosen.source : null,
      state,
      running: state === 'running',
      confirmed,
      runtimeStatus: runtimeStatus || null,
    }
  })

  const activeKali = vms
    .filter((vm) => vm.isKali && (vm.running || vm.state === 'lease-active'))
    .sort((a, b) => Number(b.running) - Number(a.running))[0] || null
  const anyKali = vms.some((vm) => vm.isKali)
  let detail
  if (activeKali && activeKali.running) {
    detail = `已发现运行中的 Parallels Kali 虚拟机「${activeKali.name}」`
      + (activeKali.ip ? `（${activeKali.ip}）` : '（未解析到 IP）')
  } else if (activeKali) {
    detail = `发现 Parallels Kali 虚拟机「${activeKali.name}」`
      + (activeKali.ip ? `（${activeKali.ip}）` : '')
      + '，但尚未确认当前可达'
  } else if (anyKali) {
    detail = '找到 Kali 虚拟机，但当前未运行或未取得 DHCP 租约/地址'
  } else {
    detail = '找到 Parallels 虚拟机，但没有 Kali（按名称/配置中的 kali 线索识别）'
  }

  const result = {
    supported: true,
    installed: true,
    vms,
    kaliVm: activeKali,
    detail,
    checkedAt: new Date(nowMs).toISOString(),
  }
  if (useCache) sharedCache = { key: cacheKey, at: nowMs, value: result }
  return result
}

export default {
  discoverParallelsKali,
  resetParallelsDiscoveryCache,
  parseParallelsVmConfig,
  parseParallelsLeases,
  parsePrlctlList,
}
