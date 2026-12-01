import assert from 'node:assert/strict'
import net from 'node:net'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { apply, endpointOf, probe, resolveExecutable } from '../index.js'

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

test('apply stays inert and never throws', async () => {
  const { PATH, MAGPIE_EXE } = process.env
  process.env.PATH = ''
  delete process.env.MAGPIE_EXE
  try {
    apply({}, { enabled: false, address: '127.0.0.1:1' })
    apply({}, { executable: 'C:/definitely/missing/magpie.exe', address: '127.0.0.1:2', probeTimeoutMs: 50 })
    await new Promise((done) => setTimeout(done, 250))
  } finally {
    process.env.PATH = PATH
    if (MAGPIE_EXE !== undefined) process.env.MAGPIE_EXE = MAGPIE_EXE
  }
})