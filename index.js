/**
 * dsh-magpie-autostart — start Magpie together with DeepSeek Harness, and stop
 * it again when DSH goes away.
 *
 * Magpie serves the local model gateway that DSH providers such as
 * `http://127.0.0.1:3425/v1` point at. This bundle probes that address while
 * DSH boots and, when nothing answers, launches `magpie tray` detached so the
 * gateway is up before the first model request. When Magpie already runs
 * (login autostart, a manual launch, an earlier DSH boot) the probe succeeds
 * and nothing else happens.
 *
 * On shutdown the plugin stops the gateway it started itself, so DSH and Magpie
 * live and die together instead of leaving an orphan tray icon behind. Only what
 * DSH launched is touched by default: a Magpie the user started — or the login
 * autostart started — survives, because other agents on the machine may be
 * talking to it. `stopOnExit: always` opts into owning the gateway regardless
 * of who started it.
 *
 * The plugin never throws: a missing executable, a refused socket, or a failed
 * spawn is reported through the logger only, so a broken Magpie install can
 * never keep DSH from booting or from quitting.
 *
 * @module dsh-magpie-autostart
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import net from 'node:net'

/** Plugin name registered on the cordis context. */
export const name = 'magpie-autostart'

/** Defaults for every option; a cordis patch entry may override any of them. */
export const DEFAULTS = Object.freeze({
  /** Set false to keep the plugin mounted but idle. */
  enabled: true,
  /** Explicit executable path; empty means "discover" (see resolveExecutable). */
  executable: '',
  /** Arguments for the executable: tray mode serves the gateway without a window. */
  args: ['tray'],
  /** Gateway endpoint the probe dials (host:port, IPv6 brackets accepted). */
  address: '127.0.0.1:3425',
  /** Milliseconds allowed for the TCP connect attempt. */
  probeTimeoutMs: 800,
  /** Milliseconds to wait for the spawned gateway to listen; 0 does not wait. */
  readyTimeoutMs: 0,
  /**
   * What to stop when DSH exits: `started` (only the gateway this plugin
   * launched), `always` (whatever Magpie is serving, even one DSH did not
   * start), or `never` (leave Magpie running, the pre-0.2 behaviour).
   */
  stopOnExit: 'started',
  /**
   * Where Magpie records the gateway it serves. Empty means
   * $MAGPIE_STATE_FILE, then ~/.config/magpie/gateway.json.
   */
  stateFile: '',
  /** Milliseconds allowed for the spawned gateway to claim its state file. */
  ownTimeoutMs: 3000,
})

const PREFIX = '[magpie-autostart]'

/** Per-process shutdown bookkeeping, shared across plugin (re)mounts. */
const REGISTRY = Symbol.for('dsh-magpie-autostart.registry')

/** Candidate file names, per platform, when no explicit path is configured. */
const CANDIDATES = process.platform === 'win32'
  ? ['magpie.exe', 'magpie.com', 'magpie.cmd']
  : ['magpie']

/** Parse `host:port`, defaulting the host and tolerating IPv6 brackets. */
export function endpointOf(address) {
  const value = String(address ?? '').trim()
  const colon = value.lastIndexOf(':')
  if (colon < 0) return { host: '127.0.0.1', port: Number(value) }
  const rawHost = value.slice(0, colon).replace(/^\[|\]$/g, '')
  const host = rawHost === '' || rawHost === '::' || rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost
  return { host, port: Number(value.slice(colon + 1)) }
}

/** Resolve true when a TCP connection to the endpoint is accepted in time. */
export function probe(endpoint, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.connect({ host: endpoint.host, port: endpoint.port })
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Find the Magpie executable: configuration, then MAGPIE_EXE, then PATH.
 * @returns an absolute path, or undefined when nothing usable exists.
 */
export function resolveExecutable(configured, env = process.env, exists = existsSync) {
  const explicit = [configured, env.MAGPIE_EXE]
  for (const candidate of explicit) {
    const value = String(candidate ?? '').trim()
    if (value !== '' && exists(value)) return value
  }
  for (const directory of String(env.PATH ?? '').split(delimiter)) {
    if (directory.trim() === '') continue
    for (const file of CANDIDATES) {
      const candidate = join(directory.replace(/^"|"$/g, ''), file)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

/** Where Magpie records the gateway it serves. */
export function stateFileOf(configured, env = process.env, home = homedir()) {
  const explicit = String(configured ?? '').trim()
  if (explicit !== '') return explicit
  const fromEnv = String(env.MAGPIE_STATE_FILE ?? '').trim()
  if (fromEnv !== '') return fromEnv
  return join(home, '.config', 'magpie', 'gateway.json')
}

/** Read the gateway record Magpie writes while it serves; undefined when absent. */
export function parseGatewayState(text) {
  let data
  try {
    data = JSON.parse(String(text ?? ''))
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const pid = Number(data.pid)
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  return {
    pid,
    addr: typeof data.addr === 'string' ? data.addr : '',
    serves: typeof data.serves === 'string' ? data.serves : '',
  }
}

/** Read and parse the gateway record; undefined when the file is missing or stale. */
export function readGatewayState(file, read = readFileSync) {
  try {
    return parseGatewayState(read(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Which pid, if any, may be stopped on shutdown.
 * `started` refuses a gateway that is no longer the one this plugin launched.
 */
export function pickStopTarget({ mode, ownedPid, currentPid }) {
  if (mode === 'never') return undefined
  if (mode === 'always') return currentPid
  if (ownedPid === undefined) return undefined
  if (currentPid === undefined) return ownedPid
  return currentPid === ownedPid ? ownedPid : undefined
}

/** True when the pid still belongs to a Magpie process (guards against pid reuse). */
export function isMagpiePid(pid, run = spawnSync) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return false
  try {
    const result = process.platform === 'win32'
      ? run('tasklist', ['/FI', 'PID eq ' + value, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      : run('ps', ['-p', String(value), '-o', 'comm='], { encoding: 'utf8', timeout: 5000 })
    return String(result?.stdout ?? '').toLowerCase().includes('magpie')
  } catch {
    return false
  }
}

/** Stop one process; synchronous on purpose, it runs inside `process.exit`. */
export function stopPid(pid, run = spawnSync) {
  const value = Number(pid)
  try {
    if (process.platform === 'win32') {
      const result = run('taskkill', ['/PID', String(value), '/T', '/F'], { windowsHide: true, timeout: 5000 })
      return result?.status === 0
    }
    process.kill(value, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll the endpoint until it listens or the budget runs out. */
export async function waitForReady(endpoint, budgetMs, stepMs = 200) {
  const deadline = Date.now() + budgetMs
  do {
    if (await probe(endpoint, Math.min(stepMs, Math.max(1, deadline - Date.now())))) return true
    await sleep(stepMs)
  } while (Date.now() < deadline)
  return false
}

/**
 * Wait for Magpie to record a gateway pid that differs from the one seen before
 * the spawn. That pid — not necessarily the pid we spawned — is the process the
 * plugin then owns.
 */
export async function detectOwnership(stateFile, beforePid, budgetMs, read = readGatewayState) {
  const deadline = Date.now() + Math.max(0, Number(budgetMs) || 0)
  do {
    const current = read(stateFile)
    if (current !== undefined && current.pid !== beforePid) return current.pid
    await sleep(100)
  } while (Date.now() < deadline)
  return undefined
}

/** Use the cordis logger when the host provides one, else the console. */
function loggerOf(ctx) {
  try {
    const logger = ctx?.logger
    if (typeof logger === 'function') return logger('magpie-autostart')
    if (logger && typeof logger.info === 'function') return logger
  } catch { /* fall through to console */ }
  return undefined
}

function makeLog(scope) {
  return (level, message) => {
    try {
      if (scope && typeof scope[level] === 'function') return scope[level](PREFIX + ' ' + message)
    } catch { /* fall through to console */ }
    const line = PREFIX + ' ' + message
    if (level === 'error' || level === 'warn') console.warn(line)
    else console.log(line)
  }
}

function registryOf() {
  if (process[REGISTRY] === undefined) process[REGISTRY] = { records: new Map(), installed: false }
  return process[REGISTRY]
}

/** Stop the gateway a record stands for, after re-checking who serves it now. */
export function stopRecord(record, deps = {}) {
  if (record === undefined || record === null) return false
  const read = deps.read ?? readGatewayState
  const nameOf = deps.isMagpiePid ?? isMagpiePid
  const kill = deps.stopPid ?? stopPid
  const current = read(record.stateFile)
  const target = pickStopTarget({ mode: record.mode, ownedPid: record.ownedPid, currentPid: current?.pid })
  if (target === undefined) return false
  if (!nameOf(target)) return false
  return kill(target)
}

/** Register the record and the single process-wide exit hook that stops it. */
function armShutdown(record) {
  const registry = registryOf()
  registry.records.set(name, record)
  if (registry.installed) return
  registry.installed = true
  process.once('exit', () => {
    for (const entry of registry.records.values()) {
      try {
        stopRecord(entry)
      } catch { /* an exit hook may not throw */ }
    }
  })
}

/**
 * Start Magpie when the gateway is not already listening, and arm the shutdown
 * that stops it again when DSH exits.
 * @param ctx - cordis context of the DSH profile.
 * @param config - DEFAULTS overrides from the cordis patch entry.
 */
export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const log = makeLog(loggerOf(ctx))

  if (options.enabled === false) {
    log('info', 'disabled by config')
    return
  }

  const stateFile = stateFileOf(options.stateFile)
  const requested = String(options.stopOnExit ?? 'started')
  if (requested !== 'started' && requested !== 'always' && requested !== 'never') {
    log('warn', 'unknown stopOnExit "' + requested + '", treating it as "started"')
  }
  const stopMode = requested === 'always' || requested === 'never' ? requested : 'started'
  const registry = registryOf()
  const previous = registry.records.get(name)

  void (async () => {
    const endpoint = endpointOf(options.address)
    const where = endpoint.host + ':' + endpoint.port
    const before = readGatewayState(stateFile)

    // A remount (plugin reload) inherits the ownership of the gateway it launched.
    let ownedPid = previous !== undefined && before !== undefined && previous.ownedPid === before.pid
      ? previous.ownedPid
      : undefined

    if (stopMode === 'always' || (stopMode === 'started' && ownedPid !== undefined)) {
      armShutdown({ mode: stopMode, stateFile, ownedPid })
    }

    if (await probe(endpoint, options.probeTimeoutMs)) {
      log('info', 'gateway already listening on ' + where + ', not starting another')
      if (stopMode === 'always') log('info', 'stopOnExit=always: it will be stopped when DSH exits')
      return
    }

    const executable = resolveExecutable(options.executable)
    if (executable === undefined) {
      log('warn', 'magpie not found on PATH and no executable configured; gateway ' + where + ' stays down')
      return
    }

    const args = Array.isArray(options.args) ? options.args.map(String) : []
    let child
    try {
      child = spawn(executable, args, {
        cwd: dirname(executable),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (error) {
      log('warn', 'could not spawn ' + executable + ': ' + (error && error.message ? error.message : String(error)))
      return
    }
    child.on('error', (error) => {
      log('warn', 'spawn failed: ' + (error && error.message ? error.message : String(error)))
    })
    child.unref()
    log('info', 'started ' + executable + ' ' + args.join(' ') + ' (pid ' + child.pid + ') for gateway ' + where)

    if (Number(options.readyTimeoutMs) > 0) {
      const ready = await waitForReady(endpoint, Number(options.readyTimeoutMs))
      log(ready ? 'info' : 'warn', ready
        ? 'gateway on ' + where + ' is listening'
        : 'gateway on ' + where + ' is still not listening after ' + options.readyTimeoutMs + 'ms')
    }

    if (stopMode === 'never') return

    ownedPid = ownedPid ?? await detectOwnership(stateFile, before?.pid, options.ownTimeoutMs)
    if (ownedPid === undefined) {
      log('warn', 'magpie did not record a gateway pid in ' + stateFile + '; it will outlive DSH')
      return
    }
    if (stopMode === 'started') {
      armShutdown({ mode: stopMode, stateFile, ownedPid })
      log('info', 'gateway pid ' + ownedPid + ' is owned by DSH and will be stopped when DSH exits')
    }
  })().catch((error) => {
    log('warn', 'unexpected failure: ' + (error && error.message ? error.message : String(error)))
  })
}
