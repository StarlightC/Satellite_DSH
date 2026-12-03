import test from 'node:test'
import assert from 'node:assert/strict'

import { registerAndroidExecutionTools } from '../lib/android/lib/execution/tools.js'
import { resolveExecutionConfig } from '../lib/android/index.js'
import { createDelegatedApprovalBroker } from '../lib/delegated-approval.js'

const ROOT = '/project'
const APP = 'com.example.app'
const EMULATOR = 'emulator-5554'
const PHYSICAL = 'R58M12345'
const APPLE_FILES = {
  '/System/Library/CoreServices/SystemVersion.plist': 1,
  '/usr/bin/sw_vers': 1,
}
const DEVICES_L = [
  'List of devices attached',
  `${EMULATOR}          device product:sdk_gphone64 model:sdk_gphone64 device:emu64 transport_id:1`,
  `${PHYSICAL}          device product:physical model:Pixel device:device transport_id:2`,
  '',
].join('\n')
const GETPROP_BY_SERIAL = {
  [EMULATOR]: [
    `[ro.boot.serialno]: [${EMULATOR}]`,
    `[ro.serialno]: [${EMULATOR}]`,
    '[ro.build.fingerprint]: [google/sdk_gphone64/emu64:14/UP1A/1234:userdebug/test-keys]',
    '',
  ].join('\n'),
  [PHYSICAL]: [
    `[ro.boot.serialno]: [${PHYSICAL}]`,
    `[ro.serialno]: [${PHYSICAL}]`,
    '[ro.build.fingerprint]: [google/physical/device:14/UP1A/1:user/release-keys]',
    '',
  ].join('\n'),
}
const ROOT_SESSION = { header: { id: 'root-session' } }

function fakeFs(dirs = [ROOT]) {
  const files = { ...APPLE_FILES }
  const directories = new Set(dirs)
  return {
    files,
    async resolve(path, options = {}) {
      const base = options.cwd ?? ROOT
      return { targetKey: path.startsWith('/') ? path : `${base}/${path}` }
    },
    async stat(target) {
      if (directories.has(target.targetKey)) return { type: 'directory' }
      if (!(target.targetKey in files)) return undefined
      const value = files[target.targetKey]
      return {
        type: 'file',
        size: typeof value === 'number' ? value : Buffer.byteLength(String(value)),
      }
    },
    async listDir() { return [] },
    processPath: (target) => target.targetKey,
    processPathFromHostPath: (hostPath) => hostPath,
    async writeText(target, content) { files[target.targetKey] = content; return { ok: true } },
    async readBytes(target) {
      const value = files[target.targetKey]
      return value === undefined || typeof value === 'number' ? Buffer.from('fixture') : Buffer.from(value)
    },
  }
}

/**
 * 复用行为的最小真实工具路径：注册真实工具，只伪造宿主服务。
 * `overrideOf` 让会话策略可切换，`request` 记录每一次真正发出的批准。
 */
function harness({ policy = 'ask', decisions = [], consumerOf = () => undefined, dirs = [ROOT] } = {}) {
  const calls = { spawn: [], approvals: [] }
  const state = { policy, devicesOut: DEVICES_L }
  const fs = fakeFs(dirs)
  const listeners = []
  const services = {
    fs,
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    sessions: { get: (id) => id === 'root-session' ? ROOT_SESSION : undefined },
    approval: {
      config: { policy: 'ask' },
      overrideOf: () => state.policy,
      async request(request) {
        calls.approvals.push(request)
        if (state.policy === 'never') return 'rejected'
        return decisions.shift() ?? 'allowed-once'
      },
    },
    sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
    subprocess: {
      async terminalEnvironment() { return { platform: 'posix' } },
      async resolveExecutable(command) { return command },
      spawn(spec) {
        calls.spawn.push(spec)
        const argv = spec.argv
        let text = ''
        if (argv.includes('devices')) text = state.devicesOut
        else if (argv.includes('getprop')) {
          const index = argv.indexOf('-s')
          text = GETPROP_BY_SERIAL[index >= 0 ? argv[index + 1] : undefined] ?? ''
        } else if (argv.includes('pull')) {
          const destination = argv[argv.length - 1]
          fs.files[destination.startsWith('/') ? destination : `${ROOT}/${destination}`] = Buffer.alloc(32, 1)
        }
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, async waitForExit() { return true },
          collected: {
            stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
          },
        }
      },
    },
  }
  const tools = {}
  const ctx = {
    get: (name) => services[name],
    on: (name, listener) => {
      const entry = { name, listener }
      listeners.push(entry)
      return () => {
        const index = listeners.indexOf(entry)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    tools: { register: (tool) => { tools[tool.name] = tool; return () => {} } },
    effect: () => () => {},
  }
  registerAndroidExecutionTools(ctx, () => resolveExecutionConfig({
    execution: { enabled: true, adbPath: '/usr/bin/adb' },
  }), consumerOf)
  const exec = {
    agent: { id: 'root-session', session: { header: { id: 'root-session', cwd: ROOT } } },
    callId: 'call-1',
    signal: new AbortController().signal,
  }
  return { calls, state, tools, exec, services, listeners, fs }
}

const run = (h, tool, args, exec = h.exec) => h.tools[`satellite_android_${tool}`].execute(args, exec)

const journeyArgs = (serial, observationId) => ({
  serial,
  observationId,
  applicationId: APP,
  steps: [{ action: 'tap', x: 10, y: 20 }],
})

test('同一根会话同一设备同一动作复用 grant，只批准一次', async () => {
  const h = harness()
  const root = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(root.status, 'succeeded', JSON.stringify(root))
  assert.equal(h.calls.approvals.length, 1)
  assert.match(h.calls.approvals[0].reason, /will not ask again/)

  const first = await run(h, 'journey', journeyArgs(EMULATOR, root.observationId))
  assert.equal(first.status, 'succeeded', JSON.stringify(first))
  assert.equal(h.calls.approvals.length, 2)
  assert.match(h.calls.approvals[1].reason, /verified target: emulator-5554/i)
  assert.match(h.calls.approvals[1].reason, /will not ask again/)

  const second = await run(h, 'journey', journeyArgs(EMULATOR, root.observationId))
  assert.equal(second.status, 'succeeded', JSON.stringify(second))
  assert.equal(h.calls.approvals.length, 2, '命中会话 grant 后不得再次向宿主请求批准')
  assert.equal(h.calls.spawn.filter((spec) => spec.argv.includes('input')).length, 2)
})

test('换设备 serial 后重新询问', async () => {
  const h = harness()
  const emulator = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(emulator.status, 'succeeded', JSON.stringify(emulator))
  const physical = await run(h, 'device', { action: 'discover', serial: PHYSICAL })
  assert.equal(physical.status, 'succeeded', JSON.stringify(physical))
  // 显式 serial 进入键：A 的 discover 许可不覆盖 B。
  assert.equal(h.calls.approvals.length, 2)
  assert.match(h.calls.approvals[1].reason, /on this target/)

  const first = await run(h, 'journey', journeyArgs(EMULATOR, emulator.observationId))
  assert.equal(first.status, 'succeeded', JSON.stringify(first))
  const second = await run(h, 'journey', journeyArgs(PHYSICAL, physical.observationId))
  assert.equal(second.status, 'succeeded', JSON.stringify(second))
  assert.equal(h.calls.approvals.length, 4, '换 serial 必须重新询问')
  assert.match(h.calls.approvals[3].reason, new RegExp(PHYSICAL))
})

test('同一设备换动作类型后重新询问', async () => {
  const h = harness()
  const discovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  const journey = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(journey.status, 'succeeded', JSON.stringify(journey))
  assert.equal(h.calls.approvals.length, 2)

  const launch = await run(h, 'device', {
    action: 'launch', serial: EMULATOR, observationId: discovered.observationId, applicationId: APP,
  })
  assert.equal(launch.status, 'succeeded', JSON.stringify(launch))
  assert.equal(h.calls.approvals.length, 3, '换动作类型必须重新询问')
})

test('拒绝不缓存：同一动作下一次仍会重新询问', async () => {
  const h = harness({ decisions: ['allowed-once', 'rejected', 'allowed-once'] })
  const discovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(discovered.status, 'succeeded', JSON.stringify(discovered))

  const denied = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(denied.status, 'blocked')
  assert.equal(denied.error.code, 'APPROVAL_REJECTED')
  assert.equal(h.calls.approvals.length, 2)

  const retried = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(retried.status, 'succeeded', JSON.stringify(retried))
  assert.equal(h.calls.approvals.length, 3, '被拒绝的批准不得写入 grant')
})

test('根会话策略切到 never 时旧 grant 失效，切回 ask 也要重新批准', async () => {
  const h = harness()
  const discovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  const first = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(first.status, 'succeeded', JSON.stringify(first))
  assert.equal(h.calls.approvals.length, 2)

  h.state.policy = 'never'
  const blocked = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.error.code, 'APPROVAL_REJECTED')
  assert.equal(h.calls.approvals.length, 3, 'never 时必须重新走批准而不是复用 grant')

  h.state.policy = 'ask'
  const again = await run(h, 'journey', journeyArgs(EMULATOR, discovered.observationId))
  assert.equal(again.status, 'succeeded', JSON.stringify(again))
  assert.equal(h.calls.approvals.length, 4, '失效的 grant 不得复活')
})

test('never 撤销整个根会话的 grant：A、B 都已授权，切回 ask 后 B 仍需重新询问', async () => {
  const h = harness()
  const emulator = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  const physical = await run(h, 'device', { action: 'discover', serial: PHYSICAL })
  const first = await run(h, 'journey', journeyArgs(EMULATOR, emulator.observationId))
  const second = await run(h, 'journey', journeyArgs(PHYSICAL, physical.observationId))
  assert.equal(first.status, 'succeeded', JSON.stringify(first))
  assert.equal(second.status, 'succeeded', JSON.stringify(second))
  assert.equal(h.calls.approvals.length, 4)

  h.state.policy = 'never'
  const blocked = await run(h, 'journey', journeyArgs(PHYSICAL, physical.observationId))
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.error.code, 'APPROVAL_REJECTED')
  assert.equal(h.calls.approvals.length, 5)

  h.state.policy = 'ask'
  const b = await run(h, 'journey', journeyArgs(PHYSICAL, physical.observationId))
  assert.equal(b.status, 'succeeded', JSON.stringify(b))
  assert.equal(h.calls.approvals.length, 6, 'B 的旧 grant 不得复活')
  // A 的 grant 必须与当前键一起失效：若只删除当前键，这里会复用而不是重新询问。
  const a = await run(h, 'journey', journeyArgs(EMULATOR, emulator.observationId))
  assert.equal(a.status, 'succeeded', JSON.stringify(a))
  assert.equal(h.calls.approvals.length, 7, 'never 必须撤销整个根会话的 grant，而不只当前键')
  assert.match(h.calls.approvals[6].reason, new RegExp(EMULATOR))
})

test('策略变化事件在可得时立即撤销整组 grant', async () => {
  const h = harness()
  const discovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(discovered.status, 'succeeded', JSON.stringify(discovered))
  assert.equal(h.calls.approvals.length, 1)
  const listener = h.listeners.find((entry) => entry.name === 'session/event')
  assert.equal(typeof listener?.listener, 'function', '注册时应监听 session/event')
  listener.listener(ROOT_SESSION, { type: 'approval/policy', data: { policy: 'never' } })
  // approval 服务本身仍报告 ask：只验证事件面确实清空了 grant。
  const again = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(again.status, 'succeeded', JSON.stringify(again))
  assert.equal(h.calls.approvals.length, 2, '策略事件后不得复用旧 grant')
})

test('无 observation 的 screenshot：显式 serial A 的授权不覆盖 B，未指定设备才用会话级键', async () => {
  const h = harness({ dirs: [ROOT, `${ROOT}/out`] })
  const a = await run(h, 'device', { action: 'screenshot', serial: EMULATOR, output: 'out/a.png' })
  assert.equal(a.status, 'succeeded', JSON.stringify(a))
  assert.equal(h.calls.approvals.length, 1)

  const b = await run(h, 'device', { action: 'screenshot', serial: PHYSICAL, output: 'out/b.png' })
  assert.equal(b.status, 'succeeded', JSON.stringify(b))
  assert.equal(h.calls.approvals.length, 2, '显式 serial A 的 screenshot 授权不覆盖 B')
  assert.match(h.calls.approvals[1].reason, new RegExp(PHYSICAL))

  const session = await run(h, 'device', { action: 'screenshot', output: 'out/c.png' })
  assert.equal(session.status, 'succeeded', JSON.stringify(session))
  assert.equal(h.calls.approvals.length, 3, '未指定设备时使用会话级键，首次仍需询问')
  const reused = await run(h, 'device', { action: 'screenshot', output: 'out/d.png' })
  assert.equal(reused.status, 'succeeded', JSON.stringify(reused))
  assert.equal(h.calls.approvals.length, 3, '未指定设备的同一动作复用会话级键')
})

test('capture 动作进入复用键：logcat 授权不覆盖 record', async () => {
  const h = harness({ dirs: [ROOT, `${ROOT}/out`] })
  const discovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(discovered.status, 'succeeded', JSON.stringify(discovered))
  const logcat = await run(h, 'capture', {
    action: 'logcat', serial: EMULATOR, observationId: discovered.observationId,
    durationSeconds: 1, output: 'out/a.txt',
  })
  assert.equal(logcat.status, 'succeeded', JSON.stringify(logcat))
  assert.equal(h.calls.approvals.length, 2)

  const record = await run(h, 'capture', {
    action: 'record', serial: EMULATOR, observationId: discovered.observationId,
    durationSeconds: 1, output: 'out/b.mp4',
  })
  assert.equal(record.status, 'succeeded', JSON.stringify(record))
  assert.equal(h.calls.approvals.length, 3, 'logcat 的 grant 不得复用到 record')
  assert.match(h.calls.approvals[2].reason, /record/)
})

test('子代理复用根会话的同一份 grant，不再向父请求', async () => {
  const h = harness()
  const rootDiscovered = await run(h, 'device', { action: 'discover', serial: EMULATOR })
  assert.equal(rootDiscovered.status, 'succeeded', JSON.stringify(rootDiscovered))
  const rootJourney = await run(h, 'journey', journeyArgs(EMULATOR, rootDiscovered.observationId))
  assert.equal(rootJourney.status, 'succeeded', JSON.stringify(rootJourney))
  assert.equal(h.calls.approvals.length, 2)

  const child = {
    agent: {
      id: 'child-session',
      session: { header: { id: 'child-session', parentSession: 'root-session', cwd: ROOT } },
    },
    callId: 'child-call-1',
    signal: new AbortController().signal,
  }
  const childDiscovered = await run(h, 'device', { action: 'discover', serial: EMULATOR }, child)
  assert.equal(childDiscovered.status, 'succeeded', JSON.stringify(childDiscovered))
  assert.equal(h.calls.approvals.length, 2, 'discover 命中根会话 grant')

  const childJourney = await run(h, 'journey', journeyArgs(EMULATOR, childDiscovered.observationId), child)
  assert.equal(childJourney.status, 'succeeded', JSON.stringify(childJourney))
  assert.equal(h.calls.approvals.length, 2, '子代理命中根会话 grant 时不得再向父请求')
})

test('真实委派 broker：命中根会话 grant 后不再向父请求', async () => {
  const broker = createDelegatedApprovalBroker()
  const consumer = broker.consumer()
  const h = harness({ consumerOf: () => consumer })
  let parentAsks = 0
  const parentApproval = {
    overrideOf: () => 'ask',
    async request() { parentAsks += 1; return 'allowed-once' },
  }
  const parentSession = { header: { id: 'root-session' } }
  const parent = {
    id: 'parent',
    session: parentSession,
    ctx: { get: (name) => name === 'approval' ? parentApproval : undefined },
  }
  const childExec = {
    agent: {
      id: 'child-session',
      session: { header: { id: 'child-session', parentSession: 'root-session', cwd: ROOT } },
      ctx: { get: (name) => h.services[name] },
    },
    callId: 'child-call-1',
    signal: new AbortController().signal,
  }
  const release = broker.issuer.bind({
    child: childExec.agent,
    childSession: childExec.agent.session,
    parent,
    parentSession,
    runId: 'node-run',
    parentCallId: 'node-call',
    signal: childExec.signal,
    live: () => true,
    toolOf: (name) => h.tools[name],
  })
  try {
    const first = await run(h, 'device', { action: 'discover', serial: EMULATOR }, childExec)
    assert.equal(first.status, 'succeeded', JSON.stringify(first))
    assert.equal(parentAsks, 1, '首次委派动作向父请求一次')

    const secondExec = { ...childExec, callId: 'child-call-2', signal: new AbortController().signal }
    const second = await run(h, 'device', { action: 'discover', serial: EMULATOR }, secondExec)
    assert.equal(second.status, 'succeeded', JSON.stringify(second))
    assert.equal(parentAsks, 1, '命中根会话 grant 后不得再向父请求')
    assert.equal(h.calls.approvals.length, 0, '父批准不经过子自己的 approval 服务')
  } finally {
    release()
    consumer.dispose()
    broker.issuer.release()
  }
})
