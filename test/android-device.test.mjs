import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import {
  createDeviceLock, createDeviceObservationStore, describeDevicePlan, identityDigest, lockKey,
  observeDevice, parseAdbDevicesL, parseDeviceRequest, parseForegroundPackage, parseGetprop,
  prepareDeviceAction, sameInstance, targetSelectionKey,
} from '../lib/android/lib/execution/device.js'
import { resolveExecutionConfig } from '../lib/android/index.js'
import {
  BUILD_TOOL, DEVICE_TOOL, EMULATOR_TOOL, PROJECT_TOOL, registerAndroidExecutionTools,
} from '../lib/android/lib/execution/tools.js'

const ROOT = '/project'
// 测试 fixtures 显式构造 Apple 宿主，而不是依赖运行测试的机器平台。
const APPLE_FILES = {
  '/System/Library/CoreServices/SystemVersion.plist': 1,
  '/usr/bin/sw_vers': 1,
}
const sha = (value) => createHash('sha256').update(String(value)).digest('hex')

const DEVICES_L = [
  'List of devices attached',
  'emulator-5554          device product:sdk_gphone64 model:sdk_gphone64 device:emu64 transport_id:1',
  'R58M12345             unauthorized transport_id:2',
  '',
].join('\n')

const GETPROP = [
  '[ro.boot.serialno]: [emulator-5554]',
  '[ro.serialno]: [emulator-5554]',
  '[ro.build.fingerprint]: [google/sdk_gphone64/emu64:14/UP1A/1234:userdebug/test-keys]',
  '',
].join('\n')

const PHYSICAL_SERIAL = 'R58M12345'
const PHYSICAL_GETPROP = [
  `[ro.boot.serialno]: [${PHYSICAL_SERIAL}]`,
  `[ro.serialno]: [${PHYSICAL_SERIAL}]`,
  '[ro.build.fingerprint]: [google/physical/device:14/UP1A/1:user/release-keys]',
  '',
].join('\n')
const TWO_ONLINE = [
  'List of devices attached',
  'emulator-5554          device product:sdk_gphone64 model:sdk_gphone64 device:emu64 transport_id:1',
  `${PHYSICAL_SERIAL}          device product:physical model:Pixel device:device transport_id:2`,
  '',
].join('\n')
const TWO_PHYSICAL = [
  'List of devices attached',
  `${PHYSICAL_SERIAL}          device transport_id:2`,
  'R59M99999             device transport_id:3',
  '',
].join('\n')
const GETPROPS_BY_SERIAL = {
  'emulator-5554': GETPROP,
  [PHYSICAL_SERIAL]: PHYSICAL_GETPROP,
  R59M99999: '[ro.boot.serialno]: [R59M99999]\n[ro.serialno]: [R59M99999]\n',
}

const identity = (over = {}) => ({
  world: 'host-shared-v1', adbPath: '/usr/bin/adb', serverEndpoint: 'default', generation: 'gen-1',
  serial: 'emulator-5554', transportId: '1', state: 'device',
  bootSerial: 'emulator-5554', buildFingerprint: 'fp', ...over,
})

test('adb devices -l 只解析真实的设备行', () => {
  assert.deepEqual(parseAdbDevicesL(DEVICES_L), [
    { serial: 'emulator-5554', state: 'device', transportId: '1', product: 'sdk_gphone64', model: 'sdk_gphone64', device: 'emu64' },
    { serial: 'R58M12345', state: 'unauthorized', transportId: '2' },
  ])
  assert.deepEqual(parseAdbDevicesL('List of devices attached\n'), [])
  assert.deepEqual(parseAdbDevicesL(''), [])
})

test('getprop 解析只接受 [name]: [value] 行', () => {
  const props = parseGetprop(GETPROP)
  assert.equal(props['ro.boot.serialno'], 'emulator-5554')
  assert.equal(props['ro.build.fingerprint'], 'google/sdk_gphone64/emu64:14/UP1A/1234:userdebug/test-keys')
  assert.deepEqual(parseGetprop('garbage\n'), {})
})

test('同一实例比较包含 transport、server 与设备属性', () => {
  assert.equal(sameInstance(identity(), identity()).ok, true)
  for (const change of [{ transportId: '9' }, { serverEndpoint: 'tcp:5037' }, { bootSerial: 'other' }, { buildFingerprint: 'other' }]) {
    const result = sameInstance(identity(), identity(change))
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(change)}`)
  }
  assert.equal(sameInstance(identity(), identity({ state: 'offline' })).ok, false)
  assert.equal(sameInstance(identity(), identity({ serial: 'other' })).ok, false)
})

test('身份摘要随 transport/属性变化，不是只看 serial', () => {
  assert.notEqual(identityDigest(sha, identity()), identityDigest(sha, identity({ transportId: '2' })))
  assert.notEqual(identityDigest(sha, identity()), identityDigest(sha, identity({ buildFingerprint: 'other' })))
  assert.equal(identityDigest(sha, identity()), identityDigest(sha, identity()))
})

test('锁按执行世界 + adb + endpoint + serial 键控，busy 立即拒绝', () => {
  const lock = createDeviceLock()
  const key = lockKey(identity())
  assert.equal(lock.tryAcquire(key), true)
  assert.equal(lock.tryAcquire(key), false)
  assert.equal(lock.held(key), true)
  lock.release(key)
  assert.equal(lock.tryAcquire(key), true)
  // 另一个 serial 不受影响。
  assert.equal(lock.tryAcquire(lockKey(identity({ serial: 'other' }))), true)
})

test('设备观测按调用方隔离并会过期', () => {
  let now = 1000
  let seq = 0
  const store = createDeviceObservationStore(() => now, () => `obs-${++seq}`, 100)
  const observation = store.put('caller-a', identity(), 'digest')
  assert.equal(store.get('obs-1').ok, true)
  assert.equal(store.getFor('obs-1', 'caller-b').ok, false)
  assert.equal(store.getFor('obs-1', 'caller-a').ok, true)
  now = 2000
  assert.equal(store.get('obs-1').ok, false)
})

test('前台包名解析失败时不猜', () => {
  assert.equal(parseForegroundPackage('mResumedActivity: ActivityRecord{abc u0 com.example.app/.MainActivity t42}'), 'com.example.app')
  assert.equal(parseForegroundPackage('nothing useful here'), undefined)
  assert.equal(parseForegroundPackage(''), undefined)
})

test('设备请求严格校验：discover/screenshot 可省略 serial，install 只接受工作区相对产物', () => {
  assert.deepEqual(parseDeviceRequest({ action: 'discover' }), { action: 'discover' })
  assert.deepEqual(parseDeviceRequest({ action: 'discover', serial: 'emulator-5554' }), { action: 'discover', serial: 'emulator-5554' })
  assert.throws(() => parseDeviceRequest({ action: 'discover', serial: 's', observationId: 'obs-1' }), /does not take/)
  assert.deepEqual(parseDeviceRequest({ action: 'screenshot', output: 'out/shot.png' }), {
    action: 'screenshot', output: 'out/shot.png',
  })
  assert.deepEqual(parseDeviceRequest({ action: 'screenshot', serial: 's', observationId: 'o', output: 'out/shot.png' }), {
    action: 'screenshot', serial: 's', observationId: 'o', output: 'out/shot.png',
  })
  assert.throws(() => parseDeviceRequest({ action: 'screenshot' }), /output/)
  assert.throws(() => parseDeviceRequest({ action: 'screenshot', output: '/etc/passwd' }), /project-relative/)
  assert.throws(() => parseDeviceRequest({ action: 'screenshot', output: 'out/shot.png', applicationId: 'com.example.app' }), /does not take artifact or applicationId/)
  assert.throws(() => parseDeviceRequest({ action: 'screenshot', output: 'out/shot.png', artifact: 'a.apk' }), /does not take artifact or applicationId/)
  assert.throws(() => parseDeviceRequest({ action: 'install', serial: 's', observationId: 'o', artifact: '/etc/passwd' }), /workspace-relative/)
  assert.throws(() => parseDeviceRequest({ action: 'install', serial: 's', observationId: 'o', artifact: 'a/../b.apk' }), /empty, "\." or "\.\."/)
  assert.throws(() => parseDeviceRequest({ action: 'launch', serial: 's', observationId: 'o', applicationId: 'not-a-package' }), /reverse-DNS/)
  assert.throws(() => parseDeviceRequest({ action: 'launch', serial: 's', observationId: 'o', applicationId: 'com.example.app', output: 'x.png' }), /only valid for screenshot/)
  assert.throws(() => parseDeviceRequest({ action: 'foreground', serial: 's', observationId: 'o', applicationId: 'com.example.app', extra: 1 }), /unknown field/)
  assert.deepEqual(parseDeviceRequest({ action: 'foreground', serial: 's', observationId: 'o', applicationId: 'com.example.app' }), {
    action: 'foreground', serial: 's', observationId: 'o', applicationId: 'com.example.app',
  })
})

test('批准理由说明真实影响，不隐藏 adb server 启动', () => {
  assert.match(describeDevicePlan({ action: 'discover' }), /may start the adb server/)
  assert.match(describeDevicePlan({ action: 'install', serial: 's', observationId: 'o', artifact: 'a.apk' }), /install -r/)
  assert.match(describeDevicePlan({ action: 'install', serial: 's', observationId: 'o', artifact: 'a.apk' }), /replaces the installed app/)
  assert.match(describeDevicePlan({ action: 'launch', serial: 's', observationId: 'o', applicationId: 'com.example.app' }), /foreground/)
})

/* ------------------------------------------------------------------ 工具层 */

function fakeFs({ files = { ...APPLE_FILES, [`${ROOT}/app.apk`]: Buffer.from('apk-bytes') }, dirs = [ROOT] } = {}) {
  const directories = new Set(dirs)
  return {
    files,
    directories,
    async resolve(path, options = {}) {
      const base = options.cwd ?? ROOT
      const absolute = path.startsWith('/') ? path : `${base}/${path}`
      return { targetKey: absolute, displayPath: absolute }
    },
    async stat(target) {
      if (directories.has(target.targetKey) || target.targetKey === ROOT) return { type: 'directory' }
      if (!(target.targetKey in files)) return undefined
      const value = files[target.targetKey]
      return { type: 'file', size: typeof value === 'number' ? value : value.length }
    },
    async listDir() { return [] },
    processPath: (target) => target.targetKey,
    processPathFromHostPath: (hostPath) => hostPath,
    async readBytes(target, _signal, maxBytes) {
      const value = files[target.targetKey]
      if (value === undefined) throw new Error('ENOENT')
      const bytes = Buffer.isBuffer(value) ? value : Buffer.alloc(value)
      if (bytes.length > maxBytes) throw new Error('FS_TOO_LARGE')
      return bytes
    },
  }
}

function harness({
  mode = 'workspace-write', approval = 'allowed-once', devicesOut = DEVICES_L, getpropOut = GETPROP,
  getpropBySerial, exitCode = 0, files, dirs = [ROOT], enabled = true, adbPath = '/usr/bin/adb',
  installStdout = 'Success', installStderr = '', installExitCode = exitCode, installTimeout = false, installSignal = null,
  devicesExitCode = 0, getpropExitCode = 0, screencapExitCode = 0, pullExitCode = 0, rmExitCode = 0,
  pullBytes = Buffer.alloc(256, 7), pullEmpty = false, serverEndpoint, devicesLossy = false, getpropLossy = false,
} = {}) {
  const calls = { spawn: [], approvals: [] }
  const state = { devicesOut, getpropOut, getpropBySerial }
  const fs = fakeFs({ files: { ...APPLE_FILES, [`${ROOT}/app.apk`]: Buffer.from('apk-bytes'), ...(files ?? {}) }, dirs })
  const serialOf = (argv) => {
    const index = argv.indexOf('-s')
    return index >= 0 ? argv[index + 1] : undefined
  }
  const pullDestination = (destination) => (destination.startsWith('/') ? destination : `${ROOT}/${destination}`)
  const services = {
    fs,
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: ROOT, sessionId: 's1' }) },
    approval: { async request(request) { calls.approvals.push({ ...request, spawnCountAtRequest: calls.spawn.length }); return approval } },
    sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
    subprocess: {
      async terminalEnvironment() { return { platform: 'posix' } },
      async resolveExecutable(command) { return command },
      spawn(spec) {
        calls.spawn.push(spec)
        const argv = spec.argv
        const serial = serialOf(argv)
        const isGetprop = argv.includes('getprop')
        const isDevices = argv.includes('devices')
        const isDumpsys = argv.includes('dumpsys')
        const isInstall = argv.includes('install')
        const isScreencap = argv.includes('screencap')
        const isPull = argv.includes('pull')
        const isRm = argv.includes('rm')
        let commandExit = exitCode
        let text = 'Success'
        let stderr = ''
        if (isDevices) {
          commandExit = devicesExitCode
          text = state.devicesOut
        } else if (isGetprop) {
          commandExit = getpropExitCode
          text = state.getpropBySerial ? (state.getpropBySerial[serial] ?? state.getpropOut) : state.getpropOut
        } else if (isInstall) {
          commandExit = installExitCode
          text = installStdout
          stderr = installStderr
        } else if (isDumpsys) {
          text = 'mResumedActivity: ActivityRecord{x u0 com.example.app/.MainActivity t1}'
        } else if (isScreencap) {
          commandExit = screencapExitCode
        } else if (isPull) {
          commandExit = pullExitCode
          if (commandExit === 0) {
            fs.files[pullDestination(argv.at(-1))] = pullEmpty ? Buffer.alloc(0) : pullBytes
          }
        } else if (isRm) {
          commandExit = rmExitCode
        }
        return {
          done: isInstall && installTimeout
            ? new Promise(resolve => spec.signal.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true }))
            : Promise.resolve({ exitCode: isInstall ? installExitCode : commandExit, signal: isInstall ? installSignal : null }), terminate() {}, async waitForExit() { return true },
          collected: {
            stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: isDevices ? devicesLossy : isGetprop ? getpropLossy : false }) },
            stderr: { readFrom: () => ({ text: isInstall ? installStderr : stderr, nextOffset: isInstall ? installStderr.length : stderr.length, lossy: false }) },
          },
        }
      },
    },
  }
  const tools = {}
  const ctx = { get: (name) => services[name], tools: { register: (tool) => { tools[tool.name] = tool; return () => {} } }, effect: () => () => {} }
  // 传 null 表示"显式不配置"（传 undefined 会命中默认参数）。
  const config = resolveExecutionConfig({
    execution: {
      enabled,
      ...(adbPath === null ? {} : { adbPath }),
      ...(installTimeout ? { operationTimeoutMs: 1000 } : {}),
      ...(serverEndpoint !== undefined ? { serverEndpoint } : {}),
    },
  })
  registerAndroidExecutionTools(ctx, () => config)
  const exec = { agent: { id: 'caller-a', session: { header: { id: 'caller-a', cwd: ROOT } } }, callId: 'call-1', signal: new AbortController().signal }
  return { calls, tools, exec, state, fs }
}

test('执行工具始终注册；未配置 adb 时设备工具在调用时失败关闭', async () => {
  const withAdb = harness()
  assert.equal(typeof withAdb.tools[DEVICE_TOOL]?.execute, 'function')

  const unconfigured = harness({ adbPath: null })
  assert.equal(typeof unconfigured.tools[DEVICE_TOOL]?.execute, 'function')
  const value = await unconfigured.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, unconfigured.exec)
  assert.equal(value.status, 'blocked')
  assert.equal(value.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(value.error.message, /adbPath/)
  assert.equal(unconfigured.calls.spawn.length, 0)
  assert.equal(unconfigured.calls.approvals.length, 0)
})

test('未启用执行时六个工具都在，但全部失败关闭且零副作用', async () => {
  const h = harness({ enabled: false })
  const cases = [
    [PROJECT_TOOL, { action: 'discover-build' }],
    [BUILD_TOOL, { action: 'build', observationId: 'x', module: ':app', variant: 'debug' }],
    [DEVICE_TOOL, { action: 'discover', serial: 'emulator-5554' }],
    [EMULATOR_TOOL, { action: 'list' }],
    ['satellite_android_journey', { serial: 's', observationId: 'o', applicationId: 'com.example.app', steps: [{ action: 'tap', x: 1, y: 2 }] }],
    ['satellite_android_capture', { action: 'logcat', serial: 's', observationId: 'o', durationSeconds: 5, output: 'a.txt' }],
  ]
  for (const [name, args] of cases) {
    assert.equal(typeof h.tools[name]?.execute, 'function', `${name} 应已注册`)
    const value = await h.tools[name].execute(args, h.exec)
    assert.equal(value.status, 'blocked', `${name} 应失败关闭`)
    assert.equal(value.error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(value.error.message, /not enabled/)
  }
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(h.calls.approvals.length, 0)
})

test('配置按每次调用读取：设置变化立即生效，无需重新注册（volatile 语义）', async () => {
  let config = resolveExecutionConfig({ execution: { enabled: false, adbPath: '/usr/bin/adb' } })
  const tools = {}
  const spawned = { count: 0 }
  const services = {
    fs: fakeFs(),
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    approval: { async request() { return 'allowed-once' } },
    sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
    subprocess: {
      async terminalEnvironment() { return { platform: 'posix' } },
      async resolveExecutable(c) { return c },
      spawn() { spawned.count += 1; throw new Error('should not spawn while disabled') },
    },
  }
  const ctx = { get: (name) => services[name], tools: { register: (tool) => { tools[tool.name] = tool; return () => {} } }, effect: () => () => {} }
  registerAndroidExecutionTools(ctx, () => config)
  const exec = { agent: { id: 'a', session: { header: { id: 'a', cwd: ROOT } } }, callId: 'c', signal: new AbortController().signal }

  const disabled = await tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, exec)
  assert.match(disabled.error.message, /not enabled/)
  assert.equal(spawned.count, 0)

  // 只改闭包里的配置值，不重新注册：下一次调用立刻按新值判定（不会报 not enabled）。
  config = resolveExecutionConfig({ execution: { enabled: true, adbPath: '/usr/bin/adb' } })
  const enabled = await tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, exec)
  assert.doesNotMatch(String(enabled.error?.message ?? ''), /not enabled/)
})

test('discover 需要批准；无 serial 时按唯一在线 emulator 选择，显式 serial 保持兼容', async () => {
  const h = harness()
  const selected = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(selected.status, 'succeeded', JSON.stringify(selected))
  assert.equal(selected.identity.serial, 'emulator-5554')
  assert.equal(selected.source, 'single-emulator-priority')
  assert.deepEqual(selected.enumeration.eligible, { physical: [], emulator: ['emulator-5554'] })
  assert.equal(selected.enumeration.attached.length, 2)
  assert.equal(h.calls.approvals.length, 1)
  assert.match(h.calls.approvals[0].reason, /adb devices -l/)
  assert.match(h.calls.approvals[0].reason, /only online physical|only online emulator/)

  const value = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  assert.equal(value.status, 'succeeded')
  assert.equal(value.identity.serial, 'emulator-5554')
  assert.equal(value.identity.transportId, '1')
  assert.equal(value.identity.bootSerial, 'emulator-5554')
  assert.equal(value.source, 'explicit-serial')
  assert.equal(h.calls.approvals.length, 2, '无 serial 的会话级 grant 不覆盖显式 serial 键')
})

test('未连接或未授权的设备明确不可用，而不是退回别的设备', async () => {
  const h = harness()
  const absent = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'NOT-THERE' }, h.exec)
  assert.equal(absent.status, 'blocked')
  assert.equal(absent.error.code, 'TARGET_REQUIRED')

  const unauthorized = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'R58M12345' }, h.exec)
  assert.equal(unauthorized.status, 'blocked')
  assert.match(unauthorized.error.message, /unauthorized/)
})

test('设备不报告任何 serial 属性时身份不可用', async () => {
  const h = harness({ getpropOut: '[ro.build.fingerprint]: [x]\n' })
  const value = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  assert.equal(value.status, 'blocked')
  assert.match(value.error.message, /ro\.boot\.serialno/)
})

test('install 需要观测 id、复核设备并在批准后安装指定产物', async () => {
  const h = harness()
  const noObservation = await h.tools[DEVICE_TOOL].execute(
    { action: 'install', serial: 'emulator-5554', observationId: 'obs-x', artifact: 'app.apk' }, h.exec)
  assert.equal(noObservation.status, 'blocked')
  assert.equal(noObservation.error.code, 'TARGET_REQUIRED')

  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const before = h.calls.spawn.length
  const installed = await h.tools[DEVICE_TOOL].execute({
    action: 'install', serial: 'emulator-5554', observationId: discovered.observationId, artifact: 'app.apk',
  }, h.exec)
  assert.equal(installed.status, 'succeeded')
  const install = h.calls.spawn.slice(before).find((spec) => spec.argv.includes('install'))
  assert.deepEqual(install.argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'install', '-r', `${ROOT}/app.apk`])
  // 安装前做过一次设备复核（devices + getprop）。
  const reprobe = h.calls.spawn.slice(before).filter((spec) => spec.argv.includes('devices'))
  assert.equal(reprobe.length, 1)
  assert.equal(installed.evidence[0].digest, createHash('sha256').update(Buffer.from('apk-bytes')).digest('hex'))
})

test('批准后设备被换掉（transport 变化）则不执行安装', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  assert.equal(discovered.status, 'succeeded')
  // 复核时同一 serial 换了 transport：必须当成不同实例。
  h.state.devicesOut = DEVICES_L.replace('transport_id:1', 'transport_id:7')
  const before = h.calls.spawn.length
  const installed = await h.tools[DEVICE_TOOL].execute({
    action: 'install', serial: 'emulator-5554', observationId: discovered.observationId, artifact: 'app.apk',
  }, h.exec)
  assert.equal(installed.status, 'blocked')
  assert.equal(installed.error.code, 'TARGET_CHANGED')
  assert.match(installed.error.message, /transport changed/)
  assert.equal(h.calls.spawn.slice(before).some((spec) => spec.argv.includes('install')), false)
})

test('批准后设备不可见同样拒绝，并且不留下锁', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  h.state.devicesOut = 'List of devices attached\n'
  const attempted = await h.tools[DEVICE_TOOL].execute({
    action: 'launch', serial: 'emulator-5554', observationId: discovered.observationId, applicationId: 'com.example.app',
  }, h.exec)
  assert.equal(attempted.status, 'blocked')
  assert.equal(attempted.error.code, 'TARGET_CHANGED')
  // 锁已释放：同一目标可以再次进入准备阶段（这里设备仍不可见，所以仍是拒绝而不是 busy）。
  const again = await h.tools[DEVICE_TOOL].execute({
    action: 'launch', serial: 'emulator-5554', observationId: discovered.observationId, applicationId: 'com.example.app',
  }, h.exec)
  assert.equal(again.error.code, 'TARGET_CHANGED')
  assert.doesNotMatch(again.error.message, /already using/)
})

test('launch 与 foreground 各自映射到确切 adb 子命令，前台不符即失败', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const before = h.calls.spawn.length
  const launched = await h.tools[DEVICE_TOOL].execute({
    action: 'launch', serial: 'emulator-5554', observationId: discovered.observationId, applicationId: 'com.example.app',
  }, h.exec)
  assert.equal(launched.status, 'succeeded')
  const launch = h.calls.spawn.slice(before).find((spec) => spec.argv.includes('monkey'))
  assert.deepEqual(launch.argv, [
    '/usr/bin/adb', '-s', 'emulator-5554', 'shell', 'monkey', '-p', 'com.example.app',
    '-c', 'android.intent.category.LAUNCHER', '1',
  ])

  const foreground = await h.tools[DEVICE_TOOL].execute({
    action: 'foreground', serial: 'emulator-5554', observationId: discovered.observationId, applicationId: 'com.example.app',
  }, h.exec)
  assert.equal(foreground.status, 'succeeded')
  assert.equal(foreground.foreground, 'com.example.app')

  const other = await h.tools[DEVICE_TOOL].execute({
    action: 'foreground', serial: 'emulator-5554', observationId: discovered.observationId, applicationId: 'com.other.app',
  }, h.exec)
  assert.equal(other.status, 'failed')
  assert.match(other.error.message, /not the foreground package/)
})

test('同一目标的并发操作立即 busy，不排队', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const lock = createDeviceLock()
  const key = lockKey(discovered.identity)
  lock.tryAcquire(key)
  const deps = {
    services: {
      sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
      subprocess: { async terminalEnvironment() { return { platform: 'posix' } }, async resolveExecutable(c) { return c }, spawn() { throw new Error('must not spawn') } },
      approval: { async request() { return 'allowed-once' } },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    },
    binding: { root: ROOT, mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' },
    exec: h.exec,
    config: { adbPath: '/usr/bin/adb', operationTimeoutMs: 1000, outputMaxBytes: 1024 },
  }
  const store = createDeviceObservationStore(() => Date.now(), () => 'obs-lock')
  const observation = store.put('caller-a', discovered.identity, identityDigest(sha, discovered.identity))
  const result = await prepareDeviceAction(deps, lock, store, {
    action: 'install', serial: 'emulator-5554', observationId: observation.id, artifact: 'app.apk',
  }, { mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' })
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.outcome.error.message, /already using/)
})

test('观测缺失或过期时变更动作被拒', async () => {
  let now = 1000
  const store = createDeviceObservationStore(() => now, () => 'obs-1', 50)
  const lock = createDeviceLock()
  const deps = {
    services: {
      sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
      subprocess: { async terminalEnvironment() { return { platform: 'posix' } }, async resolveExecutable(c) { return c }, spawn() { throw new Error('must not spawn') } },
      approval: { async request() { return 'allowed-once' } },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    },
    binding: { root: ROOT, mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' },
    exec: { agent: { id: 'caller-a', session: {} }, signal: new AbortController().signal },
    config: { adbPath: '/usr/bin/adb', operationTimeoutMs: 1000, outputMaxBytes: 1024 },
  }
  const unknown = await prepareDeviceAction(deps, lock, store, {
    action: 'launch', serial: 's', observationId: 'nope', applicationId: 'com.example.app',
  }, { mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' })
  assert.equal(unknown.ok, false)
  if (!unknown.ok) assert.equal(unknown.outcome.error.code, 'TARGET_REQUIRED')

  const observation = store.put('caller-a', identity(), 'd')
  now = 2000
  const expired = await prepareDeviceAction(deps, lock, store, {
    action: 'launch', serial: 'emulator-5554', observationId: observation.id, applicationId: 'com.example.app',
  }, { mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' })
  assert.equal(expired.ok, false)
  if (!expired.ok) assert.equal(expired.outcome.error.code, 'TARGET_CHANGED')
})

test('观测一台设备时只接受指定 serial，多个匹配视为歧义', async () => {
  const duplicated = [
    'List of devices attached',
    'emulator-5554          device transport_id:1',
    'emulator-5554          device transport_id:9',
    '',
  ].join('\n')
  const h = harness({ devicesOut: duplicated })
  const value = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  assert.equal(value.status, 'blocked')
  assert.equal(value.error.code, 'TARGET_AMBIGUOUS')
})

test('observeDevice 在没有设备时不返回任何 identity', async () => {
  const empty = 'List of devices attached\n'
  const value = await observeDevice({
    services: {
      sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
      subprocess: {
        async terminalEnvironment() { return { platform: 'posix' } },
        async resolveExecutable(command) { return command },
        spawn() {
          return {
            done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, async waitForExit() { return true },
            collected: {
              stdout: { readFrom: () => ({ text: empty, nextOffset: empty.length, lossy: false }) },
              stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
            },
          }
        },
      },
      approval: { async request() { return 'allowed-once' } },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    },
    binding: { root: ROOT, mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' },
    exec: { agent: { id: 'a', session: {} }, signal: new AbortController().signal },
    config: { adbPath: '/usr/bin/adb', operationTimeoutMs: 1000, outputMaxBytes: 1024 },
  }, 'emulator-5554', 'gen')
  assert.equal(value.ok, false)
  if (!value.ok) assert.equal(value.outcome.error.code, 'TARGET_REQUIRED')
})

test('旅程与采集必须绑定已观测设备，缺观测 id 时零进程（目标绑定回归）', async () => {
  const h = harness()
  // 缺 observationId 现在由工具层 schema 直接拒绝（defineTool 会校验必填参数）。
  await assert.rejects(h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', applicationId: 'com.example.app',
    steps: [{ action: 'tap', x: 10, y: 20 }],
  }, h.exec), /missing required property "observationId"/)

  await assert.rejects(h.tools.satellite_android_capture.execute({
    action: 'logcat', serial: 'emulator-5554', durationSeconds: 5, output: 'logs/cat.txt',
  }, h.exec), /missing required property "observationId"/)
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(h.calls.approvals.length, 0)

  // 传了未知 id 时由处理逻辑失败关闭（不启动任何设备命令）。
  const unknown = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: 'obs-unknown', applicationId: 'com.example.app',
    steps: [{ action: 'tap', x: 10, y: 20 }],
  }, h.exec)
  assert.equal(unknown.status, 'blocked')
  assert.equal(unknown.error.code, 'TARGET_REQUIRED')
  assert.equal(h.calls.spawn.length, 0)
})

test('旅程在设备被换掉后拒绝执行，且不启动任何 adb 动作（目标绑定回归）', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  h.state.devicesOut = DEVICES_L.replace('transport_id:1', 'transport_id:9')
  const before = h.calls.spawn.length
  const journey = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: discovered.observationId,
    applicationId: 'com.example.app', steps: [{ action: 'tap', x: 10, y: 20 }],
  }, h.exec)
  assert.equal(journey.status, 'blocked')
  assert.equal(journey.error.code, 'TARGET_CHANGED')
  assert.match(journey.error.message, /transport changed/)
  const after = h.calls.spawn.slice(before)
  assert.equal(after.some((spec) => spec.argv.includes('input')), false)
})

test('旅程在观测有效时执行，并释放互斥锁（目标绑定回归）', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const before = h.calls.spawn.length
  const journey = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: discovered.observationId,
    applicationId: 'com.example.app', steps: [{ action: 'tap', x: 10, y: 20 }],
  }, h.exec)
  assert.equal(journey.status, 'succeeded', JSON.stringify(journey))
  const tap = h.calls.spawn.slice(before).find((spec) => spec.argv.includes('input'))
  assert.deepEqual(tap.argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'shell', 'input', 'tap', '10', '20'])
  // 锁已释放：同一设备可以再次进入准备阶段。
  const again = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: discovered.observationId,
    applicationId: 'com.example.app', steps: [{ action: 'tap', x: 11, y: 21 }],
  }, h.exec)
  assert.equal(again.status, 'succeeded')
  assert.doesNotMatch(String(again.error?.message ?? ''), /already using/)
  assert.equal(h.calls.approvals.length, 2, 'discover + 首次 journey；第二次旅程复用同一 grant')
})

test('无效观测 id 不会先发出批准请求（A5 回归）', async () => {
  const h = harness()
  const journey = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: 'obs-does-not-exist',
    applicationId: 'com.example.app', steps: [{ action: 'tap', x: 1, y: 2 }],
  }, h.exec)
  assert.equal(journey.status, 'blocked')
  assert.equal(journey.error.code, 'TARGET_REQUIRED')
  assert.equal(h.calls.approvals.length, 0, '观测无效时不应请求批准')

  const capture = await h.tools.satellite_android_capture.execute({
    action: 'logcat', serial: 'emulator-5554', observationId: 'obs-does-not-exist',
    durationSeconds: 5, output: 'logs/cat.txt',
  }, h.exec)
  assert.equal(capture.error.code, 'TARGET_REQUIRED')
  assert.equal(h.calls.approvals.length, 0)

  const device = await h.tools[DEVICE_TOOL].execute({
    action: 'launch', serial: 'emulator-5554', observationId: 'obs-does-not-exist', applicationId: 'com.example.app',
  }, h.exec)
  assert.equal(device.error.code, 'TARGET_REQUIRED')
  assert.equal(h.calls.approvals.length, 0)
})

test('批准理由引用已核对的目标，而不是模型给的 serial（A5 回归）', async () => {
  const h = harness()
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const launches = h.calls.approvals.length
  const journey = await h.tools.satellite_android_journey.execute({
    serial: 'emulator-5554', observationId: discovered.observationId,
    applicationId: 'com.example.app', steps: [{ action: 'tap', x: 1, y: 2 }],
  }, h.exec)
  assert.equal(journey.status, 'succeeded')
  const reason = h.calls.approvals[launches].reason
  assert.match(reason, /Verified target: emulator-5554/)
  assert.match(reason, /transport 1/)
})

test('同一目标被占用时旅程/采集的准备阶段立即 busy，不排队（工具级并发回归）', async () => {
  const { createDeviceLock, createDeviceObservationStore, identityDigest, lockKey, prepareObservedTarget } =
    await import('../lib/android/lib/execution/device.js')
  const lock = createDeviceLock()
  const store = createDeviceObservationStore(() => Date.now(), () => 'obs-busy')
  const identity = {
    world: 'host-shared-v1', adbPath: '/usr/bin/adb', serverEndpoint: 'default', generation: 'g',
    serial: 'emulator-5554', transportId: '1', state: 'device', bootSerial: 'emulator-5554', buildFingerprint: 'fp',
  }
  const observation = store.put('caller-a', identity, identityDigest((value) => String(value).length, identity))
  // 模拟另一个动作已经持有该目标。
  assert.equal(lock.tryAcquire(lockKey(identity)), true)
  const deps = {
    services: {
      sandbox: { async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [] } } },
      subprocess: { async terminalEnvironment() { return { platform: 'posix' } }, async resolveExecutable(c) { return c }, spawn() { throw new Error('必须不 spawn') } },
      approval: { async request() { return 'allowed-once' } },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' }) },
    },
    binding: { root: ROOT, mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' },
    exec: { agent: { id: 'caller-a', session: {} }, signal: new AbortController().signal },
    config: { adbPath: '/usr/bin/adb', operationTimeoutMs: 1000, outputMaxBytes: 1024 },
  }
  for (const action of ['journey', 'capture']) {
    const result = await prepareObservedTarget(deps, lock, store, {
      action, serial: 'emulator-5554', observationId: observation.id,
    }, { mode: 'workspace-write', workspaceRoot: ROOT, sessionId: 's1' })
    assert.equal(result.ok, false, `${action} 应被占用拒绝`)
    if (!result.ok) {
      assert.equal(result.outcome.error.code, 'TARGET_CHANGED')
      assert.match(result.outcome.error.message, /already using/)
    }
  }
})


// Production path: tool -> observed target + device lock -> runInstall -> adbRun.
// Real adb signature failures live on stderr, not the historical stdout-only field.
test('安装 stderr 签名冲突保留两流和真实 INSTALL_FAILED_*，不当作工具能力缺失', async () => {
  const stderr = 'adb: failed to install app.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match]'
  const h = harness({ installStdout: 'Performing Streamed Install', installStderr: stderr, installExitCode: 1 })
  const observed = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const result = await h.tools[DEVICE_TOOL].execute({ action: 'install', serial: 'emulator-5554', observationId: observed.observationId, artifact: 'app.apk' }, h.exec)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'INSTALL_FAILED')
  assert.equal(result.installFailureCode, 'INSTALL_FAILED_UPDATE_INCOMPATIBLE')
  assert.equal(result.stderr, stderr)
  assert.equal(result.stdout, 'Performing Streamed Install')
  assert.equal(result.exitCode, 1)
  assert.equal(result.truncated, false)
  assert.match(result.error.message, /matching key/)
  assert.match(result.error.message, /loses its app data/)
  assert.equal(h.calls.spawn.filter(spec => spec.argv.includes('install')).length, 1)
  assert.equal(h.calls.spawn.some(spec => spec.argv.includes('uninstall')), false)
})

test('安装 stdout Success 才确认成功；exit0 Failure 或双流混合 Success/Failure 不成功', async () => {
  for (const fixture of [
    { installStdout: 'Performing Streamed Install\nSuccess\n', expected: 'succeeded' },
    { installStdout: 'Failure [INSTALL_FAILED_INVALID_APK]', expected: 'failed' },
    { installStdout: 'Success', installStderr: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', expected: 'failed' },
  ]) {
    const h = harness(fixture)
    const observed = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
    const result = await h.tools[DEVICE_TOOL].execute({ action: 'install', serial: 'emulator-5554', observationId: observed.observationId, artifact: 'app.apk' }, h.exec)
    assert.equal(result.status, fixture.expected, JSON.stringify(result))
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, fixture.installStdout)
    assert.equal(result.stderr, fixture.installStderr ?? '')
    assert.equal(h.calls.spawn.filter(spec => spec.argv.includes('install')).length, 1)
    const argv = h.calls.spawn.at(-1).argv
    assert.deepEqual(argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'install', '-r', '/project/app.apk'])
  }
})

test('安装 signal-only 终止保留 signal/两流并标记效果未知，不自动重试', async () => {
  for (const installSignal of ['SIGKILL', 'SIGTERM']) {
    const h = harness({ installSignal, installExitCode: null, installStdout: 'Performing Streamed Install', installStderr: 'package manager pending' })
    const observed = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
    const result = await h.tools[DEVICE_TOOL].execute({ action: 'install', serial: 'emulator-5554', observationId: observed.observationId, artifact: 'app.apk' }, h.exec)
    assert.equal(result.status, 'effect-unknown')
    assert.equal(result.error.code, 'EFFECT_UNKNOWN')
    assert.equal(result.exitCode, null)
    assert.equal(result.signal, installSignal)
    assert.equal(result.stdout, 'Performing Streamed Install')
    assert.equal(result.stderr, 'package manager pending')
    assert.match(result.error.message, /No automatic retry/)
    assert.equal(h.calls.spawn.filter(spec => spec.argv.includes('install')).length, 1)
  }
})

test('安装已启动后 timeout 保留两流与效果未知，不自动重试', async () => {
  const h = harness({ installTimeout: true, installStdout: 'Performing Streamed Install', installStderr: 'waiting for package manager' })
  const observed = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const result = await h.tools[DEVICE_TOOL].execute({ action: 'install', serial: 'emulator-5554', observationId: observed.observationId, artifact: 'app.apk' }, h.exec)
  assert.equal(result.status, 'effect-unknown')
  assert.equal(result.error.code, 'TIMEOUT')
  assert.equal(result.stdout, 'Performing Streamed Install')
  assert.equal(result.stderr, 'waiting for package manager')
  assert.equal(h.calls.spawn.filter(spec => spec.argv.includes('install')).length, 1)
})

/* --------------------------------------------------- 目标选择与会话记忆 */

test('无 serial 时唯一在线 physical 优先，会话目标优先复用且按 caller 隔离', async () => {
  const h = harness({ devicesOut: TWO_ONLINE, getpropBySerial: GETPROPS_BY_SERIAL })
  const first = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(first.status, 'succeeded', JSON.stringify(first))
  assert.equal(first.identity.serial, PHYSICAL_SERIAL)
  assert.equal(first.source, 'physical-priority')
  assert.deepEqual(first.enumeration.eligible, {
    physical: [PHYSICAL_SERIAL], emulator: ['emulator-5554'],
  })

  // 再插一台 physical：没有会话目标时应是 TARGET_AMBIGUOUS；会话目标优先于新的 physical 计数。
  h.state.devicesOut = `${TWO_PHYSICAL}emulator-5554 device transport_id:1\n`
  const second = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(second.status, 'succeeded', JSON.stringify(second))
  assert.equal(second.source, 'session')
  assert.equal(second.identity.serial, PHYSICAL_SERIAL)

  const other = { ...h.exec, agent: { id: 'caller-b', session: { header: { id: 'caller-b', cwd: ROOT } } } }
  const isolated = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, other)
  assert.equal(isolated.status, 'blocked')
  assert.equal(isolated.error.code, 'TARGET_AMBIGUOUS')
  assert.deepEqual(isolated.candidates, [PHYSICAL_SERIAL, 'R59M99999'])

  // caller-a 的记忆仍在。
  const again = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(again.source, 'session')
})

test('多 emulator、重复 serial、零候选与 adb 探测失败被如实区分', async () => {
  const twoEmulators = 'List of devices attached\nemulator-5554 device transport_id:1\nemulator-5556 device transport_id:4\n'
  const ambiguous = harness({ devicesOut: twoEmulators, getpropBySerial: GETPROPS_BY_SERIAL })
  const multiple = await ambiguous.tools[DEVICE_TOOL].execute({ action: 'discover' }, ambiguous.exec)
  assert.equal(multiple.error.code, 'TARGET_AMBIGUOUS')
  assert.deepEqual(multiple.candidates, ['emulator-5554', 'emulator-5556'])

  const duplicated = harness({ devicesOut: 'List of devices attached\nemulator-5554 device transport_id:1\nemulator-5554 device transport_id:9\n' })
  const duplicate = await duplicated.tools[DEVICE_TOOL].execute({ action: 'discover' }, duplicated.exec)
  assert.equal(duplicate.error.code, 'TARGET_AMBIGUOUS')
  assert.equal(duplicate.candidates.length, 2)

  const empty = harness({ devicesOut: 'List of devices attached\n' })
  const none = await empty.tools[DEVICE_TOOL].execute({ action: 'discover' }, empty.exec)
  assert.equal(none.error.code, 'TARGET_REQUIRED')
  assert.match(none.error.message, /no devices are attached/)
  assert.deepEqual(none.enumeration.attached, [])

  const offline = harness({ devicesOut: 'List of devices attached\nemulator-5554 offline transport_id:1\nR58M12345 unauthorized transport_id:2\n' })
  const noneEligible = await offline.tools[DEVICE_TOOL].execute({ action: 'discover' }, offline.exec)
  assert.equal(noneEligible.error.code, 'TARGET_REQUIRED')
  assert.match(noneEligible.error.message, /no eligible device/)
  assert.deepEqual(noneEligible.enumeration.attached.map((entry) => entry.state), ['offline', 'unauthorized'])

  const failing = harness({ devicesExitCode: 1 })
  const failure = await failing.tools[DEVICE_TOOL].execute({ action: 'discover' }, failing.exec)
  assert.equal(failure.status, 'blocked')
  assert.equal(failure.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(failure.error.message, /adb devices -l/)
  assert.doesNotMatch(failure.error.message, /no devices are attached/)

  const getpropFailing = harness({ getpropExitCode: 1 })
  const probeFailure = await getpropFailing.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, getpropFailing.exec)
  assert.equal(probeFailure.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(probeFailure.error.message, /shell getprop/)
})

test('只按完整身份选择：不完整 physical 不是候选，坏会话缓存清除后重选', async () => {
  const h = harness({
    devicesOut: TWO_ONLINE,
    getpropBySerial: { 'emulator-5554': GETPROP, [PHYSICAL_SERIAL]: '[ro.build.fingerprint]: [x]\n' },
  })
  const value = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(value.status, 'succeeded', JSON.stringify(value))
  assert.equal(value.identity.serial, 'emulator-5554')
  assert.equal(value.source, 'single-emulator-priority')
  assert.deepEqual(value.enumeration.eligible, { physical: [], emulator: ['emulator-5554'] })
  assert.deepEqual(value.enumeration.unavailable.map((entry) => entry.serial), [PHYSICAL_SERIAL])
  assert.match(value.enumeration.unavailable[0].reason, /ro\.boot\.serialno/)
  // 两台都探测过；没有按“在线计数”返回歧义，也没有默认选第一台。
  assert.equal(h.calls.spawn.some((spec) => spec.argv.includes('getprop') && spec.argv.includes(PHYSICAL_SERIAL)), true)
  assert.equal(h.calls.spawn.some((spec) => spec.argv.includes('getprop') && spec.argv.includes('emulator-5554')), true)

  // 先建立 physical 会话目标，再把它的身份变成不完整：缓存清除后按有效候选重选。
  const cached = harness({ devicesOut: TWO_ONLINE, getpropBySerial: GETPROPS_BY_SERIAL })
  const first = await cached.tools[DEVICE_TOOL].execute({ action: 'discover' }, cached.exec)
  assert.equal(first.identity.serial, PHYSICAL_SERIAL)
  assert.equal(first.source, 'physical-priority')
  cached.state.getpropBySerial = { 'emulator-5554': GETPROP, [PHYSICAL_SERIAL]: '[ro.build.fingerprint]: [x]\n' }
  const second = await cached.tools[DEVICE_TOOL].execute({ action: 'discover' }, cached.exec)
  assert.equal(second.status, 'succeeded', JSON.stringify(second))
  assert.equal(second.identity.serial, 'emulator-5554')
  assert.equal(second.source, 'single-emulator-priority')
})

test('清单/身份输出截断与 getprop 命令失败不伪装成零设备，也不据此选择', async () => {
  const failing = harness({ getpropExitCode: 1 })
  const probeFailure = await failing.tools[DEVICE_TOOL].execute({ action: 'discover' }, failing.exec)
  assert.equal(probeFailure.status, 'blocked')
  assert.equal(probeFailure.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(probeFailure.error.message, /shell getprop/)
  assert.match(probeFailure.error.message, /exited with 1/)
  assert.doesNotMatch(probeFailure.error.message, /no devices are attached/)

  const truncatedList = harness({ devicesLossy: true })
  const listValue = await truncatedList.tools[DEVICE_TOOL].execute({ action: 'discover' }, truncatedList.exec)
  assert.equal(listValue.status, 'blocked')
  assert.equal(listValue.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(listValue.error.message, /truncated/)
  assert.doesNotMatch(listValue.error.message, /no devices are attached/)
  assert.equal(truncatedList.calls.spawn.some((spec) => spec.argv.includes('getprop')), false)

  const truncatedProbe = harness({ getpropLossy: true })
  const probeValue = await truncatedProbe.tools[DEVICE_TOOL].execute({ action: 'discover' }, truncatedProbe.exec)
  assert.equal(probeValue.status, 'blocked')
  assert.equal(probeValue.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.match(probeValue.error.message, /truncated/)
  assert.doesNotMatch(probeValue.error.message, /no devices are attached/)

  // 显式 serial 在清单不完整时同样不能被当成“设备未连接”。
  const explicitTruncated = harness({ devicesLossy: true })
  const explicit = await explicitTruncated.tools[DEVICE_TOOL].execute(
    { action: 'discover', serial: 'emulator-5554' }, explicitTruncated.exec)
  assert.equal(explicit.error.code, 'CAPABILITY_UNAVAILABLE')
  assert.doesNotMatch(explicit.error.message, /not attached/)
})

/* ------------------------------------------------------------- 独立截图 */

const PNG_BYTES = Buffer.alloc(256, 7)

function spawnMatching(h, token) {
  return h.calls.spawn.find((spec) => spec.argv.includes(token))
}

test('无 observation 的 screenshot 自动发现/选择目标，只做截图并清理设备副本', async () => {
  const h = harness({ dirs: [ROOT, `${ROOT}/out`] })
  const value = await h.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/shot.png' }, h.exec)
  assert.equal(value.status, 'succeeded', JSON.stringify(value))
  assert.equal(value.action, 'device.screenshot')
  assert.equal(value.target.serial, 'emulator-5554')
  assert.equal(value.target.transportId, '1')
  assert.equal(value.target.source, 'single-emulator-priority')
  assert.equal(value.output, 'out/shot.png')
  assert.equal(value.cleanup, 'completed')
  assert.equal(value.artifact, `${ROOT}/out/shot.png`)
  assert.equal(h.calls.approvals.length, 1)
  assert.match(h.calls.approvals[0].reason, /No observation was supplied/)
  assert.match(h.calls.approvals[0].reason, /No app is installed, launched or stopped/)
  assert.equal(h.calls.approvals[0].spawnCountAtRequest, 0, '批准前不得运行任何 adb')

  const screencap = spawnMatching(h, 'screencap')
  const devicePath = screencap.argv.at(-1)
  assert.match(devicePath, /^\/data\/local\/tmp\/satellite-[A-Za-z0-9-]+\.png$/)
  assert.deepEqual(screencap.argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'shell', 'screencap', '-p', devicePath])
  const pull = spawnMatching(h, 'pull')
  assert.deepEqual(pull.argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'pull', devicePath, 'out/shot.png'])
  const rm = spawnMatching(h, 'rm')
  assert.deepEqual(rm.argv, ['/usr/bin/adb', '-s', 'emulator-5554', 'shell', 'rm', '-f', devicePath])
  // 独立截图不安装、不启动、不切前台。
  assert.equal(h.calls.spawn.some((spec) => ['install', 'monkey', 'am', 'dumpsys'].some((token) => spec.argv.includes(token))), false)
  assert.equal(h.fs.files[`${ROOT}/out/shot.png`].length, PNG_BYTES.length)
  assert.equal(value.evidence[0].digest, createHash('sha256').update(PNG_BYTES).digest('hex'))
})

test('无观测截图显式 serial 的批准理由只描述该目标，且批准前零 adb', async () => {
  const h = harness({ devicesOut: TWO_ONLINE, getpropBySerial: GETPROPS_BY_SERIAL, dirs: [ROOT, `${ROOT}/out`] })
  const value = await h.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', serial: PHYSICAL_SERIAL, output: 'out/physical.png' }, h.exec)
  assert.equal(value.status, 'succeeded', JSON.stringify(value))
  assert.equal(value.target.serial, PHYSICAL_SERIAL)
  const reason = h.calls.approvals[0].reason
  assert.match(reason, new RegExp(PHYSICAL_SERIAL))
  assert.match(reason, /no automatic target selection/)
  assert.doesNotMatch(reason, /only online physical|only online emulator|session target/)
  assert.equal(h.calls.approvals[0].spawnCountAtRequest, 0, '批准前不得运行任何 adb')
  // 批准文案写的是“只会确认这台”，实际也只探测这台，不把另一台在线设备拉进本次调用。
  assert.equal(
    h.calls.spawn.some((spec) => spec.argv.includes('getprop') && spec.argv.includes('emulator-5554')),
    false,
  )
})

test('显式坏 observation 或 serial 不匹配时零截图，也不自动回退', async () => {
  const h = harness({ dirs: [ROOT, `${ROOT}/out`] })
  const discovered = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, h.exec)
  const baseline = h.calls.spawn.length
  const approvals = h.calls.approvals.length

  const unknown = await h.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', observationId: 'obs-missing', output: 'out/a.png' }, h.exec)
  assert.equal(unknown.status, 'blocked')
  assert.equal(unknown.error.code, 'TARGET_REQUIRED')
  assert.equal(h.calls.spawn.length, baseline, '坏观测不能触发自动发现')
  assert.equal(h.calls.approvals.length, approvals)

  const mismatch = await h.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', observationId: discovered.observationId, serial: 'other-device', output: 'out/b.png' }, h.exec)
  assert.equal(mismatch.status, 'blocked')
  assert.equal(mismatch.error.code, 'TARGET_CHANGED')
  assert.equal(h.calls.spawn.length, baseline)
  assert.equal(h.calls.approvals.length, approvals)

  const other = { ...h.exec, agent: { id: 'caller-b', session: { header: { id: 'caller-b', cwd: ROOT } } } }
  const foreign = await h.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', observationId: discovered.observationId, output: 'out/c.png' }, other)
  assert.equal(foreign.status, 'blocked')
  assert.match(foreign.error.message, /another caller/)
  assert.equal(h.calls.spawn.length, baseline)
  assert.equal(h.calls.approvals.length, approvals)

  // 有效观测仍可用，并记录来源。
  const ok = await h.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', observationId: discovered.observationId, output: 'out/ok.png' }, h.exec)
  assert.equal(ok.status, 'succeeded', JSON.stringify(ok))
  assert.equal(ok.target.source, 'observation')
})

test('批准被拒/不可用/取消时零 adb，批准后目标变化时不执行任何截图命令', async () => {
  for (const [approval, expected] of [
    ['rejected', { status: 'blocked', code: 'APPROVAL_REJECTED' }],
    ['unavailable', { status: 'blocked', code: 'APPROVAL_UNAVAILABLE' }],
    ['cancelled', { status: 'cancelled', code: undefined }],
  ]) {
    const refused = harness({ approval, dirs: [ROOT, `${ROOT}/out`] })
    const denied = await refused.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/a.png' }, refused.exec)
    assert.equal(denied.status, expected.status, JSON.stringify(denied))
    if (expected.code !== undefined) assert.equal(denied.error.code, expected.code)
    assert.equal(refused.calls.approvals.length, 1)
    assert.equal(refused.calls.spawn.length, 0, `${approval}: 拒绝/不可用/取消必须在任何 adb 之前结束`)
  }

  const changed = harness({ dirs: [ROOT, `${ROOT}/out`] })
  const discovered = await changed.tools[DEVICE_TOOL].execute({ action: 'discover', serial: 'emulator-5554' }, changed.exec)
  changed.state.devicesOut = DEVICES_L.replace('transport_id:1', 'transport_id:7')
  const before = changed.calls.spawn.length
  const value = await changed.tools[DEVICE_TOOL].execute(
    { action: 'screenshot', observationId: discovered.observationId, output: 'out/b.png' }, changed.exec)
  assert.equal(value.status, 'blocked')
  assert.equal(value.error.code, 'TARGET_CHANGED')
  assert.match(value.error.message, /transport changed/)
  assert.equal(spawnMatching(changed, 'screencap'), undefined)
  assert.equal(spawnMatching(changed, 'pull'), undefined)
  assert.equal(changed.calls.spawn.length > before, true)
})

test('截图失败模式：非零退出、空产物、旧产物与清理失败都如实报告', async () => {
  const screencapFailed = harness({ dirs: [ROOT, `${ROOT}/out`], screencapExitCode: 1 })
  const screencap = await screencapFailed.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/a.png' }, screencapFailed.exec)
  assert.equal(screencap.status, 'failed')
  assert.match(screencap.error.message, /screencap exited with 1/)
  assert.equal(spawnMatching(screencapFailed, 'pull'), undefined)
  assert.notEqual(spawnMatching(screencapFailed, 'rm'), undefined, '失败后仍清理设备副本')
  assert.equal(screencap.cleanup, 'completed')

  const pullFailed = harness({ dirs: [ROOT, `${ROOT}/out`], pullExitCode: 1 })
  const pull = await pullFailed.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/b.png' }, pullFailed.exec)
  assert.equal(pull.status, 'failed')
  assert.match(pull.error.message, /could not pull the screenshot/)
  assert.equal(pullFailed.fs.files[`${ROOT}/out/b.png`], undefined)
  assert.equal(pull.cleanup, 'completed')

  const empty = harness({ dirs: [ROOT, `${ROOT}/out`], pullEmpty: true })
  const emptyValue = await empty.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/c.png' }, empty.exec)
  assert.equal(emptyValue.status, 'failed')
  assert.match(emptyValue.error.message, /empty/)

  const existing = harness({ dirs: [ROOT, `${ROOT}/out`], files: { [`${ROOT}/out/old.png`]: Buffer.from('old') } })
  const old = await existing.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/old.png' }, existing.exec)
  assert.equal(old.status, 'blocked')
  assert.equal(old.error.code, 'TARGET_CHANGED')
  assert.match(old.error.message, /already exists/)
  assert.equal(spawnMatching(existing, 'screencap'), undefined)
  assert.equal(spawnMatching(existing, 'pull'), undefined)
  assert.equal(old.cleanup, 'not-needed')
  assert.equal(existing.fs.files[`${ROOT}/out/old.png`].toString(), 'old', '旧产物未被覆盖')

  const cleanupFailed = harness({ dirs: [ROOT, `${ROOT}/out`], rmExitCode: 1 })
  const failedCleanup = await cleanupFailed.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/d.png' }, cleanupFailed.exec)
  assert.equal(failedCleanup.status, 'failed')
  assert.equal(failedCleanup.error.code, 'CLEANUP_FAILED')
  assert.equal(failedCleanup.cleanup, 'failed')
  assert.equal(cleanupFailed.fs.files[`${ROOT}/out/d.png`].length, PNG_BYTES.length)
})

test('配置 serverEndpoint 时探测/截图/清理落在同一个 adb endpoint', async () => {
  const endpoint = 'tcp:127.0.0.1:5039'
  const h = harness({ serverEndpoint: endpoint, dirs: [ROOT, `${ROOT}/out`] })
  const value = await h.tools[DEVICE_TOOL].execute({ action: 'screenshot', output: 'out/shot.png' }, h.exec)
  assert.equal(value.status, 'succeeded', JSON.stringify(value))
  const commands = h.calls.spawn.filter((spec) => spec.argv[0] === '/usr/bin/adb')
  assert.ok(commands.length >= 5, JSON.stringify(commands.map((spec) => spec.argv)))
  for (const call of commands) {
    assert.equal(call.argv[1], '-L')
    assert.equal(call.argv[2], endpoint)
  }
  const key = targetSelectionKey(h.exec, { adbPath: '/usr/bin/adb', serverEndpoint: endpoint })
  assert.equal(key, targetSelectionKey(h.exec, { adbPath: '/usr/bin/adb', serverEndpoint: endpoint }))
  assert.notEqual(key, targetSelectionKey(h.exec, { adbPath: '/usr/bin/adb' }))
  const other = { agent: { id: 'caller-b', session: { header: { id: 'caller-b' } } }, signal: h.exec.signal }
  assert.notEqual(key, targetSelectionKey(other, { adbPath: '/usr/bin/adb', serverEndpoint: endpoint }))
})

test('显式 serial 建立会话目标，后续无 serial 调用优先复用', async () => {
  const h = harness({ devicesOut: TWO_ONLINE, getpropBySerial: GETPROPS_BY_SERIAL })
  const explicit = await h.tools[DEVICE_TOOL].execute({ action: 'discover', serial: PHYSICAL_SERIAL }, h.exec)
  assert.equal(explicit.status, 'succeeded', JSON.stringify(explicit))
  assert.equal(explicit.source, 'explicit-serial')
  const auto = await h.tools[DEVICE_TOOL].execute({ action: 'discover' }, h.exec)
  assert.equal(auto.status, 'succeeded', JSON.stringify(auto))
  assert.equal(auto.source, 'session')
  assert.equal(auto.identity.serial, PHYSICAL_SERIAL)
})
