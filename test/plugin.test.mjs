import assert from 'node:assert/strict'
import net from 'node:net'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import {
  apply,
  detectOwnership,
  endpointOf,
  isMagpiePid,
  parseGatewayState,
  pickStopTarget,
  probe,
  resolveExecutable,
  stateFileOf,
  stopRecord,
} from '../index.js'

const slashes = (value) => String(value).replace(/\\/g, '/')

test('endpointOf parses host:port forms', () => {
  assert.deepEqual(endpointOf('127.0.0.1:3425'), { host: '127.0.0.1', port: 3425 })
  assert.deepEqual(endpointOf('[::]:3425'), { host: '127.0.0.1', port: 3425 })
  assert.deepEqual(endpointOf('0.0.0.0:8080'), { host: '127.0.0.1', port: 8080 })
  assert.deepEqual(endpointOf('localhost:9000'), { host: 'localhost', port: 9000 })
  assert.deepEqual(endpointOf('3425'), { host: '127.0.0.1', port: 3425 })
})

test('probe sees a listening socket and rejects a closed port', async () => {
  const server = net.createServer(() => {})
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  assert.equal(await probe({ host: '127.0.0.1', port }, 800), true)
  await new Promise((done) => server.close(done))
  assert.equal(await probe({ host: '127.0.0.1', port }, 400), false)
})

test('resolveExecutable prefers configuration, then MAGPIE_EXE, then PATH', () => {
  const bin = join('..', 'bin')
  const exists = (path) => {
    const value = slashes(path)
    return value === 'C:/tools/magpie-abs.exe' || value.startsWith(slashes(bin) + '/magpie')
  }
  assert.equal(resolveExecutable('C:/tools/magpie-abs.exe', { PATH: '' }, exists), 'C:/tools/magpie-abs.exe')
  assert.equal(
    resolveExecutable('', { MAGPIE_EXE: 'C:/tools/magpie-abs.exe', PATH: '' }, exists),
    'C:/tools/magpie-abs.exe',
  )
  const found = resolveExecutable('', { PATH: [join('..', 'none'), bin].join(delimiter) }, exists)
  assert.equal(found === undefined, false)
  assert.equal(slashes(found).startsWith(slashes(bin) + '/magpie'), true)
  assert.equal(resolveExecutable('', { PATH: join('..', 'none') }, exists), undefined)
})

test('stateFileOf prefers the option, then MAGPIE_STATE_FILE, then the home default', () => {
  const home = join('..', 'home')
  assert.equal(stateFileOf('C:/state.json', {}, home), 'C:/state.json')
  assert.equal(stateFileOf('', { MAGPIE_STATE_FILE: 'C:/env.json' }, home), 'C:/env.json')
  assert.equal(slashes(stateFileOf('', {}, home)).endsWith('/home/.config/magpie/gateway.json'), true)
})

test('parseGatewayState reads the pid and tolerates junk', () => {
  const state = parseGatewayState('{"addr":"[::]:3425","pid":4242,"serves":"tray"}')
  assert.deepEqual(state, { pid: 4242, addr: '[::]:3425', serves: 'tray' })
  assert.equal(parseGatewayState('not json'), undefined)
  assert.equal(parseGatewayState('{"pid":"x"}'), undefined)
  assert.equal(parseGatewayState('{"pid":0}'), undefined)
  assert.equal(parseGatewayState(null), undefined)
})

test('pickStopTarget follows the ownership rule', () => {
  assert.equal(pickStopTarget({ mode: 'never', ownedPid: 11, currentPid: 11 }), undefined)
  assert.equal(pickStopTarget({ mode: 'always', ownedPid: undefined, currentPid: 99 }), 99)
  assert.equal(pickStopTarget({ mode: 'always', ownedPid: undefined, currentPid: undefined }), undefined)
  assert.equal(pickStopTarget({ mode: 'started', ownedPid: 11, currentPid: 11 }), 11)
  assert.equal(pickStopTarget({ mode: 'started', ownedPid: 11, currentPid: 99 }), undefined)
  assert.equal(pickStopTarget({ mode: 'started', ownedPid: 11, currentPid: undefined }), 11)
  assert.equal(pickStopTarget({ mode: 'started', ownedPid: undefined, currentPid: 99 }), undefined)
})

test('stopRecord stops only a live magpie pid', () => {
  const calls = []
  const deps = {
    read: () => ({ pid: 4242 }),
    isMagpiePid: (pid) => pid === 4242,
    stopPid: (pid) => { calls.push(pid); return true },
  }
  assert.equal(stopRecord({ mode: 'always', stateFile: 's', ownedPid: undefined }, deps), true)
  assert.deepEqual(calls, [4242])
  assert.equal(stopRecord({ mode: 'started', stateFile: 's', ownedPid: 7 }, deps), false)
  assert.equal(stopRecord({ mode: 'never', stateFile: 's', ownedPid: 4242 }, deps), false)
  assert.deepEqual(calls, [4242])
  const notMagpie = { ...deps, isMagpiePid: () => false }
  assert.equal(stopRecord({ mode: 'always', stateFile: 's' }, notMagpie), false)
  assert.deepEqual(calls, [4242])
})

test('detectOwnership waits for a pid that differs from the previous one', async () => {
  const sequence = [undefined, { pid: 7 }, { pid: 7 }, { pid: 9 }]
  let index = 0
  const read = () => sequence[Math.min(index++, sequence.length - 1)]
  assert.equal(await detectOwnership('s', 7, 1000, read), 9)
  assert.equal(await detectOwnership('s', 9, 0, () => ({ pid: 9 })), undefined)
})

test('isMagpiePid only accepts a magpie process name', () => {
  const magpie = { stdout: '"magpie.exe","4242","Console","1","177,772 K"', status: 0 }
  assert.equal(isMagpiePid(4242, () => magpie), true)
  assert.equal(isMagpiePid(4242, () => ({ stdout: '"chrome.exe","4242"', status: 0 })), false)
  assert.equal(isMagpiePid(4242, () => { throw new Error('no tasklist') }), false)
  assert.equal(isMagpiePid(0, () => magpie), false)
})

test('apply stays inert and never throws', async () => {
  const { PATH, MAGPIE_EXE } = process.env
  process.env.PATH = ''
  delete process.env.MAGPIE_EXE
  try {
    apply({}, { enabled: false, stopOnExit: 'never', address: '127.0.0.1:1' })
    apply({}, { stopOnExit: 'never', executable: 'C:/definitely/missing/magpie.exe', address: '127.0.0.1:2', probeTimeoutMs: 50 })
    await new Promise((done) => setTimeout(done, 250))
  } finally {
    process.env.PATH = PATH
    if (MAGPIE_EXE !== undefined) process.env.MAGPIE_EXE = MAGPIE_EXE
  }
})
