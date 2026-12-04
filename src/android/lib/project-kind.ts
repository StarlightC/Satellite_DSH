/**
 * `projectKind` provider：由插件读取会话工作区的项目标记，产出平台事实。
 *
 * 纯定义模块，不导入 Cordis：工作区读取面与取消信号由节点工具在调用时注入。
 * 它只声明 `provides`，不改写调用方显式传入的事实；读取失败或超界时不提供，
 * 让消费者照常走“缺事实”的暂停提示。
 */

import type { Match, Readiness, SlotExtension, SlotFacts } from '../../lib/contracts.js'
import { MATCH_NO, MATCH_YES, READY } from '../../lib/contracts.js'
import type { ProjectKindFileSystem } from './execution/project.js'
import { PROJECT_KIND_OTHER, detectProjectKind } from './execution/project.js'
import { PROJECT_KIND, PROJECT_KIND_FACT } from './extension.js'

/** 需要 `projectKind` 的公共插槽；每个插槽一个 provider，交由 registry 先执行再重算。 */
export const PROJECT_KIND_SLOTS = Object.freeze([
  'context.before',
  'solution.before',
  'review.after',
  'validate.before',
  'validate.after',
  'signoff.before',
] as const)

/** 稳定 id：槽位名换成连字符，避免与真实扩展 id 混淆。 */
export function projectKindProviderId(slot: string): string {
  return `android.project-kind.${slot.split('.').join('-')}`
}

/** 节点工具注入的只读工作区读取面。 */
interface WorkspaceReadScope {
  readonly root: string
  readonly fs: ProjectKindFileSystem
}

interface ProviderExecution {
  readonly workspace?: WorkspaceReadScope
  readonly signal?: AbortSignal
}

export function createAndroidProjectKindProvider(slot: string): SlotExtension {
  return {
    id: projectKindProviderId(slot),
    slot,
    slotVersion: 1,
    provides: [PROJECT_KIND_FACT],
    // 调用方显式传入的值优先：已有事实时不运行，也不覆盖。
    match(facts: SlotFacts): Match {
      return facts.values[PROJECT_KIND_FACT] === undefined ? MATCH_YES : MATCH_NO
    },
    ready(): Readiness {
      return READY
    },
    // 只接受本扩展真正识别的两个值，且绝不覆盖已有事实。
    verify(name: string, value: unknown, facts: SlotFacts): boolean {
      if (name !== PROJECT_KIND_FACT) return false
      if (facts.values[PROJECT_KIND_FACT] !== undefined) return false
      return value === PROJECT_KIND || value === PROJECT_KIND_OTHER
    },
    async run(execution: unknown): Promise<unknown> {
      const scope = execution as ProviderExecution | undefined
      const workspace = scope?.workspace
      if (!workspace || typeof workspace.root !== 'string') {
        return { status: 'completed', note: '会话工作区读取能力不可用，未推断 projectKind' }
      }
      const kind = await detectProjectKind({
        projectRoot: workspace.root,
        fs: workspace.fs,
        signal: scope?.signal ?? new AbortController().signal,
      })
      if (kind === undefined) {
        return { status: 'completed', note: '工作区读取失败或超出有界范围，未推断 projectKind' }
      }
      return { status: 'completed', facts: { [PROJECT_KIND_FACT]: kind } }
    },
  }
}

/** 本组件注册的全部 `projectKind` provider（每个需要的插槽一个）。 */
export function createAndroidProjectKindProviders(): readonly SlotExtension[] {
  return PROJECT_KIND_SLOTS.map((slot) => createAndroidProjectKindProvider(slot))
}
