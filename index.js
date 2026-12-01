/**
 * dsh-magpie-autostart — start Magpie together with DeepSeek Harness.
 *
 * Magpie serves the local model gateway that DSH providers such as
 * `http://127.0.0.1:3425/v1` point at. This bundle probes that address while
 * DSH boots and, when nothing answers, launches `magpie tray` detached so the
 * gateway is up before the first model request. When Magpie already runs
 * (login autostart, a manual launch, an earlier DSH boot) the probe succeeds
 * and nothing else happens.
 *
 * The plugin never throws: a missing executable, a refused socket, or a failed
 * spawn is reported through the logger only, so a broken Magpie install can
 * never keep DSH from booting.
 *
 * @module dsh-magpie-autostart
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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
})

const PREFIX = '[magpie-autostart]'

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

/**
 * Start Magpie when the gateway is not already listening.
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

  void (async () => {
    const endpoint = endpointOf(options.address)
    const where = endpoint.host + ':' + endpoint.port

    if (await probe(endpoint, options.probeTimeoutMs)) {
      log('info', 'gateway already listening on ' + where + ', not starting another')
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
  })().catch((error) => {
    log('warn', 'unexpected failure: ' + (error && error.message ? error.message : String(error)))
  })
}
