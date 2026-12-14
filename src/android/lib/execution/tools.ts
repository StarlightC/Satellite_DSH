/**
 * Android 本地执行工具：项目事实、构建/测试。
 *
 * 装配形态与既有工具一致：一个注册函数、按调用作用域取服务、真实宿主批准、
 * 批准后重读策略与目标。这里只暴露结构化动作，不提供任意 shell 入口。
 *
 * 边界（当前实现边界，与剩余规格 §4–§5 一致；依据规格与代码得出）：
 * - 设备/模拟器/UI 采集在后续单元注册；本模块不假装它们已经可用；
 * - 不提供跨进程设备排他，也不承诺宿主崩溃后的恢复；
 * - 进程内资源由当前会话/组件作用域持有，并在卸载时等待清理。
 */

import { createHash, randomUUID } from 'node:crypto'

import { defineTool } from '@deepseek-ai/dsh-tools'

import type {
  ApprovalLike, PolicyLike, SandboxLike, ScopedExecution, ServiceScope, SubprocessLike,
} from './contracts.js'
import {
  ArgumentError, blocked, cancelled, effectUnknown, failed, outcome, policyKey, rejectUnknownKeys,
  requireBoolean, requireEnum, requireRelativePath, requireText, resolvePolicy, scopedServices,
} from './contracts.js'
import type { ExecutionErrorCode, OperationEvidence, OperationOutcome, SandboxMode } from './contracts.js'
import { runBounded } from './process.js'
import type { BoundedRunResult, BoundedRunOutcome } from './process.js'
import {
  CLI_VERSION_POLICY, createObservationStore, digestDynamicFacts, inspectStaticProject,
  parseAndroidCliDescribe, parseAndroidCliVersion,
} from './project.js'
import type { DynamicProjectFacts, ObservationStore, StaticProjectFacts } from './project.js'
import {
  DEVICE_TOOL, adbRun, approvalGrantKey, createDeviceLock, createDeviceObservationStore,
  createDeviceTargetMemory, createSessionGrantStore, describeDevicePlan, discoverDeviceTarget,
  identityDigest, parseDeviceRequest, parseForegroundPackage, prepareObservedTarget, rootSessionOf,
  targetSelectionKey,
} from './device.js'
import type {
  DeviceDeps, DeviceIdentity, DeviceRequest, DeviceSelectionSource, SessionGrantStore, SessionLookupLike,
} from './device.js'

import {
  EMULATOR_TOOL, createOwnedResources, describeEmulatorPlan, parseEmulatorRequest,
  runBoundedEmulatorAction, startEmulator,
} from './emulator.js'
import type { EmulatorDeps } from './emulator.js'
import { describeCapturePlan, parseCaptureRequest, runCapture } from './capture.js'
import type { CaptureDeps } from './capture.js'
import { captureScreenshot } from './screenshot.js'
import { JOURNEY_KEYS, describeJourneyPlan, parseJourneyRequest, runJourney } from './journey.js'
import type { JourneyDeps } from './journey.js'
import { detectHostPlatform, isAbsoluteHostPathSyntax } from '../../../platform/index.js'
import { approvalMessage, attachGate, createCallGate, detachGate, gateOf } from '../../../lib/delegated-approval.ts'
import type { BrokerConsumer } from '../../../lib/delegated-approval.ts'
import { createDeviceCleanup } from './cleanup.js'
import type { DeviceCleanup } from './cleanup.js'
import type { SupportedPlatform, HostPlatform } from '../../../platform/index.js'

export const JOURNEY_TOOL = 'satellite_android_journey'
export const CAPTURE_TOOL = 'satellite_android_capture'

export { DEVICE_TOOL, EMULATOR_TOOL }

export const PROJECT_TOOL = 'satellite_android_project'
export const BUILD_TOOL = 'satellite_android_build'

const SERVICE_NAMES = ['fs', 'sandbox', 'subprocess', 'sandboxPolicy', 'approval'] as const

/** 默认上限：单操作 10 分钟、每流 256KiB。 */
export const DEFAULT_OPERATION_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_OUTPUT_MAX_BYTES = 256 * 1024
const DISCOVERY_TIMEOUT_MS = 120_000
const VERSION_TIMEOUT_MS = 15_000

export interface AndroidExecutionConfig {
  readonly enabled: boolean
  readonly androidCli?: string
  readonly privacy?: 'verified-disabled' | 'explicit-user-opt-in'
  readonly javaHome?: string
  readonly adbPath?: string
  readonly emulatorPath?: string
  readonly avdmanagerPath?: string
  readonly serverEndpoint?: string
  readonly operationTimeoutMs: number
  readonly outputMaxBytes: number
  /** 模拟器 boot 轮询间隔（默认 2s），仅影响等待粒度，不改变语义。 */
  readonly bootPollIntervalMs?: number
}

export interface AndroidToolContext extends ServiceScope {
  readonly tools: { register(tool: unknown): () => void }
  effect(callback: () => (() => void | Promise<void>) | undefined): unknown
  /** Cordis event subscription; absent in minimal test scopes. */
  on?(name: string, listener: (session: unknown, event: unknown) => void): (() => void) | undefined
}

interface FsLike {
  resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<unknown>
  stat(target: unknown, signal?: AbortSignal): Promise<{ type: string; size?: number } | undefined>
  listDir(target: unknown, signal?: AbortSignal): Promise<readonly { name: string; type: string }[]>
  processPath(target: unknown): string
  processPathFromHostPath?(hostPath: string): string | undefined
  contains(parent: unknown, child: unknown): boolean
  readBytes(target: unknown, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  /** 采集文本产物需要原子创建；缺失时对应动作失败关闭，而不是退化成覆盖写。 */
  writeText?(
    target: unknown,
    content: string,
    expected?: { kind: 'createIfAbsent' },
    signal?: AbortSignal,
  ): Promise<unknown>
}

interface Services {
  readonly fs: FsLike
  readonly sandbox: SandboxLike
  readonly subprocess: SubprocessLike
  readonly sandboxPolicy: PolicyLike
  readonly approval: ApprovalLike
  /**
   * The caller's own (ungated) sandbox/subprocess, reachable ONLY through the bounded
   * device-cleanup capability: it can remove this call's registered device temp files
   * and nothing else, even after cancellation or a lost delegated permit.
   */
  readonly cleanupRunner: { readonly sandbox: SandboxLike; readonly subprocess: SubprocessLike }
}

/** Execution services a delegated call binds by original identity (shell is unused here). */
const GATED_SERVICES = ['fs', 'sandbox', 'subprocess', 'sandboxPolicy'] as const

const toolOutput = {
  schema: { type: 'object', additionalProperties: true, properties: { status: { type: 'string', required: true } } },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

const json = (value: object) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>

function servicesFor(root: ServiceScope, exec: ScopedExecution): Services | OperationOutcome {
  const scoped = scopedServices(root, exec, SERVICE_NAMES)
  if (!scoped.ok) return blocked('services', scoped.code, scoped.message)
  const own = scoped.services as unknown as Omit<Services, 'cleanupRunner'>
  const gate = gateOf(exec)
  const cleanupRunner = { sandbox: own.sandbox, subprocess: own.subprocess }
  if (!gate) return { ...own, cleanupRunner }
  // A delegated child's single parent approval, the bound original services and its
  // policy snapshot are re-validated before every confine (and after its await),
  // spawn and artifact write; requested modes are capped at the child's policy.
  const wrapped = gate.wrap({ fs: own.fs, sandbox: own.sandbox, subprocess: own.subprocess })
  return { ...own, ...wrapped, approval: gate.approval, cleanupRunner }
}

function isOutcome<T extends object>(value: T | OperationOutcome): value is OperationOutcome {
  return typeof (value as OperationOutcome).status === 'string'
}

/** 集中式宿主平台检测：只在调用作用域取服务，AbortError 原样传播。 */
async function resolveHostPlatform(services: Services, exec: ScopedExecution): Promise<HostPlatform | OperationOutcome> {
  try {
    return await detectHostPlatform({
      fs: {
        resolve: (path, options) => services.fs.resolve(path, options),
        stat: (target, signal) => services.fs.stat(target, signal),
      },
      terminalEnvironment: (signal) => services.subprocess.terminalEnvironment(signal),
      signal: exec.signal,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    return blocked('platform', 'CAPABILITY_UNAVAILABLE', error instanceof Error ? error.message : String(error))
  }
}

/** 动态执行统一门：只有具备实现的宿主继续；unsupported 在批准与 spawn 之前失败关闭。 */
async function requireSupportedPlatform(
  services: Services,
  exec: ScopedExecution,
  action: string,
): Promise<{ ok: true; platform: SupportedPlatform } | { ok: false; outcome: OperationOutcome }> {
  const platform = await resolveHostPlatform(services, exec)
  if (isOutcome(platform)) return { ok: false, outcome: platform }
  if (!platform.supported) {
    return {
      ok: false,
      outcome: blocked(action, 'CAPABILITY_UNAVAILABLE', `the local Android route requires a supported host platform: ${platform.unsupportedReason}`),
    }
  }
  return { ok: true, platform }
}

interface ProjectBinding {
  readonly root: string
  readonly fs: FsLike
  readonly mode: SandboxMode
  readonly workspaceRoot: string
  readonly sessionId?: string
  /** 工程根是否在会话工作区之外（外部工程）。 */
  readonly external: boolean
  readonly additionalWritableRoots?: readonly string[]
  /** Original path is re-resolved at approval and spawn boundaries (including aliases). */
  readonly requestedPath: string
  readonly sessionRoot: string
}

/**
 * 绑定本次调用的项目根与有效策略。
 * 根来自不可变会话 cwd（不是模型给的路径），且必须能在执行世界里往返映射。
 */
/**
 * 绑定本次调用要操作的工程根。
 *
 * - 缺省：会话的不可变工作目录。
 * - 相对路径：会话工作区内的子目录。
 * - 绝对路径：允许工作区之外的工程；此时 `external: true`，写/执行类动作
 *   必须逐次取得宿主批准，仅给本次 workspace-write 进程添加该工程的可写根。
 */
async function bindProject(
  services: Services,
  exec: ScopedExecution,
  projectPath?: string,
): Promise<ProjectBinding | OperationOutcome> {
  const session = exec.agent?.session as { header?: { cwd?: string } } | undefined
  const hostRoot = session?.header?.cwd
  if (typeof hostRoot !== 'string' || hostRoot.length === 0) {
    return blocked('project', 'TARGET_REQUIRED', 'session working directory is unavailable')
  }
  const fs = services.fs
  const sessionTarget = await fs.resolve(hostRoot, { signal: exec.signal })
  if ((await fs.stat(sessionTarget, exec.signal))?.type !== 'directory') {
    return blocked('project', 'TARGET_REQUIRED', 'session root is not a readable directory')
  }

  let rootPath = fs.processPath(sessionTarget)
  let external = false
  if (projectPath !== undefined) {
    const absolute = isAbsoluteHostPathSyntax(projectPath)
    if (!absolute && typeof fs.processPathFromHostPath === 'function') {
      const mapped = fs.processPathFromHostPath(hostRoot)
      if (!mapped) return blocked('project', 'CAPABILITY_UNAVAILABLE', 'session root is not visible in this execution world')
      const sessionMapped = await fs.resolve(mapped, { signal: exec.signal })
      if ((await fs.stat(sessionMapped, exec.signal))?.type !== 'directory') {
        return blocked('project', 'TARGET_REQUIRED', 'session root is not a readable directory')
      }
      rootPath = fs.processPath(sessionMapped)
    }
    const target = await fs.resolve(projectPath, absolute ? { signal: exec.signal } : { cwd: rootPath, signal: exec.signal })
    const info = await fs.stat(target, exec.signal)
    if (!info) return blocked('project', 'TARGET_REQUIRED', `project directory not found: ${projectPath}`)
    if (info.type !== 'directory') return blocked('project', 'ARGUMENT_INVALID', `project path is not a directory: ${projectPath}`)
    external = !fs.contains(sessionTarget, target)
    rootPath = fs.processPath(target)
  }

  const policy = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
  if (!policy) return blocked('project', 'CAPABILITY_UNAVAILABLE', 'session sandbox policy is unavailable')
  return {
    root: rootPath,
    fs,
    mode: policy.mode,
    workspaceRoot: policy.workspaceRoot,
    ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
    external,
    requestedPath: projectPath ?? hostRoot,
    sessionRoot: fs.processPath(sessionTarget),
    ...(policy.additionalWritableRoots !== undefined ? { additionalWritableRoots: policy.additionalWritableRoots } : {}),
  }
}

/** Legacy escalation arguments remain accepted, but never select an unconfined mode. */
interface Escalation {
  readonly justification: string
}

/** Read-only: name what cannot happen and leave the missing evidence as the result. */
const READ_ONLY_EXECUTION_MESSAGE = 'Gradle writes project metadata; a read-only child/session cannot execute it. Nothing ran, so no build fact or evidence can be produced from this call; report the evidence gap instead of an execution.'

/**
 * Delegated child that cannot run the call itself. Registration visibility does
 * not prove the handback tool's guard or admission will accept a request (the
 * same node call allows only one, and the tool may reject it), so this only
 * offers a conditional attempt and leaves the outcome to the tool's actual
 * result; it never claims the request is staged or guaranteed.
 *
 * Observations belong to the caller that discovered them, so a later build can
 * use only the parent's own observation. A build/test call therefore must not be
 * replayed under the parent; the parent has to discover-build again.
 */
function delegatedHandback(action: string): string {
  if (action !== 'project.discover-build') {
    return ' Nothing ran. This build/test call cannot be handed back unchanged: an observation belongs to the caller that discovered it, so the parent cannot use this call\'s observationId. If the parent should proceed, it must run its own satellite_android_project discover-build as a new operation for this project (not a replay of this build), then build/test with the parent-owned observation. Only a discover-build may be requested as-is; if this scope actually provides satellite_parent_request, that attempt\'s actual return decides whether anything is staged, and the parent may decline. Otherwise report this exact call as a pending item. No child policy was changed.'
  }
  return ' Nothing ran. Only discover-build can be handed back unchanged. If this scope actually provides satellite_parent_request, you may try staging exactly one satellite_android_project discover-build call with this call\'s identical arguments; that tool\'s actual return decides whether the request is accepted or rejected (a visible registration does not guarantee it), and the parent runs it only if it accepts, in its own scope and under its own approval, and may decline. Otherwise report this exact call as a pending item. A later parent build must use the parent-owned observation. No child policy was changed.'
}

function escalationGate(
  binding: ProjectBinding,
  action: string,
  request: { sandboxPermissions?: string; justification?: string },
  exec: ScopedExecution,
): { ok: true; escalation?: Escalation } | { ok: false; outcome: OperationOutcome } {
  const wants = request.sandboxPermissions !== undefined || request.justification !== undefined
  if (!binding.external) {
    if (wants) return { ok: false, outcome: blocked(action, 'ARGUMENT_INVALID', 'sandboxPermissions is only meaningful for a project outside the session workspace') }
    return { ok: true }
  }
  const delegated = gateOf(exec)?.delegated
  if (binding.mode === 'read-only') {
    return { ok: false, outcome: blocked(action, 'PATH_DENIED', READ_ONLY_EXECUTION_MESSAGE) }
  }
  // A call permit is not authority to exceed the existing call-gate root cap.
  if (delegated && !(binding.additionalWritableRoots ?? []).includes(binding.root)) {
    return { ok: false, outcome: blocked(action, 'PATH_DENIED', `the external project exceeds the delegated child writable roots.${delegatedHandback(action)}`) }
  }
  if (request.sandboxPermissions !== undefined
    && !['workspace-write', 'danger-full-access'].includes(request.sandboxPermissions)) {
    return { ok: false, outcome: blocked(action, 'ARGUMENT_INVALID', 'sandboxPermissions must be workspace-write (legacy danger-full-access is accepted but never removes confinement)') }
  }
  const justification = request.justification?.replace(/\s+/gu, ' ').trim() ?? 'execute this explicitly selected external project'
  if (!justification) return { ok: false, outcome: blocked(action, 'ARGUMENT_INVALID', 'justification must not be empty') }
  return { ok: true, escalation: { justification: justification.slice(0, 2000) } }
}

class ProjectBoundaryError extends Error {
  constructor(readonly result: OperationOutcome) { super(result.error?.message); this.name = 'ProjectBoundaryError' }
}

/** The actual entry chain is approval -> confine(await) -> beforeSpawn -> spawn.
 * Both approval and confinement can yield while policy or a project alias changes.
 * Keep the check local to Gradle's execution seam; do not mutate a standing policy.
 */
async function checkProjectExecution(services: Services, binding: ProjectBinding, exec: ScopedExecution): Promise<void> {
  const checkPolicy = () => {
    const now = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
    if (!now || policyKey(now) !== policyKey(binding)) {
      throw new ProjectBoundaryError(blocked('project', 'POLICY_CHANGED', 'session policy or writable roots changed; retry required'))
    }
  }
  checkPolicy()
  const target = await binding.fs.resolve(binding.requestedPath, { cwd: binding.sessionRoot, signal: exec.signal })
  if ((await binding.fs.stat(target, exec.signal))?.type !== 'directory'
    || binding.fs.processPath(target) !== binding.root) {
    throw new ProjectBoundaryError(blocked('project', 'TARGET_CHANGED', 'project canonical directory changed; retry required'))
  }
  if (binding.external) {
    // Native confinement paths are host paths: require the provider's same-file mapping.
    for (const path of [binding.root, binding.workspaceRoot]) {
      if (binding.fs.processPathFromHostPath?.(path) !== path) {
        throw new ProjectBoundaryError(blocked('project', 'CAPABILITY_UNAVAILABLE', `host/shared canonical mapping unavailable: ${path}`))
      }
      const current = await binding.fs.resolve(path, { signal: exec.signal })
      if ((await binding.fs.stat(current, exec.signal))?.type !== 'directory' || binding.fs.processPath(current) !== path) {
        throw new ProjectBoundaryError(blocked('project', 'TARGET_CHANGED', `canonical directory changed: ${path}`))
      }
    }
  }
  checkPolicy()
}

function gradleEnvironment(binding: ProjectBinding, platform: SupportedPlatform, config: AndroidExecutionConfig) {
  return {
    GRADLE_USER_HOME: [binding.workspaceRoot, '.satellite', 'gradle-user-home'].join(platform.pathSeparator),
    ANDROID_USER_HOME: [binding.workspaceRoot, '.satellite', 'android-user-home'].join(platform.pathSeparator),
    ...(binding.external ? { GRADLE_OPTS: withDaemonDisabled(process.env.GRADLE_OPTS) } : {}),
    ...(config.javaHome ? { JAVA_HOME: config.javaHome } : {}),
  }
}

function gradleScope(binding: ProjectBinding) {
  return {
    mode: binding.external ? 'workspace-write' as const : binding.mode,
    workspaceRoot: binding.workspaceRoot,
    ...(binding.external ? { additionalWritableRoots: [binding.root] } : {}),
    ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
  }
}

function describeGradleScope(binding: ProjectBinding, platform: SupportedPlatform, config: AndroidExecutionConfig, escalation?: Escalation) {
  return ` This process only: file sandbox ${binding.external ? 'workspace-write' : binding.mode}, workspace ${binding.workspaceRoot}, `
    + `additional writable roots ${JSON.stringify(binding.external ? [binding.root] : [])}; caches ${JSON.stringify(gradleEnvironment(binding, platform, config))}. `
    + 'Gradle executes arbitrary project build scripts; file confinement does not isolate network or device effects. No standing policy or profile change.'
    + (escalation ? ` Justification: ${escalation.justification}.` : '')
}

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

/** Re-read the execution world at approval boundaries, including covered discovery. */
async function recheckPlatform(
  services: Services, exec: ScopedExecution, action: string, expected: SupportedPlatform,
): Promise<OperationOutcome | undefined> {
  const current = await requireSupportedPlatform(services, exec, action)
  if (!current.ok) return current.outcome
  if (current.platform.id !== expected.id) {
    return blocked(action, 'CAPABILITY_UNAVAILABLE', 'host platform changed during approval; retry required')
  }
  return undefined
}

/** 设备类动作的审批复用键面：grant 统一归属根会话。 */
interface ApprovalReuseSpec {
  readonly actionType: string
  readonly target?: string
  readonly world: { readonly adbPath: string; readonly serverEndpoint?: string }
}

interface ApprovalGrants {
  readonly store: SessionGrantStore
  /** 按调用读取：服务在注册后才可解析，且可能随作用域刷新。 */
  readonly sessions: () => SessionLookupLike | undefined
  readonly approval: () => unknown
}

interface ApprovalGrantRequest {
  readonly grants: ApprovalGrants
  readonly reuse: ApprovalReuseSpec
}

interface ApprovalPolicySurface {
  overrideOf?(session: unknown): unknown
  config?: { readonly policy?: unknown }
}

type GrantPolicyState = 'ask' | 'non-ask' | 'unknown'

/**
 * 根会话当前有效审批策略。只有确认为 ask 才允许复用；确认非 ask（例如
 * never）时整个根会话的 grant 都要作废；退化为纯 `request` 的适配器没有
 * 可读策略面，沿用批准结果。
 */
function grantPolicyState(approval: unknown, session: unknown): GrantPolicyState {
  if (!approval) return 'unknown'
  const service = approval as ApprovalPolicySurface
  if (typeof service.overrideOf === 'function') {
    if (session === undefined) return 'unknown'
    try {
      const policy = service.overrideOf(session) ?? service.config?.policy
      if (policy === 'ask') return 'ask'
      return typeof policy === 'string' ? 'non-ask' : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  if (service.config !== undefined) {
    if (service.config.policy === 'ask') return 'ask'
    return typeof service.config.policy === 'string' ? 'non-ask' : 'unknown'
  }
  // 只有 request 的简化适配器没有可读策略：沿用批准结果，不凭空失效。
  return 'ask'
}

/** 首次批准文案必须说明会话内同类动作不再询问。 */
function reuseReason(reuse: ApprovalReuseSpec): string {
  return reuse.target === undefined
    ? ` Approving also covers later ${reuse.actionType} actions in this session; they will not ask again.`
    : ` Approving also covers later ${reuse.actionType} actions on this target for the rest of this session; they will not ask again.`
}

/**
 * 真实批准：只有 allowed-once 继续；其余结果如实映射到错误码。
 *
 * 设备类动作额外带 `grantRequest`：根会话内同一“平台 × adb world × 动作类型 ×
 * 目标”只批准一次。命中时不再向父会话请求；委派调用改走 gate 的会话许可，
 * 该许可在每次副作用前复核 grant 与根会话策略。
 */
async function askApproval(
  services: Services,
  exec: ScopedExecution,
  toolName: string,
  platform: SupportedPlatform,
  reason: string,
  grantRequest?: ApprovalGrantRequest,
): Promise<OperationOutcome | undefined> {
  const before = await recheckPlatform(services, exec, toolName, platform)
  if (before) return before
  if (!exec.agent) return blocked(toolName, 'APPROVAL_UNAVAILABLE', 'tool call has no agent to route approval through')
  const grant = grantRequest === undefined
    ? undefined
    : (() => {
        const root = rootSessionOf(exec, grantRequest.grants.sessions())
        const key = approvalGrantKey({
          rootSession: root.id,
          platformId: platform.id,
          world: grantRequest.reuse.world,
          actionType: grantRequest.reuse.actionType,
          ...(grantRequest.reuse.target !== undefined ? { target: grantRequest.reuse.target } : {}),
        })
        const policyState = (): GrantPolicyState => grantPolicyState(grantRequest.grants.approval(), root.session)
        return { store: grantRequest.grants.store, root, key, policyState }
      })()
  if (grant !== undefined) {
    const policy = grant.policyState()
    if (policy === 'ask' && grant.store.has(grant.root.id, grant.key)) {
      gateOf(exec)?.adoptSessionGrant(() => {
        if (!grant.store.has(grant.root.id, grant.key)) throw new Error('session approval grant no longer holds')
        if (grant.policyState() !== 'ask') throw new Error('session approval policy no longer allows reuse')
      })
      return undefined
    }
    // 每次查询都重新判定策略：一旦不再是 ask（例如切到 never），整个根会话的
    // grant 一并作废，而不只删除当前键，避免其它动作的旧许可复活。
    if (policy === 'non-ask') grant.store.clearSession(grant.root.id)
    else if (policy === 'unknown') grant.store.forget(grant.root.id, grant.key)
  }
  let granted: Awaited<ReturnType<ApprovalLike['request']>>
  try {
    granted = await services.approval.request({
      agent: exec.agent,
      toolName,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: `Host platform: ${platform.id}. ${reason}${grantRequest === undefined ? '' : reuseReason(grantRequest.reuse)}`,
      signal: exec.signal,
    })
  } catch (error) {
    return blocked(toolName, 'APPROVAL_UNAVAILABLE', error instanceof Error ? error.message : String(error))
  }
  exec.signal.throwIfAborted()
  if (granted === 'allowed-once') {
    const after = await recheckPlatform(services, exec, toolName, platform)
    if (after) return after
    // 拒绝/取消不写入；批准后策略已不是 ask 也不写。
    if (grant !== undefined && grant.policyState() === 'ask') grant.store.add(grant.root.id, grant.key)
    return undefined
  }
  if (granted === 'cancelled') return cancelled(toolName, 'not-needed')
  return blocked(toolName, granted === 'unavailable' ? 'APPROVAL_UNAVAILABLE' : 'APPROVAL_REJECTED', approvalMessage(exec, granted))
}

/** 运行结果到结果码的统一映射；清理失败与效果未知都不伪装成成功。 */
function mapRun(
  action: string,
  run: BoundedRunOutcome,
  evidence: readonly OperationEvidence[],
): OperationOutcome | { result: BoundedRunResult } {
  if (!run.ok) {
    if (run.failure.kind === 'cancelled') return cancelled(action, 'not-needed')
    return blocked(action, 'CAPABILITY_UNAVAILABLE', run.failure.message ?? 'execution unavailable')
  }
  const { result } = run
  const withEvidence = [...evidence, {
    kind: 'process',
    source: action,
    digest: sha256(JSON.stringify({ exitCode: result.exitCode, stdout: result.stdout.text })),
  }]
  if (result.aborted || result.timedOut) {
    const code: ExecutionErrorCode = result.aborted ? 'CANCELLED' : 'TIMEOUT'
    const cleanup = result.cleanup === 'completed' ? 'completed' : 'failed'
    // 超时/取消后进程没有按契约收敛：效果无法确认，不报成"可重试的不可用"。
    if (result.failureDetail !== undefined) {
      return effectUnknown(action, 'EFFECT_UNKNOWN', `${result.failureDetail}; the process was terminated but its effects are unconfirmed`)
    }
    return outcome(result.aborted ? 'cancelled' : 'failed', action, {
      evidence: withEvidence,
      cleanup,
      error: { code, message: result.aborted ? 'operation cancelled' : 'operation exceeded its deadline' },
    })
  }
  return { result }
}

/** grant 表与根会话策略面都属于当前 Android 执行实例，不在模块级共享。 */
function createApprovalGrants(ctx: AndroidToolContext): ApprovalGrants {
  const read = (name: string): unknown => {
    try { return ctx.get(name) } catch { return undefined }
  }
  return {
    store: createSessionGrantStore(),
    sessions: () => read('sessions') as SessionLookupLike | undefined,
    approval: () => read('approval'),
  }
}

/** 根会话结束即失效；插件卸载由闭包销毁，这里再做一次显式清理。 */
function clearGrantsOnSessionDisposed(
  ctx: AndroidToolContext,
  store: SessionGrantStore,
): (() => void) | undefined {
  if (typeof ctx.on !== 'function') return undefined
  try {
    return ctx.on('session/disposed', (session: unknown) => {
      const id = (session as { readonly header?: { readonly id?: unknown } } | undefined)?.header?.id
      if (typeof id === 'string') store.clearSession(id)
    })
  } catch {
    return undefined
  }
}

/**
 * 策略切到非 ask 时立即撤销该会话的整组 grant；查询时的复判仍然保留，
 * 因为事件面不可用、乱序或会话日志被回放时不能只依赖监听。
 */
function clearGrantsOnPolicyChange(
  ctx: AndroidToolContext,
  store: SessionGrantStore,
): (() => void) | undefined {
  if (typeof ctx.on !== 'function') return undefined
  try {
    return ctx.on('session/event', (session: unknown, event: unknown) => {
      const typed = event as { readonly type?: unknown; readonly data?: { readonly policy?: unknown } } | undefined
      if (typed?.type !== 'approval/policy' || typed.data?.policy === 'ask') return
      const id = (session as { readonly header?: { readonly id?: unknown } } | undefined)?.header?.id
      if (typeof id === 'string') store.clearSession(id)
    })
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ 工具注册 */

/**
 * 注册六个执行工具。
 *
 * 配置按**每次调用**读取（`getConfig`），因为 `execution` 是 volatile 设置：
 * 设置页保存后不重启也应生效。工具是否可见不再依赖机器路径；
 * 未启用或缺路径时每次调用都失败关闭，不会有任何副作用。
 */
export function registerAndroidExecutionTools(
  ctx: AndroidToolContext,
  getConfig: () => AndroidExecutionConfig,
  consumerOf: () => BrokerConsumer | undefined = () => undefined,
): () => void {
  // 观测表与互斥锁属于这一行插件实例：卸载即失效，不跨组件复用，也不放模块级单例。
  const observations = createObservationStore(() => Date.now(), () => randomUUID())
  const deviceObservations = createDeviceObservationStore(() => Date.now(), () => randomUUID())
  const deviceLock = createDeviceLock()
  const deviceTargets = createDeviceTargetMemory()
  const ownedResources = createOwnedResources()
  const ownerScopes = new Set<string>()
  const grants = createApprovalGrants(ctx)
  const offSession = clearGrantsOnSessionDisposed(ctx, grants.store)
  const offPolicy = clearGrantsOnPolicyChange(ctx, grants.store)
  // 必须经 defineTool：它把作者 DSL 的 `required: true` 归一成 JSON Schema 的
  // `required: [...]`。直接把带 DSL 的 spec 交给 tools.register 会被宿主拒绝
  // （JsonSchemaError: required is not supported on type "string"），行随即加载失败。
  // 规格对象用的是作者 DSL（宽类型）：通过宽松别名调用 defineTool，
  // 既保留运行时的 DSL 归一化，又不触发泛型深度展开的类型错误。
  const authorTool = defineTool as unknown as (spec: object) => unknown
  // Delegated children ask the exact live parent through the node row's consumer
  // (read per call: it disappears with the node row, never replaced by the root).
  const register = (spec: { name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<unknown> }): () => void => {
    let definition: unknown
    const run = spec.execute
    definition = authorTool({
      ...spec,
      async execute(args: Record<string, unknown>, nativeExec: unknown) {
        const exec = nativeExec as ScopedExecution
        const gate = createCallGate({
          consumer: consumerOf(), exec, tool: () => definition, toolName: spec.name,
          childApproval: () => (exec.agent?.ctx ?? ctx).get('approval') as ApprovalLike | undefined,
          services: GATED_SERVICES,
        })
        // A delegated role can never widen its sandbox: explicit escalation fails closed
        // before any approval (automatic unconfined runs are refused at spawn).
        if (gate.delegated && args && (args.sandboxPermissions !== undefined || args.justification !== undefined)) {
          gate.release()
          return json(blocked(spec.name, 'CAPABILITY_UNAVAILABLE',
            'a delegated role cannot request sandboxPermissions/escalation; its sandbox is capped at the child policy. Nothing ran.'))
        }
        attachGate(exec, gate)
        try { return await run.call(spec, args, nativeExec) } finally { detachGate(exec) }
      },
    })
    return ctx.tools.register(definition)
  }
  const disposers = [
    register(createProjectTool(ctx, getConfig, observations)),
    register(createBuildTool(ctx, getConfig, observations)),
    register(createDeviceTool(ctx, getConfig, deviceObservations, deviceLock, deviceTargets, grants)),
    register(createEmulatorTool(ctx, getConfig, ownedResources, ownerScopes, grants)),
    register(createJourneyTool(ctx, getConfig, deviceObservations, deviceLock, grants)),
    register(createCaptureTool(ctx, getConfig, deviceObservations, deviceLock, grants)),
  ]
  // 组件卸载必须等待所有仍被本组件拥有的模拟器实例关闭（异步 disposer 会被 await）。
  ctx.effect(() => async () => {
    await ownedResources.closeAll()
  })
  return () => {
    for (const dispose of disposers.reverse()) dispose()
    offSession?.()
    offPolicy?.()
    grants.store.clear()
  }
}

/**
 * 工程路径：相对路径按会话工作区解析；绝对路径允许工作区之外的工程
 * （其写/执行动作另需逐次升级批准）。
 */
function requireProjectPath(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ArgumentError(`${where} must be a non-empty string`)
  if (value.length > 2048) throw new ArgumentError(`${where} must be at most 2048 characters`)
  if (isAbsoluteHostPathSyntax(value)) return value
  return requireRelativePath(value, where)
}

/** 追加而不是覆盖：使用者自己的 GRADLE_OPTS 必须保留。 */
function withDaemonDisabled(existing: string | undefined): string {
  const base = typeof existing === 'string' ? existing.trim() : ''
  return base.length === 0 ? '-Dorg.gradle.daemon=false' : `${base} -Dorg.gradle.daemon=false`
}

/** 统一的执行门：未启用或缺所需路径时给出可行动的失败，而不是静默跳过。 */
function executionGate(
  config: AndroidExecutionConfig,
  action: string,
  needs: 'cli' | 'adb' | 'emulator',
): OperationOutcome | undefined {
  if (!config.enabled) {
    return blocked(action, 'CAPABILITY_UNAVAILABLE',
      'Android execution is not enabled for this row: set execution.enabled in the Satellite Android settings')
  }
  if (needs === 'cli' && !config.androidCli) {
    return blocked(action, 'CAPABILITY_UNAVAILABLE', 'androidCli is not configured: set the Android CLI path in the Satellite Android settings')
  }
  if (needs === 'adb' && !config.adbPath) {
    return blocked(action, 'CAPABILITY_UNAVAILABLE', 'adbPath is not configured: set the adb path in the Satellite Android settings')
  }
  if (needs === 'emulator' && !config.emulatorPath) {
    return blocked(action, 'CAPABILITY_UNAVAILABLE', 'emulatorPath is not configured: set the emulator path in the Satellite Android settings')
  }
  return undefined
}

function ensureOwnerScope(
  ctx: AndroidToolContext,
  exec: ScopedExecution,
  ownedResources: ReturnType<typeof createOwnedResources>,
  ownerScopes: Set<string>,
): { ok: true } | { ok: false; message: string } {
  const ownerId = exec.agent?.id ?? 'unknown'
  if (ownerScopes.has(ownerId)) return { ok: true }
  const scope = (exec.agent?.ctx ?? ctx) as unknown as {
    effect?: (callback: () => (() => void | Promise<void>) | undefined) => unknown
  }
  if (typeof scope.effect !== 'function') {
    return { ok: false, message: 'no registerable effect on the caller scope; refusing to start a retained process' }
  }
  try {
    scope.effect(() => async () => {
      // 异步清理：Cordis 的卸载会 await 这个 Promise。
      await ownedResources.closeOwner(ownerId)
    })
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  ownerScopes.add(ownerId)
  return { ok: true }
}

/** 模拟器动作的复用目标：serial 优先；owned 分支在该会话内解析为真实 serial。 */
function emulatorApprovalTarget(
  request: ReturnType<typeof parseEmulatorRequest>,
  ownedResources: ReturnType<typeof createOwnedResources>,
  exec: ScopedExecution,
): string | undefined {
  if (request.serial !== undefined) return request.serial
  if (request.ownedResourceId !== undefined) {
    return ownedResources.get(request.ownedResourceId, exec.agent?.id ?? 'unknown')?.serial ?? request.ownedResourceId
  }
  return request.avd
}

function createEmulatorTool(
  ctx: AndroidToolContext,
  getConfig: () => AndroidExecutionConfig,
  ownedResources: ReturnType<typeof createOwnedResources>,
  ownerScopes: Set<string>,
  grants: ApprovalGrants,
) {
  return {
    name: EMULATOR_TOOL,
    description: 'Manage one explicitly named Android emulator (AVD). list, start, stop, delete and create each ask host approval once per session and target; the approved grant is reused for the same action type and target for the rest of that session (a delegated role asks its delegating parent session for the first approval). Only start keeps a process running: it becomes owned by this agent scope and is stopped on explicit stop, agent exit or plugin unload. Nothing is downloaded.',
    parameters: {
      action: { type: 'string', enum: ['list', 'start', 'stop', 'delete', 'create'], required: true, description: 'list: configured AVD names. start: boot one AVD and transfer it to this session. stop: stop an owned instance or, with serial, an observed one. delete: remove an AVD. create: create from an already installed system image.' },
      avd: { type: 'string', description: 'AVD name for start/delete/create.' },
      ownedResourceId: { type: 'string', description: 'stop only: id returned by start in this session.' },
      serial: { type: 'string', description: 'stop only: exact emulator serial; this branch does not claim ownership.' },
      installedSystemImage: { type: 'string', description: 'create only: already installed SDK package id, for example "system-images;android-34;google_apis;x86_64".' },
      deviceProfile: { type: 'string', description: 'create only: device profile id, for example "pixel_6".' },
      startupTimeoutMs: { type: 'integer', description: 'start only: boot deadline in milliseconds (10000-1800000).' },
    },
    output: toolOutput,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        const config = getConfig()
        const gate = executionGate(config, 'emulator', 'emulator')
        if (gate) return json(gate)
        const request = parseEmulatorRequest(args)
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        const binding = await bindProject(services, exec)
        if (isOutcome(binding)) return json(binding)
        if (!config.adbPath) return json(blocked('emulator', 'CAPABILITY_UNAVAILABLE', 'adbPath is not configured: set the adb path in the Satellite Android settings'))
        const deps: EmulatorDeps = {
          services: { sandbox: services.sandbox, subprocess: services.subprocess, approval: services.approval },
          binding: {
            root: binding.root, mode: binding.mode, workspaceRoot: binding.workspaceRoot,
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
          },
          exec,
          confineStart: gateOf(exec)?.delegated === true,
          config: {
            emulatorPath: config.emulatorPath as string,
            ...(config.avdmanagerPath !== undefined ? { avdmanagerPath: config.avdmanagerPath } : {}),
            adbPath: config.adbPath,
            operationTimeoutMs: config.operationTimeoutMs,
            outputMaxBytes: config.outputMaxBytes,
            ...(config.bootPollIntervalMs !== undefined ? { bootPollIntervalMs: config.bootPollIntervalMs } : {}),
          },
        }

        const hostPlatform = await requireSupportedPlatform(services, exec, 'emulator')
        if (!hostPlatform.ok) return json(hostPlatform.outcome)
        const approvalTarget = emulatorApprovalTarget(request, ownedResources, exec)
        const approved = await askApproval(services, exec, EMULATOR_TOOL, hostPlatform.platform, describeEmulatorPlan(request), {
          grants,
          reuse: {
            actionType: `emulator.${request.action}`,
            ...(approvalTarget !== undefined ? { target: approvalTarget } : {}),
            world: adbWorld(config),
          },
        })
        if (approved) return json(approved)
        const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
        if (!after || policyKey(after) !== policyKey(binding)) {
          return json(blocked(`emulator.${request.action}`, 'POLICY_CHANGED', 'session policy changed after approval; retry required'))
        }

        if (request.action === 'stop' && request.ownedResourceId !== undefined) {
          const owned = ownedResources.get(request.ownedResourceId, exec.agent?.id ?? 'unknown')
          if (!owned) {
            return json(blocked('emulator.stop', 'TARGET_REQUIRED', 'no such owned emulator instance in this session; an external instance needs the serial branch and its own approval'))
          }
          const cleanup = await ownedResources.close(owned.id)
          return json({
            status: cleanup === 'completed' ? 'succeeded' : 'failed',
            action: 'emulator.stop',
            evidence: [{ kind: 'avd', source: `${owned.avd} (${owned.serial})` }],
            cleanup,
            ...(cleanup === 'completed' ? {} : { error: { code: 'CLEANUP_FAILED', message: 'the emulator did not report exit before the cleanup deadline' } }),
          })
        }

        if (request.action === 'start') {
          const ownerScope = ensureOwnerScope(ctx, exec, ownedResources, ownerScopes)
          if (!ownerScope.ok) return json(blocked('emulator.start', 'CAPABILITY_UNAVAILABLE', ownerScope.message))
          const started = await startEmulator(deps, request, ownedResources, (resource) => ownedResources.adopt(resource))
          if (!started.ok) return json(started.outcome)
          return json({
            status: 'succeeded',
            action: 'emulator.start',
            evidence: [{ kind: 'avd', source: `${started.result.avd} (${started.result.serial})` }],
            cleanup: 'retained-owned',
            ownedResourceId: started.result.ownedResourceId,
            serial: started.result.serial,
          })
        }

        return json(await runBoundedEmulatorAction(deps, request))
      } catch (error) {
        if (error instanceof ArgumentError) return json(blocked('emulator', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}

function deviceDepsFor(
  services: Services,
  binding: ProjectBinding,
  exec: ScopedExecution,
  config: AndroidExecutionConfig,
): DeviceDeps | OperationOutcome {
  return deviceDeps(services, binding, exec, config)
}

function deviceDeps(
  services: Services,
  binding: ProjectBinding,
  exec: ScopedExecution,
  config: AndroidExecutionConfig,
): DeviceDeps | OperationOutcome {
  if (!config.adbPath) return blocked('device', 'CAPABILITY_UNAVAILABLE', 'adb executable is not configured (adbPath)')
  return {
    services: {
      sandbox: services.sandbox,
      subprocess: services.subprocess,
      approval: services.approval,
      sandboxPolicy: services.sandboxPolicy,
    },
    binding: {
      root: binding.root,
      mode: binding.mode,
      workspaceRoot: binding.workspaceRoot,
      ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
    },
    exec,
    config: {
      adbPath: config.adbPath,
      ...(config.serverEndpoint !== undefined ? { serverEndpoint: config.serverEndpoint } : {}),
      operationTimeoutMs: config.operationTimeoutMs,
      outputMaxBytes: config.outputMaxBytes,
    },
  }
}

interface ScreenshotTarget {
  readonly identity: DeviceIdentity
  readonly observationId: string
  readonly source: 'observation' | DeviceSelectionSource
}

/** 截图的 target 解析：显式观测绝不回退；没有观测时才做一次有界的自动发现/选择。 */
async function resolveScreenshotTarget(
  deps: DeviceDeps,
  observations: ReturnType<typeof createDeviceObservationStore>,
  targets: ReturnType<typeof createDeviceTargetMemory>,
  exec: ScopedExecution,
  config: AndroidExecutionConfig,
  request: DeviceRequest,
): Promise<{ ok: true; target: ScreenshotTarget } | { ok: false; outcome: OperationOutcome }> {
  if (request.observationId !== undefined) {
    const peeked = observations.getFor(request.observationId, exec.agent?.id ?? 'unknown')
    if (!peeked.ok) return { ok: false, outcome: blocked('device.screenshot', peeked.code, peeked.message) }
    if (request.serial !== undefined && request.serial !== peeked.observation.identity.serial) {
      return { ok: false, outcome: blocked('device.screenshot', 'TARGET_CHANGED', 'request serial does not match the observation') }
    }
    return {
      ok: true,
      target: {
        identity: peeked.observation.identity,
        observationId: request.observationId,
        source: 'observation',
      },
    }
  }
  const selection = await discoverDeviceTarget(
    deps, targets, targetSelectionKey(exec, adbWorld(config)), request.serial, randomUUID(),
  )
  if (!selection.ok) return { ok: false, outcome: selection.outcome }
  const observation = observations.put(
    exec.agent?.id ?? 'unknown',
    selection.selection.identity,
    identityDigest(sha256, selection.selection.identity),
  )
  return {
    ok: true,
    target: {
      identity: selection.selection.identity,
      observationId: observation.id,
      source: selection.selection.source,
    },
  }
}

/**
 * 无观测截图只有一次批准，批准必须覆盖“发现/选择目标 + 截图”，因为批准之后才
 * 允许运行任何 adb。显式 serial 只描述该目标；自动选择规则只在没有显式目标时出现。
 */
function describeScreenshotDiscoveryPlan(request: DeviceRequest): string {
  const capture = `Then capture one PNG screenshot into ${request.output} with screencap, pull it into the workspace and `
    + 'delete the device copy. The selected device is re-probed before capture. No app is installed, launched or stopped.'
  if (request.serial !== undefined) {
    return `No observation was supplied; the explicitly requested device ${request.serial} is used and no automatic target `
      + `selection is performed. Run "adb devices -l" and "adb -s ${request.serial} shell getprop" to confirm that exact `
      + `device (this may start the adb server), then continue only if it is online with a complete identity. ${capture}`
  }
  return 'No observation was supplied: this approval covers discovering the target and capturing the screenshot; '
    + 'nothing runs before this approval. Run "adb devices -l" and probe each online device with '
    + '"adb -s <serial> shell getprop" (this may start the adb server), then use the session target, the only online '
    + 'physical device with a complete identity, then the only online emulator with a complete identity; multiple '
    + `similar candidates fail instead of choosing one. ${capture}`
}

/** 执行已准备目标上的截图，并在返回前删掉本调用的设备副本；清理状态如实回报。 */
async function runDeviceScreenshot(
  services: Services,
  binding: ProjectBinding,
  deps: DeviceDeps,
  exec: ScopedExecution,
  config: AndroidExecutionConfig,
  identity: DeviceIdentity,
  output: string,
  source: ScreenshotTarget['source'],
): Promise<Record<string, unknown>> {
  const serial = identity.serial
  const cleanup = createDeviceCleanup({
    runner: services.cleanupRunner,
    adbPath: config.adbPath as string,
    serial,
    binding: {
      root: binding.root, mode: binding.mode, workspaceRoot: binding.workspaceRoot,
      ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
    },
    ...(config.serverEndpoint !== undefined ? { serverEndpoint: config.serverEndpoint } : {}),
  })
  const devicePaths = new Set<string>()
  let cleanupFailed = false
  let cleaned = false
  const cleanDeviceFiles = async () => {
    if (cleaned) return
    cleaned = true
    for (const path of devicePaths) {
      if (!(await cleanup.remove(path))) cleanupFailed = true
    }
  }
  const target = { serial: identity.serial, transportId: identity.transportId, source }
  try {
    const result = await captureScreenshot({
      fs: services.fs,
      binding: { root: binding.root },
      serial,
      outputMaxBytes: config.outputMaxBytes,
      signal: exec.signal,
      port: {
        async run(args) {
          const run = await adbRun(deps, args, 'device.screenshot', { serial })
          if (!run.ok) {
            const failure = run.outcome
            return {
              ok: false,
              status: failure.status === 'cancelled' || failure.status === 'failed'
                || failure.status === 'blocked' || failure.status === 'effect-unknown'
                ? failure.status
                : 'blocked',
              ...(failure.error !== undefined ? { code: failure.error.code } : {}),
              detail: failure.error?.message ?? failure.status,
            }
          }
          return {
            ok: true,
            result: { stdout: run.stdout, stderr: run.stderr, truncated: run.truncated, exitCode: run.exitCode },
          }
        },
        ownDeviceFile(path) {
          devicePaths.add(path)
          cleanup.own(path)
        },
      },
    }, { output, token: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}` })
    await cleanDeviceFiles()
    const cleanupState = devicePaths.size === 0 ? 'not-needed' as const : cleanupFailed ? 'failed' as const : 'completed' as const
    if (!result.ok) {
      return {
        status: result.status,
        action: 'device.screenshot',
        evidence: [],
        cleanup: cleanupState,
        target,
        output,
        error: {
          code: result.code ?? 'CAPABILITY_UNAVAILABLE',
          message: cleanupFailed ? `${result.detail} (device temp cleanup: failed)` : result.detail,
        },
      }
    }
    if (cleanupFailed) {
      return {
        status: 'failed',
        action: 'device.screenshot',
        evidence: [result.evidence],
        cleanup: 'failed',
        target,
        output,
        artifact: result.evidence.source,
        error: { code: 'CLEANUP_FAILED', message: 'the device screenshot copy could not be removed; the workspace artifact is present but cleanup failed' },
      }
    }
    return {
      status: 'succeeded',
      action: 'device.screenshot',
      evidence: [result.evidence],
      cleanup: cleanupState,
      target,
      output,
      artifact: result.evidence.source,
    }
  } finally {
    await cleanDeviceFiles()
  }
}

/** 目标记忆的 adb world：执行门已确认 adbPath 存在，这里只做形状收窄。 */
function adbWorld(config: AndroidExecutionConfig): { adbPath: string; serverEndpoint?: string } {
  return {
    adbPath: config.adbPath as string,
    ...(config.serverEndpoint !== undefined ? { serverEndpoint: config.serverEndpoint } : {}),
  }
}

function createDeviceTool(
  ctx: AndroidToolContext,
  getConfig: () => AndroidExecutionConfig,
  observations: ReturnType<typeof createDeviceObservationStore>,
  lock: ReturnType<typeof createDeviceLock>,
  targets: ReturnType<typeof createDeviceTargetMemory>,
  grants: ApprovalGrants,
) {
  return {
    name: DEVICE_TOOL,
    description: 'Observe and operate Android devices over adb. The first time an action type runs on a device in a session, host approval is requested; the approved grant is reused for the same action type and device for the rest of that session (discover and a screenshot without an observation reuse per session, device and action type; without an explicit serial they reuse per session and action type). A delegated role asks its delegating parent session for the first approval. discover observes one device (explicit serial or the session target, the only online physical device, or the only online emulator). screenshot captures the current screen into a new workspace PNG; install, launch and foreground change or read app/device state. It never falls back to a default device and never provides arbitrary adb arguments.',
    parameters: {
      action: { type: 'string', enum: ['discover', 'install', 'launch', 'foreground', 'screenshot'], required: true, description: 'discover: observe a device and return an observation id, source and enumeration. screenshot: capture the current screen to a new workspace PNG. install: install a workspace APK. launch: start the app launcher. foreground: read the current foreground package.' },
      serial: { type: 'string', description: 'Exact device serial. Optional for discover and screenshot: without it the session target or the only physical/emulator device is used. Required for install/launch/foreground and must match the observation.' },
      observationId: { type: 'string', description: 'Required for install/launch/foreground and must come from discover in this session. Optional for screenshot; when supplied it is re-verified and never falls back to automatic discovery.' },
      artifact: { type: 'string', description: 'install only: APK path relative to the session workspace.' },
      applicationId: { type: 'string', description: 'launch/foreground only: reverse-DNS package name.' },
      output: { type: 'string', description: 'screenshot only: workspace-relative PNG path; the file must not already exist.' },
    },
    output: toolOutput,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        const config = getConfig()
        const gate = executionGate(config, 'device', 'adb')
        if (gate) return json(gate)
        const request = parseDeviceRequest(args)
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        const binding = await bindProject(services, exec)
        if (isOutcome(binding)) return json(binding)
        const deps = deviceDeps(services, binding, exec, config)
        if (isOutcome(deps)) return json(deps)
        const hostPlatform = await requireSupportedPlatform(services, exec, 'device')
        if (!hostPlatform.ok) return json(hostPlatform.outcome)

        if (request.action === 'discover') {
          const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeDevicePlan(request), {
            grants,
            // 显式 serial 必须进入键：A 设备的 discover 许可不得复用到 B。
            reuse: {
              actionType: 'device.discover',
              ...(request.serial !== undefined ? { target: request.serial } : {}),
              world: adbWorld(config),
            },
          })
          if (approved) return json(approved)
          const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
          if (!after || policyKey(after) !== policyKey(binding)) {
            return json(blocked('device.discover', 'POLICY_CHANGED', 'session policy changed after approval; retry required'))
          }
          const selection = await discoverDeviceTarget(
            deps, targets, targetSelectionKey(exec, adbWorld(config)), request.serial, randomUUID(),
          )
          if (!selection.ok) return json(selection.outcome)
          const identity = selection.selection.identity
          const observation = observations.put(
            exec.agent?.id ?? 'unknown',
            identity,
            identityDigest(sha256, identity),
          )
          return json({
            status: 'succeeded',
            action: 'device.discover',
            evidence: [{ kind: 'device', source: identity.serial, digest: observation.digest }],
            cleanup: 'not-needed',
            observationId: observation.id,
            expiresAt: new Date(observation.expiresAt).toISOString(),
            source: selection.selection.source,
            enumeration: selection.selection.enumeration,
            identity,
          })
        }

        if (request.action === 'screenshot') {
          // A no-observation screenshot has exactly ONE approval and it must cover
          // both discovery and the capture: no adb may run before that approval.
          // Delegated callers already had this constraint (their gated services
          // refuse effects before a permit); non-delegated callers now follow the
          // same order instead of discovering first. With an observation, the
          // approval names the already-peeked target and discovery never happens.
          let target: ScreenshotTarget
          if (request.observationId === undefined) {
            const approved = await askApproval(
              services, exec, DEVICE_TOOL, hostPlatform.platform, describeScreenshotDiscoveryPlan(request), {
                grants,
                // 显式 serial 进键；只有未指定设备时才用会话级键。
                reuse: {
                  actionType: 'device.screenshot',
                  ...(request.serial !== undefined ? { target: request.serial } : {}),
                  world: adbWorld(config),
                },
              },
            )
            if (approved) return json(approved)
            const resolved = await resolveScreenshotTarget(deps, observations, targets, exec, config, request)
            if (!resolved.ok) return json(resolved.outcome)
            target = resolved.target
          } else {
            const resolved = await resolveScreenshotTarget(deps, observations, targets, exec, config, request)
            if (!resolved.ok) return json(resolved.outcome)
            target = resolved.target
            const approved = await askApproval(
              services, exec, DEVICE_TOOL, hostPlatform.platform,
              describeDevicePlan(request, target.identity),
              {
                grants,
                reuse: {
                  actionType: 'device.screenshot',
                  target: target.identity.serial,
                  world: adbWorld(config),
                },
              },
            )
            if (approved) return json(approved)
          }
          const prepared = await prepareObservedTarget(deps, lock, observations, {
            action: 'device.screenshot',
            serial: target.identity.serial,
            observationId: target.observationId,
          }, binding)
          if (!prepared.ok) return json(prepared.outcome)
          try {
            return json(await runDeviceScreenshot(
              services, binding, deps, exec, config, prepared.identity,
              request.output as string, target.source,
            ))
          } finally {
            prepared.release()
          }
        }

        // 批准理由必须引用**已核对**的目标：先解析观测，观测无效就不请求批准。
        const peeked = observations.getFor(request.observationId ?? '', exec.agent?.id ?? 'unknown')
        if (!peeked.ok) return json(blocked(request.action, peeked.code, peeked.message))
        if (request.serial !== undefined && request.serial !== peeked.observation.identity.serial) {
          return json(blocked(request.action, 'TARGET_CHANGED', 'request serial does not match the observation'))
        }
        const approved = await askApproval(services, exec, DEVICE_TOOL, hostPlatform.platform, describeDevicePlan(request, peeked.observation.identity), {
          grants,
          reuse: {
            actionType: `device.${request.action}`,
            target: peeked.observation.identity.serial,
            world: adbWorld(config),
          },
        })
        if (approved) return json(approved)
        const prepared = await prepareObservedTarget(deps, lock, observations, request, binding)
        if (!prepared.ok) return json(prepared.outcome)
        try {
          if (request.action === 'install') return json(await runInstall(deps, binding, prepared.identity, request.artifact as string, exec))
          if (request.action === 'launch') return json(await runLaunch(deps, prepared.identity, request.applicationId as string))
          return json(await runForeground(deps, prepared.identity, request.applicationId as string))
        } finally {
          prepared.release()
        }
      } catch (error) {
        if (error instanceof ArgumentError) return json(blocked('device', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}

const ARTIFACT_DIGEST_LIMIT = 64 * 1024 * 1024

async function runInstall(
  deps: DeviceDeps,
  binding: ProjectBinding,
  identity: DeviceIdentity,
  artifact: string,
  exec: ScopedExecution,
) {
  const target = await binding.fs.resolve(artifact, { cwd: binding.root, signal: exec.signal })
  const info = await binding.fs.stat(target, exec.signal)
  if (!info || info.type !== 'file') {
    return blocked('install', 'TARGET_REQUIRED', `artifact is not a readable file in this execution world: ${artifact}`)
  }
  const path = binding.fs.processPath(target)
  const evidence: { kind: string; source: string; digest?: string }[] = [{ kind: 'artifact', source: artifact }]
  if (typeof info.size === 'number' && info.size <= ARTIFACT_DIGEST_LIMIT) {
    const bytes = await binding.fs.readBytes(target, exec.signal, ARTIFACT_DIGEST_LIMIT)
    evidence[0] = { kind: 'artifact', source: artifact, digest: sha256(bytes) }
  }
  const installed = await adbRun(deps, ['install', '-r', path], 'install', { serial: identity.serial })
  if (!installed.ok) {
    // The process ran, but termination cannot prove the package manager made no change.
    const interrupted = 'exitCode' in installed.outcome
      && (installed.outcome.error?.code === 'TIMEOUT' || installed.outcome.status === 'cancelled')
    return {
      ...installed.outcome,
      ...(interrupted ? {
        status: 'effect-unknown',
        error: { code: installed.outcome.error?.code ?? 'CANCELLED', message: 'adb install was interrupted; installation effects are unconfirmed. No automatic retry.' },
      } : {}),
      evidence: [...evidence, ...installed.outcome.evidence],
    }
  }
  const streams = `${installed.stdout}\n${installed.stderr}`
  const installFailureCode = streams.match(/\bINSTALL_FAILED_[A-Z0-9_]+\b/u)?.[0]
  const reportedFailure = installFailureCode !== undefined || /\bFailure\b/iu.test(streams)
  const succeeded = installed.exitCode === 0 && !reportedFailure && /^\s*Success\s*$/mu.test(installed.stdout)
  const signatureAdvice = installFailureCode === 'INSTALL_FAILED_UPDATE_INCOMPATIBLE'
    ? ' Use an APK signed with the matching key, or explicitly choose uninstalling the existing app (which loses its app data); no uninstall or retry was performed.'
    : ''
  return {
    status: succeeded ? 'succeeded' : 'failed',
    action: 'install',
    evidence: [...evidence,
      { kind: 'stdout', source: 'bounded adb install stdout', digest: sha256(installed.stdout) },
      { kind: 'stderr', source: 'bounded adb install stderr', digest: sha256(installed.stderr) },
    ],
    cleanup: 'not-needed',
    stdout: installed.stdout,
    stderr: installed.stderr,
    exitCode: installed.exitCode,
    signal: installed.signal,
    truncated: installed.truncated,
    deviceOutput: installed.text.slice(0, 4096),
    ...(installFailureCode ? { installFailureCode } : {}),
    ...(succeeded ? {} : { error: { code: 'INSTALL_FAILED', message: `adb install exited with ${installed.exitCode}${installFailureCode ? `: ${installFailureCode}` : reportedFailure ? ': Failure reported' : ': no Success confirmation'}.${signatureAdvice}` } }),
  }

}

async function runLaunch(deps: DeviceDeps, identity: DeviceIdentity, applicationId: string) {
  const launched = await adbRun(deps, [
    'shell', 'monkey', '-p', applicationId, '-c', 'android.intent.category.LAUNCHER', '1',
  ], 'launch', { serial: identity.serial })
  if (!launched.ok) return launched.outcome
  // monkey 的退出码不保证反映启动成功；只有输出里的失败标记才算失败。
  const failedLaunch = /No activities found|monkey aborted|Exception/iu.test(launched.text)
  return {
    status: failedLaunch ? 'failed' : 'succeeded',
    action: 'launch',
    evidence: [{ kind: 'launch', source: applicationId }],
    cleanup: 'not-needed',
    deviceOutput: launched.text.slice(0, 4096),
    ...(failedLaunch ? { error: { code: 'CAPABILITY_UNAVAILABLE', message: 'monkey reported that no launcher activity could be started' } } : {}),
  }
}

async function runForeground(deps: DeviceDeps, identity: DeviceIdentity, applicationId: string) {
  const dump = await adbRun(deps, ['shell', 'dumpsys', 'activity', 'activities'], 'foreground', { serial: identity.serial })
  if (!dump.ok) return dump.outcome
  const foreground = parseForegroundPackage(dump.text)
  if (foreground === undefined) {
    return blocked('foreground', 'CAPABILITY_UNAVAILABLE', 'the device output did not expose a foreground package; not guessing')
  }
  return {
    status: foreground === applicationId ? 'succeeded' : 'failed',
    action: 'foreground',
    evidence: [{ kind: 'foreground-package', source: foreground }],
    cleanup: 'not-needed',
    foreground,
    ...(foreground === applicationId
      ? {}
      : { error: { code: 'CAPABILITY_UNAVAILABLE' as const, message: `${applicationId} is not the foreground package` } }),
  }
}

function createProjectTool(ctx: AndroidToolContext, getConfig: () => AndroidExecutionConfig, observations: ObservationStore) {
  return {
    name: PROJECT_TOOL,
    description: 'Inspect an Android project in this session workspace. "inspect" is a read-only static lead list and does not verify Gradle tasks. "discover-build" runs the configured Android CLI after host approval and returns verified module/variant facts with an id that the build tool requires.',
    parameters: {
      action: { type: 'string', enum: ['inspect', 'discover-build'], required: true, description: 'inspect: static leads with truncated/diagnostics for scan gaps; missing is not exhaustive. discover-build: approved dynamic facts.' },
      project: { type: 'string', description: 'Project directory: relative to the session workspace, or an absolute path for a project outside it. Defaults to the workspace root.' },
      sandboxPermissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'External project only; optional legacy field. Both values retain workspace-write confinement with this project as an exact extra writable root, never unconfined.' },
      justification: { type: 'string', description: 'Optional reason for executing this external project in this call.' },
    },
    output: toolOutput,
    // discover-build 会调 CLI/Gradle 写项目元数据与缓存：只有纯静态 inspect 可以并行。
    isConcurrencySafe: (args?: { action?: unknown }) => args?.action === 'inspect',
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        rejectUnknownKeys(args, ['action', 'project', 'sandboxPermissions', 'justification'])
        const config = getConfig()
        const action = requireEnum(args.action, 'action', ['inspect', 'discover-build'] as const)
        const gate = executionGate(config, action === 'inspect' ? 'project.inspect' : 'project.discover-build',
          action === 'inspect' ? 'cli' : 'cli')
        // 静态 inspect 不需要任何外部可执行文件，只有 discover-build 需要。
        if (action === 'discover-build' && gate) return json(gate)
        const project = args.project === undefined ? undefined : requireProjectPath(args.project, 'project')
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        const binding = await bindProject(services, exec, project)
        if (isOutcome(binding)) return json(binding)
        if (action === 'inspect') return json(await runStaticInspect(binding, exec))
        const hostPlatform = await requireSupportedPlatform(services, exec, 'project.discover-build')
        if (!hostPlatform.ok) return json(hostPlatform.outcome)
        const gated = escalationGate(binding, 'project.discover-build', {
          ...(args.sandboxPermissions !== undefined ? { sandboxPermissions: String(args.sandboxPermissions) } : {}),
          ...(args.justification !== undefined ? { justification: String(args.justification) } : {}),
        }, exec)
        if (!gated.ok) return json(gated.outcome)
        const discovered = await discoverBuildFacts(
          { services, binding, exec, config, platform: hostPlatform.platform, ...(gated.escalation ? { escalation: gated.escalation } : {}) },
          new Date().toISOString(),
        )
        if (!discovered.ok) return json(discovered.outcome)
        const observation = observations.put(
          exec.agent?.id ?? 'unknown',
          discovered.facts,
          digestDynamicFacts(sha256, discovered.facts),
        )
        return json({
          status: 'succeeded',
          action: 'project.discover-build',
          evidence: [
            { kind: 'android-cli', source: discovered.facts.cliPath, digest: sha256(discovered.facts.cliVersion) },
            ...discovered.facts.modules.map((module) => ({ kind: 'module', source: `${module.path} (${module.variants.length} variants)` })),
          ],
          cleanup: 'not-needed',
          observationId: observation.id,
          expiresAt: new Date(observation.expiresAt).toISOString(),
          facts: discovered.facts,
          // 升级是这次调用的事实，不能只写在批准弹窗里：结果与证据链都要能审计到。
          ...(gated.escalation !== undefined
            ? { escalation: { mode: 'workspace-write' as const, additionalWritableRoots: [binding.root], justification: gated.escalation.justification } }
            : {}),
        })
      } catch (error) {
        if (error instanceof ProjectBoundaryError) return json(error.result)
        if (error instanceof ArgumentError) return json(blocked('project', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}

async function runStaticInspect(binding: ProjectBinding, exec: ScopedExecution) {
  const facts: StaticProjectFacts = await inspectStaticProject({
    projectRoot: binding.root,
    fs: binding.fs as unknown as Parameters<typeof inspectStaticProject>[0]['fs'],
    signal: exec.signal,
  })
  return {
    status: 'succeeded' as const,
    action: 'project.inspect',
    evidence: facts.leads.map((lead) => ({ kind: lead.kind, source: lead.path })),
    cleanup: 'not-needed' as const,
    facts,
  }
}

interface DiscoveryDeps {
  readonly services: Services
  readonly binding: ProjectBinding
  readonly exec: ScopedExecution
  readonly config: AndroidExecutionConfig
  /** 已检测并放行的宿主平台能力（Apple）。 */
  readonly platform: SupportedPlatform
  /**
   * `required` 表示本次发现必须自己取得宿主批准；
   * `covered` 表示调用方（例如 build）的批准计划已经明确覆盖这次复核，
   * 因此不再发第二次批准请求。两种模式的其他门（CLI/隐私/只读/Apple）完全相同。
   */
  readonly approvalMode?: 'required' | 'covered'
  /** A build approval covers this exact CLI path, not a later executable resolution. */
  readonly expectedCliPath?: string
  /** 外部工程的一次性升级；缺省表示工程在会话工作区内。 */
  readonly escalation?: Escalation
}

/** 经批准运行 CLI 并把报告解析成动态事实；任何一步不符即不可用。 */
export async function discoverBuildFacts(
  deps: DiscoveryDeps,
  observedAt: string,
): Promise<{ ok: true; facts: DynamicProjectFacts } | { ok: false; outcome: OperationOutcome }> {
  const { services, binding, exec, config, platform } = deps
  const platformChanged = await recheckPlatform(services, exec, 'project.discover-build', platform)
  if (platformChanged) return { ok: false, outcome: platformChanged }
  if (!config.androidCli) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'Android CLI executable is not configured (androidCli.executable)') }
  }
  if (config.privacy === undefined) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'Android CLI usage-collection privacy is not configured: verified-disabled or explicit-user-opt-in') }
  }
  if (binding.external && deps.escalation === undefined) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'external project execution requires an approved scoped plan') }
  }
  const effectiveMode = gradleScope(binding).mode
  if (effectiveMode === 'read-only') {
    // 发现会写 AGP 元数据；只读会话里失败关闭，而不是半途被沙箱拒绝。
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'discovery writes project metadata and requires a workspace-write (or wider) session policy') }
  }
  let cliPath: string
  try {
    cliPath = await services.subprocess.resolveExecutable(config.androidCli, undefined, exec.signal)
  } catch (error) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', error instanceof Error ? error.message : String(error)) }
  }
  if (!platform.isAbsoluteHostPath(cliPath)) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'Android CLI did not resolve to an absolute host path') }
  }

  if (deps.expectedCliPath !== undefined && cliPath !== deps.expectedCliPath) {
    return { ok: false, outcome: blocked('project.discover-build', 'TARGET_CHANGED', 'CLI path no longer matches the exact approved build re-verification plan') }
  }
  const describeArgs = ['describe', `--project_dir=${binding.root}`]
  if (deps.approvalMode !== 'covered') {
    await checkProjectExecution(services, binding, exec)
    const approved = await askApproval(services, exec, PROJECT_TOOL, platform,
      `Run the configured Android CLI in ${binding.root}: "${cliPath} --version" then "${cliPath} ${describeArgs.join(' ')}". `
      + `It invokes Gradle and writes AGP metadata/caches inside the project; usage collection is ${config.privacy}.`
      + describeGradleScope(binding, platform, config, deps.escalation)
      + ` Network and device effects are not confined by the file sandbox; the approved wrapper is pinned by path and version/report policy is ${CLI_VERSION_POLICY}.`)
    if (approved) return { ok: false, outcome: approved }
  }

  const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
  if (!after || policyKey(after) !== policyKey(binding)) {
    return { ok: false, outcome: blocked('project.discover-build', 'POLICY_CHANGED', 'session policy changed after approval; retry required') }
  }

  await checkProjectExecution(services, binding, exec)
  const runOptions = {
    cwd: binding.root,
    ...gradleScope(binding),
    env: gradleEnvironment(binding, platform, config),
    beforeSpawn: () => checkProjectExecution(services, binding, exec),
  }
  const version = await runBounded(services, {
    executable: cliPath, args: ['--version'], ...runOptions,
    timeoutMs: VERSION_TIMEOUT_MS, outputMaxBytes: 64 * 1024,
  }, exec.signal)
  const versionMapped = mapRun('project.discover-build', version, [])
  if ('status' in versionMapped) return { ok: false, outcome: versionMapped }
  const cliVersion = parseAndroidCliVersion(versionMapped.result.stdout.text)
  if (!cliVersion) {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', `Android CLI version output must be stable semver (${CLI_VERSION_POLICY}): ${versionMapped.result.stdout.text.trim() || 'unknown'}`) }
  }

  const describe = await runBounded(services, {
    executable: cliPath, args: describeArgs, ...runOptions,
    timeoutMs: DISCOVERY_TIMEOUT_MS, outputMaxBytes: 1024 * 1024,
  }, exec.signal)
  const describeMapped = mapRun('project.discover-build', describe, [])
  if ('status' in describeMapped) return { ok: false, outcome: describeMapped }
  if (describeMapped.result.exitCode !== 0) {
    return { ok: false, outcome: failed('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'Android CLI describe did not complete successfully') }
  }
  let parsed: { gradleWrapper: string; modules: DynamicProjectFacts['modules'] }
  try {
    parsed = parseAndroidCliDescribe(describeMapped.result.stdout.text, binding.root, platform)
  } catch (error) {
    // 实测：CLI 在 Gradle 失败时仍以 exit 0 结束，只在 stderr 打印 FAILURE。
    // 把有界的 stderr 末尾带上，否则使用者只看到"报告缺某一行"而不知真因。
    const reason = error instanceof Error ? error.message : String(error)
    const stderrTail = describeMapped.result.stderr.text.trim().split('\n').slice(-6).join(' | ').slice(0, 800)
    return {
      ok: false,
      outcome: failed('project.discover-build', 'CAPABILITY_UNAVAILABLE',
        stderrTail.length > 0 ? `${reason} (CLI stderr tail: ${stderrTail})` : reason),
    }
  }
  const wrapper = await binding.fs.resolve(parsed.gradleWrapper, { signal: exec.signal })
  if ((await binding.fs.stat(wrapper, exec.signal))?.type !== 'file') {
    return { ok: false, outcome: blocked('project.discover-build', 'CAPABILITY_UNAVAILABLE', 'Gradle wrapper declared by the CLI report is not readable') }
  }
  const wrapperBytes = await binding.fs.readBytes(wrapper, exec.signal, 1024 * 1024)
  return {
    ok: true,
    facts: {
      projectRoot: binding.root,
      gradleWrapper: binding.fs.processPath(wrapper),
      cliVersion,
      observedAt,
      modules: parsed.modules,
      provenance: 'android-cli-describe',
      cliPath,
      inputDigests: { gradlew: sha256(wrapperBytes), cli: sha256(cliPath) },
    },
  }
}

/* -------------------------------------------------------------------- 构建 */

function createBuildTool(ctx: AndroidToolContext, getConfig: () => AndroidExecutionConfig, observations: ObservationStore) {
  return {
    name: BUILD_TOOL,
    description: 'Run one exact Gradle build or test task for facts discovered by satellite_android_project, after host approval. No arbitrary flags, no additional tasks, no device interaction.',
    parameters: {
      action: { type: 'string', enum: ['build', 'test'], required: true, description: 'build: assemble the selected variant. test: run the selected variant unit-test task.' },
      observationId: { type: 'string', required: true, description: 'Id from satellite_android_project discover-build; it expires after a few minutes.' },
      project: { type: 'string', description: 'Project directory: relative to the session workspace, or an absolute path outside it; must match the observation. Defaults to the workspace root.' },
      sandboxPermissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'External project only; optional legacy field. Both values retain workspace-write confinement with this project as an exact extra writable root, never unconfined.' },
      justification: { type: 'string', description: 'Optional reason for building this external project in this call.' },
      module: { type: 'string', required: true, description: 'Gradle module path exactly as reported, for example ":app".' },
      variant: { type: 'string', required: true, description: 'Variant name exactly as reported, for example "debug".' },
      clean: { type: 'boolean', description: 'Run "clean" before the selected task; defaults to false.' },
      offline: { type: 'boolean', description: 'Pass --offline; defaults to false.' },
      rerunTasks: { type: 'boolean', description: 'Pass --rerun-tasks; defaults to false.' },
    },
    output: toolOutput,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        rejectUnknownKeys(args, ['action', 'observationId', 'project', 'module', 'variant', 'clean', 'offline', 'rerunTasks', 'sandboxPermissions', 'justification'])
        const config = getConfig()
        const action = requireEnum(args.action, 'action', ['build', 'test'] as const)
        const gate = executionGate(config, action, 'cli')
        if (gate) return json(gate)
        const observationId = requireText(args.observationId, 'observationId', 128)
        const modulePath = requireText(args.module, 'module', 512)
        const variant = requireText(args.variant, 'variant', 128)
        const clean = args.clean === undefined ? false : requireBoolean(args.clean, 'clean')
        const offline = args.offline === undefined ? false : requireBoolean(args.offline, 'offline')
        const rerunTasks = args.rerunTasks === undefined ? false : requireBoolean(args.rerunTasks, 'rerunTasks')

        const project = args.project === undefined ? undefined : requireProjectPath(args.project, 'project')
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        // 与 discover-build 使用同一个项目根解析路径，子项目观测才能被构建消费。
        const binding = await bindProject(services, exec, project)
        if (isOutcome(binding)) return json(binding)
        const hostPlatform = await requireSupportedPlatform(services, exec, action)
        if (!hostPlatform.ok) return json(hostPlatform.outcome)

        const gated = escalationGate(binding, action, {
          ...(args.sandboxPermissions !== undefined ? { sandboxPermissions: String(args.sandboxPermissions) } : {}),
          ...(args.justification !== undefined ? { justification: String(args.justification) } : {}),
        }, exec)
        if (!gated.ok) return json(gated.outcome)
        const found = observations.getFor(observationId, exec.agent?.id ?? 'unknown')
        if (!found.ok) return json(blocked(action, found.code, found.message))
        const facts = found.observation.facts
        if (facts.projectRoot !== binding.root) {
          return json(blocked(action, 'TARGET_CHANGED', 'build observation belongs to a different project root'))
        }
        if (binding.mode === 'read-only') {
          return json(blocked(action, 'CAPABILITY_UNAVAILABLE', 'Gradle writes outputs and requires a workspace-write (or wider) session policy'))
        }

        const module = facts.modules.find((entry) => entry.path === modulePath)
        if (!module) return json(blocked(action, 'TARGET_REQUIRED', `module is not declared by the build observation: ${modulePath}`))
        if (!module.variants.some((entry) => entry.name === variant)) {
          return json(blocked(action, 'TARGET_REQUIRED', `variant is not declared for ${modulePath}: ${variant}`))
        }

        const suffix = `${variant.charAt(0).toUpperCase()}${variant.slice(1)}`
        const gradleTask = action === 'build' ? `${modulePath}:assemble${suffix}` : `${modulePath}:test${suffix}UnitTest`
        const taskNames = [...(clean ? ['clean'] : []), gradleTask]
        const flags = [
          '--console=plain',
          ...(offline ? ['--offline'] : []),
          ...(rerunTasks ? ['--rerun-tasks'] : []),
          // 本次围栏内执行，不复用其他权限上下文的 daemon。
          ...(binding.external ? ['--no-daemon'] : []),
        ]
        const argv = [...taskNames, ...flags]
        // Gradle 默认写 ~/.gradle；在 workspace-write 会话里同样不可写，定向到工作区。
        const env = gradleEnvironment(binding, hostPlatform.platform, config)
        await checkProjectExecution(services, binding, exec)

        const approved = await askApproval(services, exec, BUILD_TOOL, hostPlatform.platform,
          `Run "${facts.gradleWrapper} ${argv.join(' ')}" in ${binding.root} (module ${modulePath}, variant ${variant}). `
          + `It writes build outputs and caches under the workspace and may download dependencies. Session sandbox: ${binding.mode} at ${binding.workspaceRoot}. `
          + `No device operation is requested by this tool. Before the build starts, re-check facts with "${facts.cliPath} --version" then "${facts.cliPath} describe --project_dir=${binding.root}".`
          + describeGradleScope(binding, hostPlatform.platform, config, gated.escalation))
        if (approved) return json(approved)

        const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
        if (!after || policyKey(after) !== policyKey(binding)) {
          return json(blocked(action, 'POLICY_CHANGED', 'session policy changed after approval; retry required'))
        }

        // 批准后重新发现：项目模型或选择变化时不执行构建。
        const reverified = await discoverBuildFacts(
          { services, binding, exec, config, platform: hostPlatform.platform, approvalMode: 'covered', expectedCliPath: facts.cliPath, ...(gated.escalation ? { escalation: gated.escalation } : {}) },
          new Date().toISOString(),
        )
        if (!reverified.ok) {
          return json(blocked(action, 'TARGET_CHANGED', `re-verification failed before building: ${reverified.outcome.error?.message ?? reverified.outcome.status}`))
        }
        if (digestDynamicFacts(sha256, reverified.facts) !== found.observation.modelDigest) {
          return json(blocked(action, 'TARGET_CHANGED', 'project build facts changed after the observation; discover again before building'))
        }
        if (!reverified.facts.modules.find((entry) => entry.path === modulePath)?.variants.some((entry) => entry.name === variant)) {
          return json(blocked(action, 'TARGET_CHANGED', 'the selected module/variant is no longer declared'))
        }

        const run = await runBounded(services, {
          executable: facts.gradleWrapper, args: argv, cwd: binding.root,
          ...gradleScope(binding),
          beforeSpawn: () => checkProjectExecution(services, binding, exec),
          timeoutMs: config.operationTimeoutMs, outputMaxBytes: config.outputMaxBytes,
          ...(env ? { env } : {}),
        }, exec.signal)
        const mapped = mapRun(action, run, [
          { kind: 'gradle-task', source: argv.join(' '), digest: sha256(`${modulePath}:${variant}`) },
        ])
        if ('status' in mapped) {
          if (mapped.status === 'failed' && mapped.error?.code === 'TIMEOUT') {
            return json(effectUnknown(action, 'EFFECT_UNKNOWN', 'Gradle did not finish before its deadline; build outputs may be partial'))
          }
          return json(mapped)
        }
        const result = mapped.result
        const failedBuild = result.exitCode !== 0
        // 退出码 0 不等于产物存在：核对 CLI 报告里该变体声明的产物路径。
        const expectedArtifacts = action === 'build'
          ? (facts.modules.find((entry) => entry.path === modulePath)?.variants
              .find((entry) => entry.name === variant)?.artifacts ?? [])
          : []
        const artifactEvidence: OperationEvidence[] = []
        const missingArtifacts: string[] = []
        for (const artifact of expectedArtifacts) {
          const target = await binding.fs.resolve(artifact.path, { signal: exec.signal })
          const info = await binding.fs.stat(target, exec.signal)
          if (!info || info.type !== 'file') {
            missingArtifacts.push(artifact.path)
            continue
          }
          const entry: { kind: string; source: string; digest?: string } = { kind: 'artifact', source: artifact.path }
          if (typeof info.size === 'number' && info.size <= ARTIFACT_DIGEST_LIMIT) {
            entry.digest = sha256(await binding.fs.readBytes(target, exec.signal, ARTIFACT_DIGEST_LIMIT))
          }
          artifactEvidence.push(entry)
        }
        const artifactProblem = !failedBuild && expectedArtifacts.length > 0 && missingArtifacts.length > 0
        return json({
          status: failedBuild || artifactProblem ? 'failed' : 'succeeded',
          action,
          evidence: [
            { kind: 'gradle-task', source: argv.join(' '), digest: sha256(`${modulePath}:${variant}`) },
            ...artifactEvidence,
            { kind: 'stdout', source: 'bounded process output', digest: sha256(result.stdout.text) },
          ],
          cleanup: result.cleanup === 'completed' ? 'not-needed' : 'failed',
          stdout: result.stdout.text,
          stderr: result.stderr.text,
          truncated: result.stdout.truncated || result.stderr.truncated,
          ...(expectedArtifacts.length > 0
            ? { artifacts: { expected: expectedArtifacts.length, verified: artifactEvidence.length, missing: missingArtifacts } }
            : {}),
          // 本次进程的额外工程根写入结果，不能误报成 unconfined。
          ...(binding.external && gated.escalation !== undefined
            ? { escalation: { mode: 'workspace-write' as const, additionalWritableRoots: [binding.root], justification: gated.escalation.justification } }
            : {}),
          ...(run.ok && run.result.unconfined ? { unconfined: true } : {}),
          ...(failedBuild
            ? { error: { code: 'CAPABILITY_UNAVAILABLE', message: `Gradle exited with ${result.exitCode}` } }
            : artifactProblem
              ? { error: { code: 'EFFECT_UNKNOWN', message: `Gradle exited 0 but these declared artifacts are missing: ${missingArtifacts.join(', ')}` } }
              : {}),
        })
      } catch (error) {
        if (error instanceof ProjectBoundaryError) return json(error.result)
        if (error instanceof ArgumentError) return json(blocked('build', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}

/* ------------------------------------------------------- UI 旅程与采集 */

/**
 * 旅程与采集共用同一份"adb 已解析、项目已绑定"的依赖对象。
 * 两个模块都只执行固定 argv；批准由本层在调用前完成。
 */
function deviceLikeDeps(
  services: Services,
  binding: ProjectBinding,
  exec: ScopedExecution,
  config: AndroidExecutionConfig,
  serial: string,
): JourneyDeps & CaptureDeps {
  const cleanup: DeviceCleanup = createDeviceCleanup({
    runner: services.cleanupRunner, adbPath: config.adbPath as string, serial,
    ...(config.serverEndpoint !== undefined ? { serverEndpoint: config.serverEndpoint } : {}),
    binding: {
      root: binding.root, mode: binding.mode, workspaceRoot: binding.workspaceRoot,
      ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
    },
  })
  return {
    cleanup,
    // JourneyFs 是 CaptureFs 的子集；这里给出完整适配器，两个模块共用一份。
    fs: binding.fs as unknown as CaptureDeps['fs'],
    sandbox: services.sandbox,
    subprocess: services.subprocess,
    binding: {
      root: binding.root, mode: binding.mode, workspaceRoot: binding.workspaceRoot,
      ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
    },
    exec,
    adbPath: config.adbPath as string,
    ...(config.serverEndpoint !== undefined ? { serverEndpoint: config.serverEndpoint } : {}),
    operationTimeoutMs: config.operationTimeoutMs,
    outputMaxBytes: config.outputMaxBytes,
  }
}

function createJourneyTool(
  ctx: AndroidToolContext,
  getConfig: () => AndroidExecutionConfig,
  observations: ReturnType<typeof createDeviceObservationStore>,
  lock: ReturnType<typeof createDeviceLock>,
  grants: ApprovalGrants,
) {
  return {
    name: JOURNEY_TOOL,
    description: 'Run one bounded UI journey on an explicitly named device: a fixed list of tap/text/key/wait/assert steps with screenshot capture. Each step maps to one exact adb command; asserts that cannot be evaluated fail instead of passing. Asks host approval once per session and device for the journey action type; the approved grant is reused for the rest of that session (a delegated role asks its delegating parent session for the first approval).',
    parameters: {
      serial: { type: 'string', required: true, description: 'Exact device serial; must match the observation.' },
      observationId: { type: 'string', required: true, description: 'Id from satellite_android_device discover. The device is re-verified and locked before the first step.' },
      applicationId: { type: 'string', required: true, description: 'Reverse-DNS package under test.' },
      steps: {
        type: 'array', required: true, items: {
          // `items` 是值 schema：DSL 不允许在这里写 required（必填性由解析器强制）。
          type: 'object', additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['tap', 'text', 'key', 'wait', 'assert-foreground', 'assert-ui-text', 'screenshot'], description: 'Exact action of this step; supply only the fields listed for it.' },
            x: { type: 'integer', description: 'tap only: x coordinate, 0–100000.' },
            y: { type: 'integer', description: 'tap only: y coordinate, 0–100000.' },
            text: { type: 'string', description: 'text: max 1024 printable ASCII chars; punctuation and leading "-" allowed, literal %s rejected; no Unicode input. assert-ui-text: max 512 chars.' },
            // 枚举直接取解析器的键表：描述与解析器不允许再各写一份。
            key: { type: 'string', enum: [...JOURNEY_KEYS], description: 'key only: one of the listed key codes, exactly as spelled.' },
            ms: { type: 'integer', description: 'wait only: 1–30000 milliseconds.' },
            package: { type: 'string', description: 'assert-foreground only: the reverse-DNS package that must be in the foreground.' },
            output: { type: 'string', description: 'screenshot only: workspace-relative path for the PNG; new files only.' },
          },
        },
        description: 'At most 30 steps, executed in order; the first failed step stops the rest. Unknown fields are rejected before any device command runs.',
      },
    },
    output: toolOutput,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        const config = getConfig()
        const gate = executionGate(config, 'journey', 'adb')
        if (gate) return json(gate)
        // observationId 属于工具层的目标绑定，不属于旅程本身；解析前剥离。
        const { observationId: journeyObservation, ...journeyArgs } = args
        const request = parseJourneyRequest(journeyArgs)
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        const binding = await bindProject(services, exec)
        if (isOutcome(binding)) return json(binding)
        if (!config.adbPath) return json(blocked('journey', 'CAPABILITY_UNAVAILABLE', 'adb executable is not configured (adbPath)'))
        const hostPlatform = await requireSupportedPlatform(services, exec, 'journey')
        if (!hostPlatform.ok) return json(hostPlatform.outcome)
        // 先核对观测再请求批准：拒绝理由里不能出现未经核对的目标。
        const peeked = observations.getFor(journeyObservation as string | undefined ?? '', exec.agent?.id ?? 'unknown')
        if (!peeked.ok) return json(blocked('journey', peeked.code, peeked.message))
        if (peeked.observation.identity.serial !== request.serial) {
          return json(blocked('journey', 'TARGET_CHANGED', 'request serial does not match the observation'))
        }
        const approved = await askApproval(services, exec, JOURNEY_TOOL, hostPlatform.platform,
          `${describeJourneyPlan(request)} Verified target: ${peeked.observation.identity.serial} (transport ${peeked.observation.identity.transportId}).`, {
            grants,
            reuse: { actionType: 'journey', target: request.serial, world: adbWorld(config) },
          })
        if (approved) return json(approved)
        const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
        if (!after || policyKey(after) !== policyKey(binding)) {
          return json(blocked('journey', 'POLICY_CHANGED', 'session policy changed after approval; retry required'))
        }
        const deps = deviceLikeDeps(services, binding, exec, config, request.serial)
        const deviceDeps = deviceDepsFor(services, binding, exec, config)
        if (isOutcome(deviceDeps)) return json(deviceDeps)
        const prepared = await prepareObservedTarget(deviceDeps, lock, observations, {
          action: 'journey', serial: request.serial, observationId: journeyObservation as string | undefined,
        }, binding)
        if (!prepared.ok) return json(prepared.outcome)
        try {
          return json(await runJourney(deps, request, Date.now()))
        } finally {
          prepared.release()
        }
      } catch (error) {
        if (error instanceof ArgumentError) return json(blocked('journey', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}

function createCaptureTool(
  ctx: AndroidToolContext,
  getConfig: () => AndroidExecutionConfig,
  observations: ReturnType<typeof createDeviceObservationStore>,
  lock: ReturnType<typeof createDeviceLock>,
  grants: ApprovalGrants,
) {
  return {
    name: CAPTURE_TOOL,
    description: 'Run one bounded capture on an explicitly named device: logcat dump, screen recording, perfetto trace or meminfo. Each action completes start → bounded window → stop → pull → verify → cleanup inside one call, and artifacts are verified on disk. Asks host approval once per session, device and capture action; each approved capture action is reused for the rest of that session (a delegated role asks its delegating parent session for the first approval).',
    parameters: {
      action: { type: 'string', enum: ['logcat', 'record', 'perfetto', 'memory'], required: true, description: 'Capture kind. memory requires applicationId; perfetto requires configPath.' },
      serial: { type: 'string', required: true, description: 'Exact device serial; must match the observation.' },
      observationId: { type: 'string', required: true, description: 'Id from satellite_android_device discover. The device is re-verified and locked for the capture.' },
      applicationId: { type: 'string', description: 'Package scope for logcat (--pid) and the subject of memory.' },
      durationSeconds: { type: 'integer', required: true, description: 'Bounded capture window, 1–120 seconds.' },
      output: { type: 'string', required: true, description: 'Workspace-relative artifact path; new files only.' },
      configPath: { type: 'string', description: 'perfetto only: workspace-relative existing trace config file.' },
    },
    output: toolOutput,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>, nativeExec: unknown) {
      const exec = nativeExec as ScopedExecution
      try {
        const config = getConfig()
        const gate = executionGate(config, 'capture', 'adb')
        if (gate) return json(gate)
        const { observationId: captureObservation, ...captureArgs } = args
        const request = parseCaptureRequest(captureArgs)
        const services = servicesFor(ctx, exec)
        if (isOutcome(services)) return json(services)
        const binding = await bindProject(services, exec)
        if (isOutcome(binding)) return json(binding)
        if (!config.adbPath) return json(blocked('capture', 'CAPABILITY_UNAVAILABLE', 'adb executable is not configured (adbPath)'))
        const hostPlatform = await requireSupportedPlatform(services, exec, 'capture')
        if (!hostPlatform.ok) return json(hostPlatform.outcome)
        const peeked = observations.getFor(captureObservation as string | undefined ?? '', exec.agent?.id ?? 'unknown')
        if (!peeked.ok) return json(blocked('capture', peeked.code, peeked.message))
        if (peeked.observation.identity.serial !== request.serial) {
          return json(blocked('capture', 'TARGET_CHANGED', 'request serial does not match the observation'))
        }
        const approved = await askApproval(services, exec, CAPTURE_TOOL, hostPlatform.platform,
          `${describeCapturePlan(request)} Verified target: ${peeked.observation.identity.serial} (transport ${peeked.observation.identity.transportId}).`, {
            grants,
            reuse: { actionType: `capture.${request.action}`, target: request.serial, world: adbWorld(config) },
          })
        if (approved) return json(approved)
        const after = resolvePolicy(services.sandboxPolicy, exec.agent?.session)
        if (!after || policyKey(after) !== policyKey(binding)) {
          return json(blocked('capture', 'POLICY_CHANGED', 'session policy changed after approval; retry required'))
        }
        const deps: CaptureDeps = { ...deviceLikeDeps(services, binding, exec, config, request.serial) }
        const deviceDeps = deviceDepsFor(services, binding, exec, config)
        if (isOutcome(deviceDeps)) return json(deviceDeps)
        const prepared = await prepareObservedTarget(deviceDeps, lock, observations, {
          action: 'capture', serial: request.serial, observationId: captureObservation as string | undefined,
        }, binding)
        if (!prepared.ok) return json(prepared.outcome)
        try {
          return json(await runCapture(deps, request, Date.now()))
        } finally {
          prepared.release()
        }
      } catch (error) {
        if (error instanceof ArgumentError) return json(blocked('capture', 'ARGUMENT_INVALID', error.message))
        throw error
      }
    },
  }
}
