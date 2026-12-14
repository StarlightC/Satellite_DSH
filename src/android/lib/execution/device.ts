/**
 * Android 设备：身份观测、进程内互斥与部署。
 *
 * 能力边界（本地路线，依据规格与代码，如实声明）：
 * - 身份来自**一次快照**（`adb devices -l` + 设备属性）加"每个变更动作之前的立即复核"；
 *   本轮**没有**实现长期 `track-devices` 观察进程，因此空闲期间设备被换掉不会主动告警，
 *   只能在下一个变更动作被拒时发现。这一点已记录在剩余规格里。
 * - 互斥只保证**当前 Android 执行实例内**同一目标串行；不提供跨进程/跨 Host 排他。
 * - 只操作明确指定的 serial；绝不退回"默认第一台设备"。
 */

import type {
  ApprovalLike, OperationOutcome, PolicyLike, SandboxLike, ScopedExecution, SubprocessLike,
} from './contracts.js'
import {
  ArgumentError, blocked, cancelled, effectUnknown, failed, outcome, policyKey, rejectUnknownKeys, requireEnum,
  requireInteger, requireRelativePath, requireText, resolvePolicy,
} from './contracts.js'
import type { SandboxMode } from './contracts.js'
import { runBounded, terminateBounded } from './process.js'
import type { BoundedRunOutcome } from './process.js'

export const DEVICE_TOOL = 'satellite_android_device'
export const OBSERVATION_TTL_MS = 5 * 60 * 1000

export interface DeviceIdentity {
  readonly world: 'host-shared-v1'
  readonly adbPath: string
  readonly serverEndpoint: string
  /** 本次快照的随机标识；不是外部 server epoch/lease。 */
  readonly generation: string
  readonly serial: string
  readonly transportId: string
  readonly state: 'device' | 'offline' | 'unauthorized' | 'unknown'
  readonly bootSerial?: string
  readonly buildFingerprint?: string
  readonly product?: string
  readonly model?: string
}

export interface DeviceObservation {
  readonly id: string
  readonly ownerId: string
  readonly identity: DeviceIdentity
  readonly observedAt: string
  readonly expiresAt: number
  readonly digest: string
}

export type IdentityCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** `adb devices -l` 的一行；只保留真实解析到的字段。 */
export interface AdbDeviceEntry {
  readonly serial: string
  readonly state: string
  readonly transportId?: string
  readonly product?: string
  readonly model?: string
  readonly device?: string
}

/** 设备类别：与原版一致，`emulator-*` 是模拟器，其余（USB/TCP）按物理设备处理。 */
export type DeviceKind = 'physical' | 'emulator'

export function deviceKind(serial: string): DeviceKind {
  return serial.startsWith('emulator-') ? 'emulator' : 'physical'
}

/** `adb devices -l` 的解析：只认真正有意义的行，其他如实忽略。 */
export function parseAdbDevicesL(text: string): readonly AdbDeviceEntry[] {
  const devices: AdbDeviceEntry[] = []
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (line.startsWith('List of devices attached')) continue
    const [serial, state, ...rest] = line.split(/\s+/u)
    if (!serial || !state) continue
    const extra: Record<string, string> = {}
    for (const entry of rest) {
      const index = entry.indexOf(':')
      if (index <= 0) continue
      extra[entry.slice(0, index)] = entry.slice(index + 1)
    }
    devices.push({
      serial,
      state,
      ...(extra.transport_id ? { transportId: extra.transport_id } : {}),
      ...(extra.product ? { product: extra.product } : {}),
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.device ? { device: extra.device } : {}),
    })
  }
  return devices
}

/** `adb shell getprop` 的 `[name]: [value]` 行解析。 */
export function parseGetprop(text: string): Readonly<Record<string, string>> {
  const props: Record<string, string> = {}
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    const match = /^\[([^\]]+)\]: \[(.*)\]$/u.exec(raw.trim())
    if (match === null) continue
    props[match[1] as string] = match[2] as string
  }
  return props
}

/** 在线但本次探测没能得到完整身份的条目；原因与命令失败/输出截断分开保留。 */
export interface DeviceUnavailable {
  readonly serial: string
  readonly kind: DeviceKind
  readonly state: string
  readonly reason: string
}

/** 一次枚举的可审计状态：所有附着的设备 + 本次确认的候选 + 不可用原因。 */
export interface DeviceEnumeration {
  readonly attached: readonly {
    readonly serial: string
    readonly state: string
    readonly kind: DeviceKind
  }[]
  /** 只含本次探测确认有完整身份的在线设备；未探测的在线条目只出现在 attached。 */
  readonly eligible: {
    readonly physical: readonly string[]
    readonly emulator: readonly string[]
  }
  readonly unavailable: readonly DeviceUnavailable[]
}

function entryTransport(entry: AdbDeviceEntry): string {
  return entry.transportId ?? entry.serial
}

function entryKey(entry: AdbDeviceEntry): string {
  return `${entry.serial}\u0000${entryTransport(entry)}`
}

type DeviceProbe =
  | { readonly ok: true; readonly identity: DeviceIdentity }
  | { readonly ok: false; readonly outcome: OperationOutcome; readonly reason: string; readonly fatal: boolean }

/**
 * 按**本次探测结果**区分候选：只有完整身份算 eligible；在线但探测失败/身份
 * 不完整的条目进入 unavailable 并保留原因，而不是按 `adb devices -l` 的在线
 * 计数。未提供 probes 时只回退到"在线"视图（不用于自动选择）。
 */
export function enumerateDevices(
  entries: readonly AdbDeviceEntry[],
  probes?: ReadonlyMap<string, DeviceProbe>,
): DeviceEnumeration {
  const attached = entries.map((entry) => ({
    serial: entry.serial,
    state: entry.state,
    kind: deviceKind(entry.serial),
  }))
  const physical: string[] = []
  const emulator: string[] = []
  const unavailable: DeviceUnavailable[] = []
  for (const entry of entries) {
    if (entry.state !== 'device') continue
    const kind = deviceKind(entry.serial)
    const probe = probes?.get(entryKey(entry))
    if (probes === undefined) {
      (kind === 'physical' ? physical : emulator).push(entry.serial)
      continue
    }
    if (probe === undefined) continue
    if (probe.ok) {
      (kind === 'physical' ? physical : emulator).push(entry.serial)
    } else {
      unavailable.push({ serial: entry.serial, kind, state: entry.state, reason: probe.reason })
    }
  }
  return { attached, eligible: { physical, emulator }, unavailable }
}

/** 身份摘要：固定字段顺序，含 server endpoint 与 transport，避免"serial 相同即同一台"。 */
export function identityDigest(sha256: (text: string) => string, identity: DeviceIdentity): string {
  return sha256(JSON.stringify([
    identity.world, identity.adbPath, identity.serverEndpoint, identity.serial, identity.transportId,
    identity.state, identity.bootSerial ?? null, identity.buildFingerprint ?? null,
  ]))
}

/** 逐字段比较：serial 相同但 transport/属性变化视为不同实例。 */
export function sameInstance(a: DeviceIdentity, b: DeviceIdentity): IdentityCheck {
  if (a.serial !== b.serial) return { ok: false, reason: `serial changed: ${a.serial} → ${b.serial}` }
  if (a.transportId !== b.transportId) return { ok: false, reason: `transport changed: ${a.transportId} → ${b.transportId}` }
  if (a.serverEndpoint !== b.serverEndpoint) return { ok: false, reason: 'adb server endpoint changed' }
  if ((a.bootSerial ?? '') !== (b.bootSerial ?? '')) return { ok: false, reason: 'boot serial changed' }
  if ((a.buildFingerprint ?? '') !== (b.buildFingerprint ?? '')) return { ok: false, reason: 'build fingerprint changed' }
  if (b.state !== 'device') return { ok: false, reason: `device state is ${b.state}` }
  return { ok: true }
}

/** `dumpsys activity activities` 里的前台包名；解析不出来就是不知道，不猜。 */
export function parseForegroundPackage(text: string): string | undefined {
  const patterns = [
    /mResumedActivity: ActivityRecord\{[^}]*\bu\d+\s+([A-Za-z0-9_.]+)\//u,
    /topResumedActivity=ActivityRecord\{[^}]*\bu\d+\s+([A-Za-z0-9_.]+)\//u,
    /mFocusedApp=AppWindowToken\{[^}]*\s([A-Za-z0-9_.]+)\//u,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match?.[1]) return match[1]
  }
  return undefined
}

/** 组件实例内的互斥：busy 立即拒绝，不排队。 */
export function createDeviceLock() {
  const held = new Set<string>()
  return {
    tryAcquire(key: string): boolean {
      if (held.has(key)) return false
      held.add(key)
      return true
    },
    release(key: string): void {
      held.delete(key)
    },
    held(key: string): boolean {
      return held.has(key)
    },
    size(): number {
      return held.size
    },
  }
}

export function lockKey(identity: DeviceIdentity): string {
  return [identity.world, identity.adbPath, identity.serverEndpoint, identity.serial].join('|')
}

/**
 * 会话目标记忆：与原版一致，只按调用方会话 + adb world 记住一个目标。
 * 记忆里缓存的是**身份**，不是批准；每次解析仍重新探测并在动作前复核。
 * 不提供跨进程/跨 Host 共享，也不设全局默认设备。
 */
export function createDeviceTargetMemory() {
  const selected = new Map<string, DeviceIdentity>()
  return {
    remember(key: string, identity: DeviceIdentity): void {
      selected.set(key, identity)
    },
    recall(key: string): DeviceIdentity | undefined {
      return selected.get(key)
    },
    forget(key: string): void {
      selected.delete(key)
    },
    size(): number {
      return selected.size
    },
  }
}

/** 会话目标记忆的键：调用方 owner + session + adb world（world/adbPath/serverEndpoint）。 */
export function targetSelectionKey(
  exec: ScopedExecution,
  world: { readonly adbPath: string; readonly serverEndpoint?: string },
): string {
  const session = exec.agent?.session as { readonly header?: { readonly id?: string } } | undefined
  return JSON.stringify([
    exec.agent?.id ?? 'unknown',
    session?.header?.id ?? 'unknown',
    'host-shared-v1',
    world.adbPath,
    world.serverEndpoint ?? 'default',
  ])
}

/** 只读的会话查找面：用于把一个子会话回溯到根会话（不依赖具体 SessionStore 类型）。 */
export interface SessionLookupLike {
  get?(id: string): { readonly header?: { readonly id?: unknown; readonly parentSession?: unknown } } | undefined
}

/**
 * 审批复用键：根会话 + 宿主平台 + adb world + 动作类型 + 目标。
 * 平台或 adb world 变化时旧键自然不再命中，等价于 grant 失效。
 */
export function approvalGrantKey(params: {
  readonly rootSession: string
  readonly platformId: string
  readonly world: { readonly adbPath: string; readonly serverEndpoint?: string }
  readonly actionType: string
  readonly target?: string
}): string {
  return JSON.stringify([
    params.rootSession,
    params.platformId,
    'host-shared-v1',
    params.world.adbPath,
    params.world.serverEndpoint ?? 'default',
    params.actionType,
    params.target ?? '',
  ])
}

/**
 * 会话审批 grant 表：按根会话分组，只保存 allowed-once 的结果。
 * 与观测表同一模式：属于当前 Android 执行实例，卸载即失效，不做跨进程共享。
 */
export function createSessionGrantStore() {
  const grants = new Map<string, Set<string>>()
  return {
    has(rootSession: string, key: string): boolean {
      return grants.get(rootSession)?.has(key) ?? false
    },
    add(rootSession: string, key: string): void {
      const keys = grants.get(rootSession) ?? new Set<string>()
      keys.add(key)
      grants.set(rootSession, keys)
    },
    forget(rootSession: string, key: string): void {
      const keys = grants.get(rootSession)
      if (!keys) return
      keys.delete(key)
      if (keys.size === 0) grants.delete(rootSession)
    },
    /** 会话结束：该根会话及其子会话共享的 grant 全部失效。 */
    clearSession(rootSession: string): void {
      grants.delete(rootSession)
    },
    clear(): void {
      grants.clear()
    },
    size(): number {
      let total = 0
      for (const keys of grants.values()) total += keys.size
      return total
    },
  }
}

export type SessionGrantStore = ReturnType<typeof createSessionGrantStore>

/**
 * 根会话身份：沿 `header.parentSession` 回溯；能取到父 Session 时继续向上。
 * 取不到父 Session 时仍以已知的父会话 id 作键（子代理共享根 grant 的最低保障）。
 */
export function rootSessionOf(
  exec: ScopedExecution,
  sessions?: SessionLookupLike,
): { readonly id: string; readonly session?: unknown } {
  const own = exec.agent?.session as
    | { readonly header?: { readonly id?: unknown; readonly parentSession?: unknown } }
    | undefined
  let id = typeof own?.header?.id === 'string' ? own.header.id : exec.agent?.id ?? 'unknown'
  let session: unknown = own
  let parent = own?.header?.parentSession
  const seen = new Set<string>([id])
  for (let hop = 0; hop < 32 && typeof parent === 'string' && parent.length > 0 && !seen.has(parent); hop += 1) {
    seen.add(parent)
    id = parent
    const looked = sessions?.get?.(parent)
    session = looked
    parent = looked?.header?.parentSession
  }
  return { id, ...(session !== undefined ? { session } : {}) }
}

/** 观测表：与构建观测同一套语义（不透明 id、按调用方隔离、会过期）。 */
export function createDeviceObservationStore(
  now: () => number,
  randomId: () => string,
  ttlMs = OBSERVATION_TTL_MS,
) {
  const entries = new Map<string, DeviceObservation>()
  const lookup = (id: string): { ok: true; observation: DeviceObservation } | { ok: false; code: 'TARGET_REQUIRED' | 'TARGET_CHANGED'; message: string } => {
    const observation = entries.get(id)
    if (!observation) return { ok: false, code: 'TARGET_REQUIRED', message: 'unknown device observation id' }
    if (observation.expiresAt <= now()) {
      entries.delete(id)
      return { ok: false, code: 'TARGET_CHANGED', message: 'device observation expired; discover again' }
    }
    return { ok: true, observation }
  }
  return {
    put(ownerId: string, identity: DeviceIdentity, digest: string): DeviceObservation {
      const observation: DeviceObservation = Object.freeze({
        id: randomId(), ownerId, identity, observedAt: new Date(now()).toISOString(),
        expiresAt: now() + ttlMs, digest,
      })
      entries.set(observation.id, observation)
      return observation
    },
    get: lookup,
    getFor(id: string, ownerId: string) {
      const found = lookup(id)
      if (!found.ok) return found
      if (found.observation.ownerId !== ownerId) {
        return { ok: false as const, code: 'TARGET_CHANGED' as const, message: 'device observation belongs to another caller' }
      }
      return found
    },
    size(): number {
      return entries.size
    },
  }
}

/* --------------------------------------------------------------- adb 调用 */

export interface DeviceDeps {
  readonly services: {
    readonly sandbox: SandboxLike
    readonly subprocess: SubprocessLike
    readonly approval: ApprovalLike
    readonly sandboxPolicy: PolicyLike
  }
  readonly binding: { readonly root: string; readonly mode: SandboxMode; readonly workspaceRoot: string; readonly sessionId?: string }
  readonly exec: ScopedExecution
  readonly config: {
    readonly adbPath: string
    readonly serverEndpoint?: string
    readonly operationTimeoutMs: number
    readonly outputMaxBytes: number
  }
}

/** 固定 adb 前缀：server endpoint 与目标选择都由已核对的观测提供。 */
export function adbArgv(config: DeviceDeps['config'], target?: { serial?: string; transportId?: string }): string[] {
  const argv = [config.adbPath]
  if (config.serverEndpoint) argv.push('-L', config.serverEndpoint)
  if (target?.serial) argv.push('-s', target.serial)
  return argv
}

function runFailure(action: string, run: BoundedRunOutcome): OperationOutcome | undefined {
  if (run.ok) return undefined
  if (run.failure.kind === 'cancelled') return cancelled(action, 'not-needed')
  return blocked(action, 'CAPABILITY_UNAVAILABLE', run.failure.message ?? 'execution unavailable')
}

/** 执行一次 adb 调用；argv 由调用方给出，且只允许固定的子命令形状。 */
export async function adbRun(
  deps: DeviceDeps,
  args: readonly string[],
  action: string,
  target?: { serial?: string; transportId?: string },
): Promise<{ ok: true; text: string; stdout: string; stderr: string; truncated: boolean; exitCode: number | null; signal: string | null } | { ok: false; outcome: OperationOutcome }> {
  const { services, binding, exec, config } = deps
  const run = await runBounded(services, {
    executable: config.adbPath,
    args: [...adbArgv(config, target).slice(1), ...args],
    cwd: binding.root,
    mode: binding.mode,
    workspaceRoot: binding.workspaceRoot,
    ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
    timeoutMs: config.operationTimeoutMs,
    outputMaxBytes: config.outputMaxBytes,
  }, exec.signal)
  const failure = runFailure(action, run)
  if (failure) return { ok: false, outcome: failure }
  if (!run.ok) return { ok: false, outcome: blocked(action, 'CAPABILITY_UNAVAILABLE', 'execution unavailable') }
  const { result } = run
  const output = {
    stdout: result.stdout.text, stderr: result.stderr.text,
    truncated: result.stdout.truncated || result.stderr.truncated,
    exitCode: result.exitCode, signal: result.signal,
  }
  if (result.failureDetail !== undefined || result.aborted || result.timedOut || result.signal !== null) {
    const diagnosis = result.failureDetail !== undefined || (!result.aborted && !result.timedOut && result.signal !== null)
      ? effectUnknown(action, 'EFFECT_UNKNOWN', result.failureDetail ?? `adb terminated by ${result.signal}; effects are unconfirmed. No automatic retry.`)
      : result.aborted
        ? cancelled(action, result.cleanup === 'completed' ? 'completed' : 'failed')
        : failed(action, 'TIMEOUT', 'adb did not finish before its deadline')
    return { ok: false, outcome: { ...diagnosis, ...output, cleanup: result.cleanup } }
  }
  // text remains stdout-only for existing device/capture/journey parsers.
  return { ok: true, text: output.stdout, ...output }
}

/** 解析设备属性；`ro.boot.serialno`/`ro.serialno` 都没有时身份不可用。 */
export function identityFromProbe(params: {
  adbPath: string
  serverEndpoint: string
  generation: string
  serial: string
  transportId?: string
  state: string
  props: Readonly<Record<string, string>>
  product?: string
  model?: string
}): DeviceIdentity | string {
  const bootSerial = params.props['ro.boot.serialno'] || params.props['ro.serialno']
  if (!bootSerial) return 'device reported neither ro.boot.serialno nor ro.serialno'
  const state = ['device', 'offline', 'unauthorized'].includes(params.state)
    ? (params.state as DeviceIdentity['state'])
    : 'unknown'
  return Object.freeze({
    world: 'host-shared-v1',
    adbPath: params.adbPath,
    serverEndpoint: params.serverEndpoint,
    generation: params.generation,
    serial: params.serial,
    transportId: params.transportId ?? params.serial,
    state,
    bootSerial,
    ...(params.props['ro.build.fingerprint'] ? { buildFingerprint: params.props['ro.build.fingerprint'] } : {}),
    ...(params.product ? { product: params.product } : {}),
    ...(params.model ? { model: params.model } : {}),
  })
}

/** 目标选择失败时额外带上枚举状态/候选，供调用方区分“零设备”和“多候选”。 */
export type DeviceSelectionFailure = OperationOutcome & {
  readonly enumeration?: DeviceEnumeration
  readonly candidates?: readonly string[]
}

export type DeviceSelectionSource =
  | 'explicit-serial'
  | 'session'
  | 'physical-priority'
  | 'single-emulator-priority'

export interface DeviceTargetSelection {
  readonly identity: DeviceIdentity
  readonly source: DeviceSelectionSource
  readonly enumeration: DeviceEnumeration
}

function adbStderrTail(stderr: string): string {
  const tail = stderr.trim().slice(-512)
  return tail.length > 0 ? `: ${tail}` : ''
}

/** adb 调用本身失败（非零退出）不能被当成“没有设备”。 */
function adbNonZero(action: string, run: { readonly exitCode: number | null; readonly stderr: string }, what: string): OperationOutcome | undefined {
  if (run.exitCode === 0) return undefined
  return blocked(action, 'CAPABILITY_UNAVAILABLE', `${what} exited with ${run.exitCode}${adbStderrTail(run.stderr)}`)
}

/** 探测一个已在 `adb devices -l` 里确认在线的条目；不替调用方挑设备。 */
async function probeDeviceEntry(
  deps: DeviceDeps,
  entry: AdbDeviceEntry,
  generation: string,
): Promise<DeviceProbe> {
  if (entry.state !== 'device') {
    const reason = `device ${entry.serial} is ${entry.state}`
    return { ok: false, outcome: blocked('device.discover', 'TARGET_REQUIRED', reason), reason, fatal: true }
  }
  const props = await adbRun(deps, ['shell', 'getprop'], 'device.discover', { serial: entry.serial })
  if (!props.ok) {
    return { ok: false, outcome: props.outcome, reason: props.outcome.error?.message ?? 'adb getprop failed', fatal: true }
  }
  const propsFailure = adbNonZero('device.discover', props, `"adb -s ${entry.serial} shell getprop"`)
  if (propsFailure) {
    return { ok: false, outcome: propsFailure, reason: propsFailure.error?.message ?? 'adb getprop failed', fatal: true }
  }
  // 截断可能正好切掉身份字段：这是枚举/能力问题，不是“属性不完整”或零候选。
  if (props.truncated) {
    const reason = `"adb -s ${entry.serial} shell getprop" output was truncated; the device identity is unverified`
    return { ok: false, outcome: blocked('device.discover', 'CAPABILITY_UNAVAILABLE', reason), reason, fatal: true }
  }
  const identity = identityFromProbe({
    adbPath: deps.config.adbPath,
    serverEndpoint: deps.config.serverEndpoint ?? 'default',
    generation,
    serial: entry.serial,
    ...(entry.transportId !== undefined ? { transportId: entry.transportId } : {}),
    state: entry.state,
    props: parseGetprop(props.text),
    ...(entry.product !== undefined ? { product: entry.product } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
  })
  if (typeof identity === 'string') {
    // getprop 本身成功、只是缺少身份字段：这是可保留原因的普通候选不可用，
    // 不应让选择退回“第一台设备”，也不等同于命令/能力失败。
    return { ok: false, outcome: blocked('device.discover', 'CAPABILITY_UNAVAILABLE', identity), reason: identity, fatal: false }
  }
  return { ok: true, identity }
}

/**
 * 观测一台明确指定的设备。
 * `serial` 必须由调用方给出：本函数不会替调用方挑第一台设备。
 */
export async function observeDevice(
  deps: DeviceDeps,
  serial: string,
  generation: string,
): Promise<{ ok: true; identity: DeviceIdentity } | { ok: false; outcome: OperationOutcome }> {
  const list = await adbRun(deps, ['devices', '-l'], 'device.discover')
  if (!list.ok) return { ok: false, outcome: list.outcome }
  const listFailure = adbNonZero('device.discover', list, '"adb devices -l"')
  if (listFailure) return { ok: false, outcome: listFailure }
  if (list.truncated) {
    return {
      ok: false,
      outcome: blocked('device.discover', 'CAPABILITY_UNAVAILABLE', '"adb devices -l" output was truncated; the device enumeration is incomplete'),
    }
  }
  const devices = parseAdbDevicesL(list.text)
  if (devices.length === 0) {
    return { ok: false, outcome: blocked('device.discover', 'TARGET_REQUIRED', 'no devices are attached to this adb server') }
  }
  const matches = devices.filter((entry) => entry.serial === serial)
  if (matches.length === 0) {
    return { ok: false, outcome: blocked('device.discover', 'TARGET_REQUIRED', `device is not attached: ${serial}`) }
  }
  if (matches.length > 1) {
    return { ok: false, outcome: blocked('device.discover', 'TARGET_AMBIGUOUS', `adb reported ${matches.length} entries for ${serial}`) }
  }
  const probe = await probeDeviceEntry(deps, matches[0] as AdbDeviceEntry, generation)
  if (!probe.ok) return { ok: false, outcome: probe.outcome }
  return { ok: true, identity: probe.identity }
}

/**
 * 解析本次要操作的目标：显式 serial 保持原语义；否则逐台探测在线设备的完整身份，
 * 再按原版的会话目标 → 唯一完整 physical → 无 physical 时唯一完整 emulator 选择。
 * 多个同类有效候选、零候选或身份不完整都失败关闭，绝不退回“第一台设备”。
 */
export async function discoverDeviceTarget(
  deps: DeviceDeps,
  memory: ReturnType<typeof createDeviceTargetMemory>,
  key: string,
  serial: string | undefined,
  generation: string,
): Promise<{ ok: true; selection: DeviceTargetSelection } | { ok: false; outcome: DeviceSelectionFailure }> {
  const list = await adbRun(deps, ['devices', '-l'], 'device.discover')
  if (!list.ok) return { ok: false, outcome: list.outcome }
  const listFailure = adbNonZero('device.discover', list, '"adb devices -l"')
  if (listFailure) return { ok: false, outcome: listFailure }
  // 不完整的清单不能用来证明“唯一设备”，也不能把缺失的条目当成零候选。
  if (list.truncated) {
    return {
      ok: false,
      outcome: blocked('device.discover', 'CAPABILITY_UNAVAILABLE', '"adb devices -l" output was truncated; the device enumeration is incomplete'),
    }
  }
  const entries = parseAdbDevicesL(list.text)
  const probes = new Map<string, DeviceProbe>()
  const fail = (value: OperationOutcome, extra: { candidates?: readonly string[] } = {}): { ok: false; outcome: DeviceSelectionFailure } => ({
    ok: false,
    outcome: {
      ...value,
      enumeration: enumerateDevices(entries, probes.size > 0 ? probes : undefined),
      ...(extra.candidates !== undefined ? { candidates: extra.candidates } : {}),
    },
  })

  if (serial !== undefined) {
    if (entries.length === 0) {
      return fail(blocked('device.discover', 'TARGET_REQUIRED', 'no devices are attached to this adb server'))
    }
    const matches = entries.filter((entry) => entry.serial === serial)
    if (matches.length === 0) {
      return fail(blocked('device.discover', 'TARGET_REQUIRED', `device is not attached: ${serial}`))
    }
    if (matches.length > 1) {
      return fail(blocked('device.discover', 'TARGET_AMBIGUOUS', `adb reported ${matches.length} entries for ${serial}`), {
        candidates: matches.map((entry) => `${entry.serial} (transport ${entryTransport(entry)})`),
      })
    }
    const entry = matches[0] as AdbDeviceEntry
    const probe = await probeDeviceEntry(deps, entry, generation)
    probes.set(entryKey(entry), probe)
    if (!probe.ok) return fail(probe.outcome)
    // 显式点名等同于原版的手动选择：它也建立本会话目标，后续无 serial 调用优先复用。
    memory.remember(key, probe.identity)
    return {
      ok: true,
      selection: { identity: probe.identity, source: 'explicit-serial', enumeration: enumerateDevices(entries, probes) },
    }
  }

  const online = entries.filter((entry) => entry.state === 'device')
  // 先逐台探测完整身份；命令失败/输出截断是真实的能力失败，不降级成“该设备不存在”。
  for (const entry of online) {
    const probe = await probeDeviceEntry(deps, entry, generation)
    probes.set(entryKey(entry), probe)
    if (!probe.ok && probe.fatal) return fail(probe.outcome)
  }
  const enumeration = enumerateDevices(entries, probes)
  const valid: { readonly entry: AdbDeviceEntry; readonly identity: DeviceIdentity }[] = []
  for (const entry of online) {
    const probe = probes.get(entryKey(entry))
    if (probe?.ok) valid.push({ entry, identity: probe.identity })
  }

  // 1) 有效的会话目标优先：同 serial + 同 transport 且仍在线、身份仍完整才复用。
  //    缓存失效时清除后重新选择；显式 observation 不经过这里，也绝不回退。
  const remembered = memory.recall(key)
  if (remembered !== undefined) {
    const entry = online.find((candidate) =>
      candidate.serial === remembered.serial
      && entryTransport(candidate) === remembered.transportId)
    const probe = entry === undefined ? undefined : probes.get(entryKey(entry))
    if (probe?.ok && sameInstance(remembered, probe.identity).ok) {
      return {
        ok: true,
        selection: { identity: probe.identity, source: 'session', enumeration },
      }
    }
    memory.forget(key)
  }

  const physical = valid.filter(({ entry }) => deviceKind(entry.serial) === 'physical')
  const emulators = valid.filter(({ entry }) => deviceKind(entry.serial) === 'emulator')
  const select = (candidate: { readonly entry: AdbDeviceEntry; readonly identity: DeviceIdentity }, source: DeviceSelectionSource) => {
    memory.remember(key, candidate.identity)
    return { ok: true as const, selection: { identity: candidate.identity, source, enumeration } }
  }

  // 2) 唯一完整 physical 优先。
  if (physical.length === 1) return select(physical[0] as { entry: AdbDeviceEntry; identity: DeviceIdentity }, 'physical-priority')
  if (physical.length > 1) {
    return fail(
      blocked('device.discover', 'TARGET_AMBIGUOUS', `multiple physical devices have a complete identity; choose an explicit serial: ${physical.map(({ entry }) => entry.serial).join(', ')}`),
      { candidates: physical.map(({ entry }) => entry.serial) },
    )
  }

  // 3) 没有 physical 时，唯一完整 emulator 可以自动选中。
  if (emulators.length === 1) return select(emulators[0] as { entry: AdbDeviceEntry; identity: DeviceIdentity }, 'single-emulator-priority')
  if (emulators.length > 1) {
    return fail(
      blocked('device.discover', 'TARGET_AMBIGUOUS', `multiple emulators have a complete identity; choose an explicit serial: ${emulators.map(({ entry }) => entry.serial).join(', ')}`),
      { candidates: emulators.map(({ entry }) => entry.serial) },
    )
  }

  // 4) 零候选：仍然带出 adb 实际看到的状态与不可用原因，不能伪装成“没有任何设备”。
  if (entries.length === 0) {
    return fail(blocked('device.discover', 'TARGET_REQUIRED', 'no devices are attached to this adb server'))
  }
  if (online.length === 0) {
    const states = entries.map((entry) => `${entry.serial} ${entry.state}`).join(', ')
    return fail(blocked('device.discover', 'TARGET_REQUIRED', `no eligible device (state must be "device"); adb reports: ${states}`))
  }
  const reasons = enumeration.unavailable
    .map((entry) => `${entry.serial} (${entry.kind}, ${entry.state}): ${entry.reason}`)
    .join('; ')
  return fail(blocked(
    'device.discover',
    'CAPABILITY_UNAVAILABLE',
    `no device with a complete identity is available${reasons.length > 0 ? `: ${reasons}` : ''}`,
  ))
}

/** 变更动作之前的立即复核：任何字段变化都要求新的观测与批准。 */
export async function verifyDevice(deps: DeviceDeps, expected: DeviceIdentity): Promise<IdentityCheck> {
  const probe = await observeDevice(deps, expected.serial, expected.generation)
  if (!probe.ok) return { ok: false, reason: probe.outcome.error?.message ?? 'device re-probe failed' }
  return sameInstance(expected, probe.identity)
}

/* ------------------------------------------------------------------ 部署 */

export interface DeviceRequest {
  readonly action: 'discover' | 'install' | 'launch' | 'foreground' | 'screenshot'
  readonly serial?: string
  readonly observationId?: string
  readonly artifact?: string
  readonly applicationId?: string
  /** screenshot only：工作区内的新 PNG 路径。 */
  readonly output?: string
}

export function parseDeviceRequest(args: Record<string, unknown>): DeviceRequest {
  rejectUnknownKeys(args, ['action', 'serial', 'observationId', 'artifact', 'applicationId', 'output'])
  const action = requireEnum(args.action, 'action', ['discover', 'install', 'launch', 'foreground', 'screenshot'] as const)
  const serial = args.serial === undefined ? undefined : requireText(args.serial, 'serial', 128)
  if (action === 'discover') {
    if (args.observationId !== undefined || args.artifact !== undefined || args.applicationId !== undefined || args.output !== undefined) {
      throw new ArgumentError('discover does not take observationId, artifact, applicationId or output')
    }
    return serial === undefined ? { action } : { action, serial }
  }
  if (action === 'screenshot') {
    if (args.artifact !== undefined || args.applicationId !== undefined) {
      throw new ArgumentError('screenshot does not take artifact or applicationId; it captures the current screen only')
    }
    const output = requireRelativePath(args.output, 'output')
    const observationId = args.observationId === undefined
      ? undefined
      : requireText(args.observationId, 'observationId', 128)
    return {
      action,
      output,
      ...(serial !== undefined ? { serial } : {}),
      ...(observationId !== undefined ? { observationId } : {}),
    }
  }
  // 其余动作必须在显式目标上执行：serial 与观测 id 都必需。
  const explicitSerial = requireText(args.serial, 'serial', 128)
  const observationId = requireText(args.observationId, 'observationId', 128)
  if (args.output !== undefined) throw new ArgumentError(`output is only valid for screenshot, not for ${action}`)
  if (action === 'install') {
    const artifact = requireText(args.artifact, 'artifact', 1024)
    return { action, serial: explicitSerial, observationId, artifact: requireArtifactPath(artifact) }
  }
  const applicationId = requireText(args.applicationId, 'applicationId', 255)
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(applicationId)) {
    throw new ArgumentError('applicationId must be a reverse-DNS package name')
  }
  return { action, serial: explicitSerial, observationId, applicationId }
}

/** 产物只接受工作区内的相对路径；绝对路径与上跳一律拒绝。 */
function requireArtifactPath(value: string): string {
  if (value.startsWith('/') || value.includes('\\')) throw new ArgumentError('artifact must be a workspace-relative path')
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ArgumentError('artifact must not contain empty, "." or ".." segments')
  }
  return value
}

/** 所有动作（含 discover）都需要真实批准；这段文字只描述将要发生的影响。 */
export function describeDevicePlan(request: DeviceRequest, identity?: DeviceIdentity): string {
  const target = identity?.serial ?? request.serial ?? 'the selected device'
  switch (request.action) {
    case 'discover':
      return request.serial === undefined
        ? 'Run "adb devices -l" and probe each online device with "adb -s <serial> shell getprop" to establish its identity, then select the session target, the only online physical device with a complete identity, or the only online emulator with a complete identity. This may start the adb server on this host. No device data is modified.'
        : 'Run "adb devices -l" and "adb -s <serial> shell getprop" to observe the explicitly requested device. This may start the adb server on this host. No device data is modified.'
    case 'install':
      return `Install ${request.artifact} on ${target} with "adb -s <serial> install -r <artifact>". It replaces the installed app with the same application id and writes the APK to the device.`
    case 'launch':
      return `Launch ${request.applicationId} on ${target} with a launcher-category monkey start. It changes the device's foreground application.`
    case 'foreground':
      return `Read the current foreground activity on ${target} with "dumpsys activity activities". Read-only on the device.`
    case 'screenshot':
      return `Capture one PNG screenshot of ${target} with "adb -s <serial> shell screencap -p <device temp file>", pull it into the workspace at ${request.output}, and delete the device copy afterwards. The target is re-verified before capture. No app is installed, launched or stopped.`
  }
}

export function deviceTimeout(value: unknown, fallback: number, max = 30 * 60 * 1000): number {
  if (value === undefined) return fallback
  return requireInteger(value, 'timeoutMs', 1000, max)
}

/**
 * 目标绑定与互斥的统一前置（§5.1/§5.3）。
 *
 * 任何会在设备上产生效果的动作——安装、启动、UI 旅程、录屏/采集——
 * 都必须走这里：策略重读 → 观测所有权 → 进程内互斥 → 批准后设备复核。
 * 只接受裸 serial 就直接执行会绕过批准后的目标复核，因此不提供这种入口。
 */
export async function prepareObservedTarget(
  deps: DeviceDeps,
  lock: ReturnType<typeof createDeviceLock>,
  observations: ReturnType<typeof createDeviceObservationStore>,
  request: { action: string; serial?: string; observationId?: string },
  observedPolicy: { mode: SandboxMode; workspaceRoot: string; sessionId?: string },
): Promise<{ ok: true; identity: DeviceIdentity; release: () => void } | { ok: false; outcome: OperationOutcome }> {
  const action = request.action
  if (request.observationId === undefined) {
    return { ok: false, outcome: blocked(action, 'TARGET_REQUIRED', 'a device observation id is required for any action that touches the device; run discover first') }
  }
  const found = observations.getFor(request.observationId, deps.exec.agent?.id ?? 'unknown')
  if (!found.ok) return { ok: false, outcome: blocked(action, found.code, found.message) }
  const identity = found.observation.identity
  if (request.serial !== undefined && request.serial !== identity.serial) {
    return { ok: false, outcome: blocked(action, 'TARGET_CHANGED', 'request serial does not match the observation') }
  }
  const after = resolvePolicy(deps.services.sandboxPolicy, deps.exec.agent?.session)
  if (!after || policyKey(after) !== policyKey(observedPolicy)) {
    return { ok: false, outcome: blocked(action, 'POLICY_CHANGED', 'session policy changed after approval; retry required') }
  }
  const key = lockKey(identity)
  if (!lock.tryAcquire(key)) {
    return { ok: false, outcome: blocked(action, 'TARGET_CHANGED', `another operation is already using ${identity.serial}`) }
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    lock.release(key)
  }
  const check = await verifyDevice(deps, identity)
  if (!check.ok) {
    release()
    return { ok: false, outcome: blocked(action, 'TARGET_CHANGED', `device changed before execution: ${check.reason}`) }
  }
  return { ok: true, identity, release }
}

/** 设备工具自己的请求形态适配到统一前置。 */
export const prepareDeviceAction = (
  deps: DeviceDeps,
  lock: ReturnType<typeof createDeviceLock>,
  observations: ReturnType<typeof createDeviceObservationStore>,
  request: DeviceRequest,
  observedPolicy: { mode: SandboxMode; workspaceRoot: string; sessionId?: string },
) => prepareObservedTarget(deps, lock, observations, request, observedPolicy)
