/**
 * 共享截图链：`screencap -p <设备文件>` → `pull` → 工作区核对，设备副本由调用方 finally 清理。
 *
 * 该链同时被 journey 的 screenshot 步骤与 `satellite_android_device` 的独立截图使用，
 * 因此这里只依赖一个很小的执行端口：
 * - 端口负责把设备参数拼成真实 adb 调用（包括 `-L <endpoint>` 与 `-s <serial>`）；
 * - 端口负责登记设备临时文件（实现 `DeviceCleanup.own` 的调用方必须同时保留删除责任）。
 *
 * 不变量：
 * - 输出目录必须已存在、目标文件必须不存在：不把旧产物当成新截图；
 * - screencap 与 pull 的非零退出都算失败，不只看进程是否启动；
 * - 拉回后必须经文件系统核对存在、非空并取摘要，空文件不算截图；
 * - 本模块不删除设备文件，也不把清理失败当成成功。
 */

import { createHash } from 'node:crypto'

import type { ExecutionErrorCode, OperationEvidence } from './contracts.ts'

/** 设备上的临时目录：所有截图中间产物都写在这里，并由调用方在 finally 清理。 */
export const DEVICE_TMP_DIR = '/data/local/tmp'
/** 截图产物摘要的限量读取上限。 */
export const SCREENSHOT_DIGEST_MAX_BYTES = 16 * 1024 * 1024

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

/** 设备临时路径：只由本模块生成，不接受调用方提供。 */
export function deviceTempPath(suffix: string, token: string): string {
  const safe = suffix.replace(/[^A-Za-z0-9._-]/gu, '')
  return `${DEVICE_TMP_DIR}/satellite-${token}${safe ? `.${safe}` : ''}`
}

/** 本模块实际使用的文件系统能力（与 DSH fs 服务一致）。 */
export interface ScreenshotFs {
  resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<unknown>
  stat(target: unknown, signal?: AbortSignal): Promise<{ type: string; size?: number } | undefined>
  processPath(target: unknown): string
  readBytes(target: unknown, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
}

export interface ScreenshotCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly exitCode: number | null
}

export type ScreenshotRunOutcome =
  | { readonly ok: true; readonly result: ScreenshotCommandResult }
  | {
    readonly ok: false
    readonly status: 'failed' | 'cancelled' | 'blocked' | 'effect-unknown'
    readonly code?: ExecutionErrorCode
    readonly detail: string
  }

/** 执行端口：只接收 adb 之后的参数；endpoint/serial 由端口自己的真实调用方式统一前置。 */
export interface ScreenshotPort {
  run(
    args: readonly string[],
    options?: { readonly effect?: boolean },
  ): Promise<ScreenshotRunOutcome>
  /** 登记本次调用生成的设备临时文件，调用方必须在 finally 中删除。 */
  ownDeviceFile(path: string): void
}

export interface ScreenshotDeps {
  readonly fs: ScreenshotFs
  readonly binding: { readonly root: string }
  readonly serial: string
  readonly outputMaxBytes: number
  readonly signal: AbortSignal
  readonly port: ScreenshotPort
}

export type ScreenshotOutcome =
  | {
    readonly ok: true
    readonly evidence: OperationEvidence
    readonly devicePath: string
  }
  | {
    readonly ok: false
    readonly status: 'failed' | 'cancelled' | 'blocked' | 'effect-unknown'
    readonly code?: ExecutionErrorCode
    readonly detail: string
  }

type OutputCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'TARGET_REQUIRED' | 'TARGET_CHANGED'; readonly detail: string }

/** 输出目录必须已存在，目标文件必须尚未存在。 */
async function checkOutput(deps: ScreenshotDeps, output: string): Promise<OutputCheck> {
  const parent = output.includes('/') ? output.slice(0, output.lastIndexOf('/')) : '.'
  const parentTarget = await deps.fs.resolve(parent, { cwd: deps.binding.root, signal: deps.signal })
  const parentInfo = await deps.fs.stat(parentTarget, deps.signal)
  if (!parentInfo || parentInfo.type !== 'directory') {
    return {
      ok: false,
      code: 'TARGET_REQUIRED',
      detail: `output directory does not exist in the workspace: ${parent}`,
    }
  }
  const target = await deps.fs.resolve(output, { cwd: deps.binding.root, signal: deps.signal })
  const existing = await deps.fs.stat(target, deps.signal)
  if (existing) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      detail: `output already exists; screenshots never overwrite an existing file: ${output}`,
    }
  }
  return { ok: true }
}

/** 拉回产物后用文件系统核对存在、非空与摘要；核对不了就不算成功。 */
async function verifyArtifact(
  deps: ScreenshotDeps,
  output: string,
): Promise<{ ok: true; evidence: OperationEvidence } | { ok: false; detail: string }> {
  const target = await deps.fs.resolve(output, { cwd: deps.binding.root, signal: deps.signal })
  const info = await deps.fs.stat(target, deps.signal)
  if (!info || info.type !== 'file') return { ok: false, detail: `pulled screenshot is missing or not a regular file: ${output}` }
  if ((info.size ?? 0) <= 0) return { ok: false, detail: `pulled screenshot is empty: ${output}` }
  try {
    const bytes = await deps.fs.readBytes(target, deps.signal, SCREENSHOT_DIGEST_MAX_BYTES)
    return {
      ok: true,
      evidence: { kind: 'artifact', source: deps.fs.processPath(target), digest: sha256(bytes) },
    }
  } catch (error) {
    return { ok: false, detail: `pulled screenshot could not be read back for verification: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function stderrTail(value: string): string {
  const tail = value.trim().slice(-512)
  return tail.length > 0 ? `: ${tail}` : ''
}

/**
 * 执行一次截图：前置检查 → screencap → pull → 核对。
 * 设备文件由调用方通过 `port.ownDeviceFile` 登记并在自己的 finally 中删除。
 */
export async function captureScreenshot(
  deps: ScreenshotDeps,
  request: { readonly output: string; readonly token: string },
): Promise<ScreenshotOutcome> {
  const checked = await checkOutput(deps, request.output)
  if (!checked.ok) return { ok: false, status: 'blocked', code: checked.code, detail: checked.detail }

  const devicePath = deviceTempPath('png', request.token)
  deps.port.ownDeviceFile(devicePath)

  const capture = await deps.port.run(['shell', 'screencap', '-p', devicePath], { effect: true })
  if (!capture.ok) return capture
  if (capture.result.truncated) {
    // screencap 到设备文件不应产生大量 stdout；被截断说明形状不符，不能当作成功。
    return { ok: false, status: 'failed', detail: 'screencap produced unexpected truncated output; the device file was not confirmed' }
  }
  if (capture.result.exitCode !== 0) {
    return { ok: false, status: 'failed', detail: `screencap exited with ${capture.result.exitCode}${stderrTail(capture.result.stderr)}` }
  }

  const pull = await deps.port.run(['pull', devicePath, request.output])
  if (!pull.ok) return pull
  if (pull.result.exitCode !== 0) {
    return { ok: false, status: 'failed', detail: `could not pull the screenshot from the device${stderrTail(pull.result.stderr)}` }
  }

  const verified = await verifyArtifact(deps, request.output)
  if (!verified.ok) return { ok: false, status: 'failed', detail: verified.detail }
  return { ok: true, evidence: verified.evidence, devicePath }
}
