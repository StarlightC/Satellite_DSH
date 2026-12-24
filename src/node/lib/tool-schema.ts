/**
 * `satellite_node` 的作者 DSL 规格与本地校验。
 *
 * `defineTool` 的 parameters / output.schema 使用 dsh-tools 的作者 DSL，
 * 不是原始 JSON Schema：required 是每个属性上的布尔值，object 必须显式声明
 * additionalProperties，且只允许固定的键集合。这里实现同一套规则，
 * 让规格错误在单元测试阶段暴露，而不是等到插件激活失败。
 */

import type { ParameterPropertySpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { NODE_TIERS } from './config.js'

const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples']
const SCALAR_TYPES = ['string', 'number', 'integer', 'boolean', 'null']

/** 作者 DSL 的值节点在本地校验里按松散记录处理，由 lintValueSchema 负责收窄。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface LintValueSchemaOptions {
  readonly allowRequired?: boolean
}

/**
 * 校验一个作者 DSL 值节点。
 * @returns 违规列表；空数组表示合法
 */
export function lintValueSchema(
  spec: unknown,
  path = 'schema',
  options: LintValueSchemaOptions = {},
): string[] {
  const allowRequired = options.allowRequired === true
  if (!isRecord(spec)) return [`${path} must be a value schema object`]
  const allowed = [...ANNOTATION_KEYS, ...(allowRequired ? ['required'] : [])]
  const keys = Object.keys(spec)

  if (allowRequired && 'required' in spec && spec.required !== true) {
    return [`${path}.required must be true when present`]
  }

  const problems: string[] = []
  for (const key of keys) {
    if (['oneOf', 'type', 'properties', 'additionalProperties', 'items', 'enum', 'const'].includes(key)) continue
    if (!allowed.includes(key)) problems.push(`${path}.${key} is not supported by the value schema DSL`)
  }
  if (problems.length > 0) return problems

  if ('oneOf' in spec) {
    if ('type' in spec) problems.push(`${path} cannot declare both type and oneOf`)
    const branches = spec.oneOf
    if (!Array.isArray(branches) || branches.length < 2) {
      problems.push(`${path}.oneOf must be an array of at least two value schemas`)
    } else {
      const list: readonly unknown[] = branches
      list.forEach((branch, index) => {
        problems.push(...lintValueSchema(branch, `${path}.oneOf[${index}]`))
      })
    }
    return problems
  }

  const type = spec.type
  if (type === 'json') return problems

  if (type === 'object') {
    if (typeof spec.additionalProperties !== 'boolean') {
      problems.push(`${path}.additionalProperties must be explicitly true or false`)
    }
    if ('properties' in spec) {
      if (!isRecord(spec.properties)) {
        problems.push(`${path}.properties must be an object of value schemas`)
      } else {
        for (const [key, property] of Object.entries(spec.properties)) {
          problems.push(...lintValueSchema(property, `${path}.properties.${key}`, { allowRequired: true }))
        }
      }
    }
    return problems
  }

  if (type === 'array') {
    if ('items' in spec) problems.push(...lintValueSchema(spec.items, `${path}.items`))
    return problems
  }

  if (typeof type === 'string' && SCALAR_TYPES.includes(type)) {
    if ('enum' in spec && (!Array.isArray(spec.enum) || spec.enum.length === 0)) {
      problems.push(`${path}.enum must be a non-empty array of scalar values`)
    }
    return problems
  }

  problems.push(`${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`)
  return problems
}

/** parameters 是隐式属性映射：顶层直接是 名称 -> 值节点。 */
export function lintParameterSchema(spec: unknown, path = 'parameters'): string[] {
  if (!isRecord(spec)) return [`${path} must be an object of value schemas`]
  const problems: string[] = []
  for (const [key, property] of Object.entries(spec)) {
    problems.push(...lintValueSchema(property, `${path}.${key}`, { allowRequired: true }))
  }
  return problems
}

export const PARAMETERS_SCHEMA = Object.freeze({
  node: { type: 'string', required: true, description: '要运行的基础节点标识' },
  task: { type: 'string', required: true, description: '本次节点的有界任务，包含范围与停止条件' },
  unit: { type: 'string', description: '实施单元标识；同一节点的不同单元互不串用记录' },
  tier: {
    type: 'string', enum: NODE_TIERS,
    description: '节点角色档，与任务执行难度独立；默认只用于 solution/implement/review。省略用节点默认，显式档须有映射。resume 省略继承原选择，改档须新建调用并携带证据。',
  },
  facts: {
    type: 'json',
    description:
      '本次任务已有的语义事实（例如 projectKind），只作为方法判断，不是授权凭证。' +
      '事实名是扁平键，点号是键名的一部分，不解析嵌套对象。' +
      'projectKind 表示项目平台，由插件读取当前会话工作区自动识别，调用方通常不需要传；显式传入可覆盖识别结果（显式值优先）：Android 项目通常为 "android"（示例：{"projectKind":"android"}），插件自动识别结果为 "android" 或 "other"。识别失败时 Android 专项会暂停并在提示里要求补充。' +
      '例如 {"acceptance.required":true}（作为 facts 的值）：默认启用的处理决定扩展会在 after 阶段暂停；' +
      '用返回的 token 作为 resume 并提交 decision 继续，base 不重跑。' +
      '嵌套写法 {"acceptance":{"required":true}} 不会触发该暂停。',
  },
  resume: { type: 'string', description: '暂停时返回的 token，用于恢复同一节点调用' },
  decision: { type: 'string', description: '恢复时提交的业务决定；不能代替宿主批准' },
} as const satisfies Record<string, ParameterPropertySpec>)

export const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: '本次节点调用的结果；暂停时返回 token 供恢复同一调用。',
  properties: {
    kind: { type: 'string', required: true, description: 'completed | failed | suspended | cancelled | blocked' },
    node: { type: 'string', required: true },
    token: { type: 'string', description: '暂停时用于恢复同一节点调用' },
    stage: { type: 'string', description: '暂停发生在 before 还是 after' },
    reason: { type: 'string' },
    missing: { type: 'array', items: { type: 'string' } },
    missingDetails: {
      type: 'array',
      description: '暂停时每个缺失事实的可选取值、示例与要求者扩展；不改变 missing 数组本身',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fact: { type: 'string', required: true },
          extension: { type: 'string', required: true },
          values: { type: 'array', items: { type: 'string' } },
          example: { type: 'json' },
        },
      },
    },
    conflicts: { type: 'array', items: { type: 'string' } },
    blocked: { type: 'array', items: { type: 'string' } },
    ran: { type: 'array', items: { type: 'string' } },
    extensions: {
      type: 'array',
      description: '已运行扩展的原始结果与错误，含暂停前已有证据；不是授权凭证',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          slot: { type: 'string', required: true },
          status: { type: 'string', enum: ['completed', 'failed', 'blocked', 'needs_decision'], required: true },
          note: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
    sandbox: {
      type: 'array',
      items: { type: 'string' },
      description: '已在创建边界核验的角色沙箱模式；不能验证权限时拒绝启动',
    },
    selection: {
      type: 'object', additionalProperties: false,
      description: '本次调用冻结的基础角色选择；不代表已执行。',
      properties: {
        role: { type: 'string', required: true },
        tier: { type: 'string', enum: NODE_TIERS },
      },
    },
    execution: {
      type: 'object', additionalProperties: false,
      description: '已确认启动的基础角色及其显式请求路由（非子会话模型读回）；恢复时保留原记录，不代表重新启动或业务通过。',
      properties: {
        role: { type: 'string', required: true },
        provider: { type: 'string' },
        model: { type: 'string' },
      },
    },
    result: { type: 'string', description: '基础节点的实际结果摘要' },
    parentAction: {
      type: 'object', additionalProperties: false,
      description:
        '基础节点交回的父请求票据审计（目标工具、精确参数、来源与有效期）。'
        + '它是可审计的数据，不是用户同意、批准或权限提升，也不能重放；原工具的用户许可条件与宿主批准仍独立。',
      properties: {
        status: { type: 'string', enum: ['ready', 'expired', 'dropped'], description: 'ready：本次结果原样最终交付后才可执行一次；expired/dropped：不可执行', required: true },
        tool: { type: 'string', required: true, description: '目标原工具名' },
        arguments: { type: 'json', required: true, description: '交回的精确参数；主 Agent 只能按原样调用一次' },
        ticket: { type: 'string', description: '本次发布票据标识；仅用于审计与关联' },
        source: {
          type: 'object', additionalProperties: false, required: true,
          properties: {
            node: { type: 'string', required: true },
            unit: { type: 'string' },
            runId: { type: 'string', required: true },
          },
        },
        expiresAt: { type: 'string', required: true, description: '从请求起算的绝对过期时间；恢复不刷新' },
        note: { type: 'string' },
      },
    },
    approvalRoute: {
      type: 'object', additionalProperties: false,
      description:
        '运行时（审批 broker / 版本管理父交接 / 父请求 broker）对本次子调用审批路线的机器记录，不来自子节点正文；'
        + '不是批准或权限。无记录或 asked=false/not-asked 表示从未向宿主发起，不是宿主拒绝；只有 outcome=rejected/cancelled 才是宿主拒绝/取消。',
      properties: {
        mediated: {
          type: 'array', required: true,
          description: '每次子调用的委派宿主审批（恢复时为复用的基础记录加本次扩展记录）',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              role: { type: 'string', required: true },
              tool: { type: 'string', required: true },
              childCallId: { type: 'string' },
              asked: { type: 'boolean', required: true, description: '是否已向宿主审批服务提交请求（不代表审批界面已显示；父策略 never 时为 false）' },
              outcome: {
                type: 'string', enum: ['allowed-once', 'rejected', 'cancelled', 'unavailable', 'error', 'not-asked'],
                description: '宿主结果；not-asked 表示未发起；缺省表示节点结束时仍未得到结果',
              },
              note: { type: 'string' },
            },
          },
        },
        omitted: { type: 'integer', description: '超出记录上限而未列出的条数' },
        handback: {
          type: 'object', additionalProperties: false,
          description: '基础 child 的父请求交回状态；published 时见 parentAction',
          properties: {
            status: {
              type: 'string', required: true,
              enum: ['unavailable', 'not-requested', 'rejected', 'published', 'held', 'discarded'],
            },
            note: { type: 'string' },
          },
        },
      },
    },
  },
} as const satisfies ValueSchemaSpec)
