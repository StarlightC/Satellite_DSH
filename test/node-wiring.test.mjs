import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { defineTool, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { DEFAULT_CONFIG } from '../lib/node/lib/config.js'

import { createAndroidValidationContext } from '../lib/android/lib/extension.js'
import { ANDROID_SKILL_NAMES, createAndroidNodeExtensions } from '../lib/android/lib/node-extensions.js'
import { createAndroidProjectKindProviders } from '../lib/android/lib/project-kind.js'
import { createNodeCatalog, MATCH_YES, READY } from '../lib/contracts.js'
import { createSlotRegistry } from '../lib/registry.js'
import { resourceDirFrom } from '../lib/skills.js'
import { Config } from '../lib/node/index.js'
import { createNodeRuntime } from '../lib/node/lib/wiring.js'

// 从**构建产物入口**推导资源目录：构建后入口在 lib/node/，资源仍在包根的 node/。
const RESOURCE_DIR = resourceDirFrom(new URL('../lib/node/index.js', import.meta.url).href, 'node')
/** 真实包目录：`RoleConfig.cwd` 的写范围核对需要一个真实工作区。 */
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Exact live registry for fake parents/children (`ctx.agents.get`). */
const LIVE = new Map()
/** Tool names probed through the child's installed guards while it runs. */
const PROBE_TOOLS = ['satellite_node', 'edit', 'write', 'bash', 'read', 'skill']

/**
 * Fake exact child Agent: its scoped ctx records guards, prompt sections, the
 * pre-step barrier and scope effects exactly where the runtime installs them.
 */
function makeChild(id, session) {
  const child = { id, session, guards: [], sections: [], preSteps: [], effects: [], tools: new Map(), stepTools: [] }
  const tools = {
    guard(fn) { child.guards.push(fn); return () => {} },
    register(definition) {
      child.tools.set(definition.name, definition)
      return () => { if (child.tools.get(definition.name) === definition) child.tools.delete(definition.name) }
    },
    get(name) { return child.tools.get(name) },
  }
  child.ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'systemPrompt') return { section(section) { child.sections.push(section); return () => {} } }
      return undefined
    },
    on(name, listener) {
      if (name === 'agent/pre-step') child.preSteps.push(listener)
      return () => {}
    },
    effect(fn) { child.effects.push(fn()) },
  }
  /** Run the child's pre-step chain the way the agent loop does: tools are captured first. */
  child.step = async (signal = new AbortController().signal) => {
    child.stepTools.push([...child.tools.keys()])
    let decision = { kind: 'enter', messages: [] }
    for (const listener of [...child.preSteps].reverse()) {
      const inner = decision
      decision = await listener({ agent: child, signal, messages: [] }, async () => inner)
    }
    return decision
  }
  /** Release the child scope (runs its effect disposers). */
  child.release = () => { for (const dispose of child.effects.splice(0)) dispose?.() }
  return child
}

function fakeDefineTool(options) {
  return { name: options.name, description: options.description, options }
}

/**
 * 装配级测试台。
 *
 * `withSandbox` 打开宿主侧的三个前提：`ctx.on`（`session/created` 订阅）、
 * `ctx.get('sessions')`、`ctx.get('sandboxPolicy')`。假的 `startActivation` 模拟
 * `dsh-session` 的 `create()`：先 `enter` 再**同步** `announce`，也就是同步派发
 * `session/created`，然后才返回 activation。
 * `interlopers` 用来在真正属于本次委派的子会话**之前**插入别的会话，验证识别不是"窗口内第一个就认"。
 */
function setup({
  withSkills = true,
  withSubagents = true,
  reply = '子 Agent 的正文结果',
  resultError,
  llm,
  selection,
  withRuntime = true,
  config,
  withSandbox = true,
  external = false,
  continuable,
  beforeCreate,
  // Runs after agent/created + subagent/start, before the receipt returns.
  afterCreate,
  emitRunStart = true,
  // Receipt-after long run: the result never settles on its own (only the barrier step runs).
  hangResult = false,
  // Extra tool names whose first guard reason is recorded while the child is active.
  probeTools = [],
  setupMode,
  appendError = false,
  resolveError = false,
  readbackMode,
  // 只挂载会话事件与策略服务中的一个，用来验证"部分缺失也退化为不施加"。
  withSandboxPolicy = withSandbox,
  interlopers = [],
  afterListeners = [],
  earlierAgentListeners = [],
  laterAgentListeners = [],
  // 会话工作区：`RoleConfig.cwd` 的包含关系与存在性都以它为边界。
  workspace = '/fake/project',
  // 可替换的会话工作区文件系统；false 模拟宿主未提供 fs（projectKind 无法自动识别）。
  workspaceFs,
  // F1 回归：允许测试替换 skills.snapshot 的实现。
  skillsSnapshot,
  // 子 Agent 进入 active 后、本次运行结果返回前执行：用于真实地调用 child 作用域工具。
  childRun,
  defineToolImpl = fakeDefineTool,
  // Root `tools.guard` + `tools/result` hooks (host pipeline stand-in); false = an old host shape.
  withHostGuard = true,
  // A real cordis Context with ToolRuntime: root tools/guards/events go through the real pipeline.
  realHost,
} = {}) {
  const catalog = createNodeCatalog()
  const registry = createSlotRegistry(catalog)
  const calls = {
    activations: [], tools: [], skills: [], nodes: [], sessions: [], sandboxEvents: [],
    children: [],
    // 父作用域可见的 plugin_manager 稳定定义（测试替身，绝不执行真实安装/审批）。
    pluginManager: {
      ...fakeDefineTool({ name: 'plugin_manager', description: 'fixture plugin_manager', parameters: {} }),
      parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
    },
  }
  const disposers = []
  const skillNames = new Set()
  // 默认是一份可读的普通项目（无 Android 标记）；`workspaceFs: false` 模拟读不到。
  const fsService = workspaceFs === false
    ? undefined
    : (workspaceFs ?? fakeWorkspaceFiles({ root: workspace }))
  const sessionListeners = []
  const agentListeners = [...earlierAgentListeners]
  const runListeners = { 'subagent/start': [], 'subagent/end': [], 'tools/result': [] }
  const hostGuards = []
  let sessionSequence = 0

  // 模拟官方 fold：最后一条 sandbox/mode 事件就是该会话的覆盖；没有事件时是部署默认。
  const sandboxPolicy = {
    resolve({ session }) {
      if (resolveError && session.header?.origin === 'subagent') throw new Error('resolve failed')
      if (readbackMode !== undefined && session.header?.origin === 'subagent') return { mode: readbackMode }
      const last = [...(session.events ?? [])].reverse().find((entry) => entry.type === 'sandbox/mode')
      return { mode: last?.data.mode ?? 'workspace-write', workspaceRoot: '/fake/project' }
    },
  }

  function makeSession(header = {}) {
    sessionSequence += 1
    const id = header.id ?? `child-${sessionSequence}`
    return {
      id,
      // header 由调用方给全（`origin` 缺省就是"不是子会话"）；这里只补 id 与 cwd。
      header: { id, cwd: '/fake/project', ...header },
      events: [],
      // DSH 0.2.2 Session: append is illegal until session/created has completed.
      published: false,
      append(type, data) {
        if (!this.published) throw new Error('Session append before session/created completed')
        if (appendError) throw new Error('append failed')
        this.events.push({ type, data })
        if (type === 'sandbox/mode') calls.sandboxEvents.push({ sessionId: id, type, data })
        return this.events.length
      },
    }
  }

  /** 同步派发一次 `session/created`，与 dsh-session 的 announce 一致。 */
  function fireSession(header) {
    const session = makeSession(header)
    calls.sessions.push(session)
    for (const listener of [...sessionListeners]) listener(session)
    session.published = true
    return session
  }

  const ctx = {
    satelliteSlots: {
      defineNode(nodeId, options) {
        calls.nodes.push(nodeId)
        return catalog.defineNode(nodeId, options)
      },
      register: (extension) => registry.register(extension),
      resolve: (slot, facts, view, definitions) => registry.resolve(slot, facts, view, definitions),
      snapshot: () => registry.snapshot(),
      hasSlot: (name) => catalog.has(name),
      onSlotsChanged: () => () => {},
    },
    get(name) {
      if (name === 'skills' && withSkills) {
        return {
          register(skill) {
            calls.skills.push(skill)
            skillNames.add(skill.name)
            return () => {}
          },
          async snapshot(options) {
            if (skillsSnapshot) return skillsSnapshot(options)
            return { skills: [...skillNames].map((entry) => ({ name: entry })), complete: true }
          },
        }
      }
      if (name === 'subagents' && withSubagents) {
        return {
          getProvider: () => ({
            continuable,
            ...(external ? {} : { prepareContinuable: async () => ({}) }),
            capabilities: { agentOptions: true, persona: true, toolFilter: true, depthLimit: true, outputSchema: true },
          }),
          resolveMaxDepth: (value) => value,
          async startActivation(spec) {
            const entry = { ...spec }
            calls.activations.push(entry)
            if (beforeCreate) await beforeCreate(spec)
            let child
            if (withSandbox) {
              for (const header of interlopers) fireSession(header)
              const session = fireSession({ id: spec.childId, parentSession: spec.parent.id, origin: 'subagent' })
              if (setupMode) session.append('sandbox/mode', { mode: setupMode, source: 'delegation' })
              child = makeChild(spec.childId, session)
              entry.child = child
              LIVE.set(child.id, child)
              calls.children.push(child)
              for (const listener of agentListeners) await listener({ agent: child, source: { kind: 'new' } })
              if (emitRunStart) for (const listener of runListeners['subagent/start']) {
                listener({ runId: `run-${spec.childId}`, provider: spec.provider, parentSessionId: spec.parent.id, id: spec.childId, local: true })
              }
              calls.executed ??= []
              calls.executed.push({ childId: spec.childId, mode: sandboxPolicy.resolve({ session }).mode })
              if (afterCreate) await afterCreate({ child, spec, runListeners })
            }
            return {
              childId: spec.childId,
              messageId: `message-${spec.childId}`,
              get result() {
                return (async () => {
                  if (child) {
                    // The driver was woken at acceptance; it reaches the model only through the barrier.
                    entry.decision = await child.step()
                    entry.denied = PROBE_TOOLS.filter((name) => child.guards.some((guard) => guard({ name, agent: child }) !== undefined))
                    entry.reasons = Object.fromEntries(probeTools.map((name) => [name, child.guards.map((guard) => guard({ name, agent: child })).find(Boolean)]))
                    entry.persona = child.sections.map((section) => section.text({ scope: child })).filter(Boolean).join('\n') || undefined
                    if (childRun) await childRun({ child, entry, spec })
                  }
                  if (resultError) throw resultError
                  if (hangResult) { calls.hanging = true; await new Promise(() => {}) }
                  return { stopReason: 'completed', output: [{ type: 'text', text: reply }] }
                })()
              },
              dispose: async () => {
                calls.disposed ??= []
                calls.disposed.push(spec.childId)
                if (child) { LIVE.delete(child.id); child.release() }
              },
            }
          },
        }
      }
      if (name === 'agents') return { get: (id) => LIVE.get(id) }
      if (name === 'workingDirectory') return { ensure: async () => workspace }
      if (name === 'fs') return fsService
      if (name === 'llm') return llm
      if (name === 'subagentModelSelection') return selection
      if (name === 'sandboxPolicy' && withSandboxPolicy) return sandboxPolicy
      if (name === 'sessions' && withSandbox) return { list: () => calls.sessions }
      return undefined
    },
    tools: {
      register(definition) {
        calls.tools.push(definition)
        return () => {}
      },
      guard: !withHostGuard ? undefined : (fn) => {
        hostGuards.push(fn)
        return () => { const index = hostGuards.indexOf(fn); if (index >= 0) hostGuards.splice(index, 1) }
      },
      get(name, scope) {
        // Scoped registration (child agent scope) is visible only to that scope; the
        // global plugin_manager stays visible to every scope.
        if (scope && typeof scope === 'object' && scope.tools instanceof Map) {
          return scope.tools.get(name) ?? (name === 'plugin_manager' ? calls.pluginManager : undefined)
        }
        if (name === 'satellite_node') return calls.tools.find((tool) => tool.name === name)
        if (name === 'plugin_manager') return calls.pluginManager
        return undefined
      },
      executable(name, scope) { return ctx.tools.get(name, scope) },
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
  }
  if (realHost) {
    ctx.tools = {
      register: (definition) => { calls.tools.push(definition); return realHost.tools.register(definition) },
      guard: (fn) => realHost.tools.guard(fn),
      // Fake child scopes keep their own map; every other lookup is the real registry.
      get: (name, scope) => (scope && typeof scope === 'object' && scope.tools instanceof Map
        ? scope.tools.get(name) ?? realHost.tools.get(name)
        : realHost.tools.get(name, scope)),
      setRoot: realHost.tools.setRoot,
    }
  }
  if (withSandbox) {
    ctx.on = (name, listener) => {
      if (realHost && name.startsWith('tools/')) return realHost.on(name, listener)
      const listeners = name === 'session/created' ? sessionListeners : runListeners[name] ?? agentListeners
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }
  }

  const runtime = withRuntime
    ? createNodeRuntime({ ctx, config, defineTool: defineToolImpl, resourceDir: RESOURCE_DIR })
    : undefined
  // 晚于本插件注册的监听器：用来验证"我们之后还有写入者"时仍然失败关闭。
  for (const listener of afterListeners) sessionListeners.push(listener)
  for (const listener of laterAgentListeners) agentListeners.push(listener)
  /**
   * Host-pipeline stand-in for the fake ctx: guards see the pre-wrapper execution with
   * an executor token, the body runs, then `tools/result` gets the frozen final
   * outcome. `finalize` may replace the final result (wrapper/post-execute change).
   */
  async function hostCall(args, exec, { finalize } = {}) {
    const full = { name: 'satellite_node', arguments: args, callId: 'call-1', ...exec, token: Symbol('tool-execution') }
    for (const guard of hostGuards) {
      const reason = guard(full)
      if (reason !== undefined) throw new Error(reason)
    }
    let result
    try {
      const value = await runtime.tool.options.execute(args, full)
      result = { isError: false, value: JSON.parse(JSON.stringify(value)), content: [] }
    } catch (error) {
      result = { isError: true, error: { message: String(error) }, content: [] }
    }
    if (finalize) result = await finalize(result)
    for (const listener of [...runListeners['tools/result']]) listener(Object.freeze(full), result)
    return result.isError ? result : result.value
  }
  return { ctx, calls, registry, runtime, disposers, skillNames, fireSession, runListeners, hostCall }
}

/** F1 回归用台架：记录 skills.snapshot 收到的 view options，并允许改返回。 */
function fixtureSkillsProbe(seen) {
  let snapshotImpl = null
  const base = setup({
    skillsSnapshot(next) { snapshotImpl = next },
  })
  const originalGet = base.ctx.get.bind(base.ctx)
  base.ctx.get = (name) => {
    const value = originalGet(name)
    if (name !== 'skills' || !value) return value
    return {
      ...value,
      async snapshot(options) {
        seen.push(options)
        if (snapshotImpl) return snapshotImpl(options)
        return value.snapshot(options)
      },
    }
  }
  return {
    ...base,
    setSnapshot(next) { snapshotImpl = next },
  }
}

function fakeExec(id = 'session-1', mode = 'workspace-write') {
  const agent = { id, session: { header: { id, cwd: '/fake/project' }, events: [{ type: 'sandbox/mode', data: { mode } }] } }
  LIVE.set(id, agent)
  return { agent, signal: new AbortController().signal }
}

/** 模拟 Android 组件：注册自己的技能与扩展（与真实入口同一份声明）。 */
function mountAndroid({ registry, skillNames }) {
  for (const extension of [
    ...createAndroidProjectKindProviders(),
    createAndroidValidationContext(),
    ...createAndroidNodeExtensions(),
  ]) {
    registry.register(extension)
  }
  for (const name of ANDROID_SKILL_NAMES) skillNames.add(name)
}

/**
 * 内存会话工作区：只实现节点注入给扩展的只读读取面。
 * 目录由文件路径推导，便于构造 Android/Node 两类项目夹具。
 */
function fakeWorkspaceFiles({ root = '/fake/project', files = {} } = {}) {
  const dirs = new Set([root])
  for (const file of Object.keys(files)) {
    let dir = file.slice(0, file.lastIndexOf('/'))
    while (dir.length > root.length) {
      dirs.add(dir)
      dir = dir.slice(0, dir.lastIndexOf('/'))
    }
  }
  const stat = async (target) => {
    if (target.targetKey in files) return { type: 'file', size: Buffer.byteLength(files[target.targetKey]) }
    if (dirs.has(target.targetKey)) return { type: 'directory' }
    return undefined
  }
  return {
    async resolve(path, options = {}) {
      const key = path.startsWith('/')
        ? path
        : path === '.'
          ? (options.cwd ?? root)
          : `${options.cwd ?? root}/${path}`
      return { targetKey: key, displayPath: key }
    },
    stat,
    async listDir(target) {
      const prefix = `${target.targetKey}/`
      const names = new Set()
      for (const file of Object.keys(files)) {
        if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split('/')[0])
      }
      for (const dir of dirs) {
        if (dir !== target.targetKey && dir.startsWith(prefix)) names.add(dir.slice(prefix.length).split('/')[0])
      }
      return [...names].sort().map((name) => ({ name, type: `${prefix}${name}` in files ? 'file' : 'directory' }))
    },
    processPath: (target) => target.targetKey,
    contains: (parent, child) => child.targetKey === parent.targetKey
      || child.targetKey.startsWith(`${parent.targetKey}/`),
    async readBytes(target, _signal, maxBytes) {
      const content = files[target.targetKey] ?? ''
      if (Buffer.byteLength(content) > maxBytes) throw new Error('FS_TOO_LARGE')
      return Buffer.from(content)
    },
  }
}

test('角色说明复用装配配置并实时读取扩展，不启动角色或改变路由', () => {
  const config = Config({
    nodes: { validate: { role: 'custom-check' } },
    roles: { 'custom-check': { label: '项目检查', objective: '检查项目约定', sandbox: 'read-only' } },
    routes: [{ role: 'obsolete', provider: 'missing', model: 'untouched', maxTokens: 10 }],
  })
  const { runtime, registry, calls } = setup({ config })
  const first = runtime.describeRoles()
  assert.equal(first.roles.find((role) => role.role === 'validation').bindings.length, 0)
  const custom = first.roles.find((role) => role.role === 'custom-check')
  assert.equal(custom.label, '项目检查')
  assert.equal(custom.bindings[0].node, 'validate')
  assert.equal(first.roles.some((role) => role.role === 'obsolete'), false)
  const remove = registry.register(createAndroidValidationContext())
  assert.equal(runtime.describeRoles().roles.find((role) => role.role === 'android-context').bindings.length, 1)
  remove()
  assert.equal(runtime.describeRoles().roles.find((role) => role.role === 'android-context').bindings.length, 0)
  assert.deepEqual(config.routes.get(), [{ role: 'obsolete', provider: 'missing', model: 'untouched', maxTokens: 10 }])
  assert.equal(calls.activations.length, 0)
})

test('装配：声明节点、注册工具，且只注册本包自带的技能', () => {
  const { calls, runtime } = setup()
  assert.deepEqual(calls.nodes, ['context', 'solution', 'implement', 'validate', 'review', 'signoff', 'version-control'])
  assert.deepEqual(runtime.nodeIds, ['context', 'solution', 'implement', 'validate', 'review', 'signoff', 'version-control'])
  assert.deepEqual(calls.tools.map(tool => tool.name), ['satellite_version_control', 'satellite_node'])
  assert.deepEqual(calls.tools[1].options.parameters.node.required, true)
  assert.deepEqual(calls.skills.map((skill) => skill.name), [
    'satellite-base-flow',
    'satellite-validation',
    'satellite-change-review',
    'satellite-investigation',
    'satellite-solution',
    'satellite-acceptance',
    'satellite-implementation',
    'satellite-version-control',
    'figma-design-inspection',
  ])
})

test('缺guard只阻塞显式version-control，不影响旧节点；扩展不能取得保留角色身份', async () => {
  const { runtime, calls, registry } = setup({ withHostGuard: false })
  assert.equal(calls.activations.length, 0)
  const blocked = await runtime.tool.options.execute({ node: 'version-control', task: '明确请求status' }, fakeExec())
  assert.match(blocked.result, /guard/)
  assert.equal(calls.activations.length, 0)
  const ordinary = await runtime.tool.options.execute({ node: 'context', task: '旧调查节点' }, fakeExec())
  assert.equal(ordinary.kind, 'completed')
  registry.register(syntheticExtension({ id: 'test.reserved-role', slot: 'context.before', role: 'version-control', skill: 'satellite-version-control' }))
  const before = calls.activations.length
  const extension = await runtime.tool.options.execute({ node: 'context', task: '不能通过扩展调用保留角色' }, fakeExec('another'))
  assert.notEqual(extension.kind, 'completed')
  assert.equal(calls.activations.length, before)
})

test('没有技能表或子 Agent 服务时报告阻塞而不是抛错', () => {
  const noSkills = setup({ withSkills: false })
  assert.equal(noSkills.calls.skills.length, 0)
  const readiness = noSkills.runtime.checkRoleAndSkill('validation', 'satellite-base-flow')
  assert.equal(readiness.ready, false)
  assert.match(readiness.reason, /技能注册表/)

  const noSubagents = setup({ withSubagents: false })
  const second = noSubagents.runtime.checkRoleAndSkill('validation', 'satellite-base-flow')
  assert.equal(second.ready, false)
  assert.match(second.reason, /子 Agent 服务/)
})

test('readiness 只查 getProvider：宿主没有 subagents.list 也能就绪', () => {
  const { ctx, runtime } = setup()
  // 真实 DSH 0.2.2-alpha.3 `SubagentRuntime` 没有 list()；这里直接以缺少 list 的宿主形状验证。
  assert.equal(typeof ctx.get('subagents').list, 'undefined')
  assert.deepEqual(runtime.checkRoleAndSkill('validation', 'satellite-base-flow'), { ready: true })
})

test('readiness 用单次 getProvider 保留后端未注册与能力缺失诊断', () => {
  const unregistered = setup()
  const originalGet = unregistered.ctx.get.bind(unregistered.ctx)
  unregistered.ctx.get = (name) => {
    const value = originalGet(name)
    return name === 'subagents' ? { ...value, getProvider: () => undefined } : value
  }
  const missing = unregistered.runtime.checkRoleAndSkill('validation', 'satellite-base-flow')
  assert.equal(missing.ready, false)
  assert.match(missing.reason, /子 Agent 后端未注册：spawn/)
  assert.deepEqual(missing.missing, ['spawn'])

  const noCapabilities = setup()
  const get = noCapabilities.ctx.get.bind(noCapabilities.ctx)
  noCapabilities.ctx.get = (name) => {
    const value = get(name)
    return name === 'subagents' ? { ...value, getProvider: () => ({}) } : value
  }
  const unsupported = noCapabilities.runtime.checkRoleAndSkill('validation', 'satellite-base-flow')
  assert.equal(unsupported.ready, false)
  assert.match(unsupported.reason, /无法读取后端能力：spawn/)
  assert.deepEqual(unsupported.missing, ['spawn'])
})

test('before/base/after 全链路：领域扩展先跑，再跑基础节点', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '验证通过' })
  mountAndroid({ registry, skillNames })

  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '跑一次真实验证', facts: { projectKind: 'android' } },
    fakeExec(),
  )

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'validate')
  assert.deepEqual(
    calls.activations.map((activation) => activation.label),
    ['android.validation-context:android-context', 'satellite_node:validate'],
  )
  const base = calls.activations[1]
  assert.equal(base.provider, 'spawn')
  assert.equal(base.delivery, 'caller')
  assert.equal(base.cwd, '/fake/project')
  assert.deepEqual(base.denied, ['satellite_node'])
  assert.ok(base.persona, '默认 persona 不应被行配置顶掉')
  assert.match(base.prompt[0].text, /跑一次真实验证/)
  assert.match(calls.activations[0].prompt[0].text, /确认当前模块、变体/)
  assert.match(value.result, /验证通过/)
  assert.deepEqual(value.ran, ['android.validation-context'], '完成结果应报告实际执行的扩展')
})

test('review 节点：走完 before/base/after，子 Agent 用 change-review 的路由与只读工具过滤', async () => {
  const { ctx, calls, registry } = setup({ withRuntime: false, reply: '审查结论：未发现已证实缺陷' })
  const configured = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'change-review', ...configured }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  // 审查节点自己的 before/after 插槽必须先被声明，扩展才注册得上。
  for (const [id, slot] of [
    ['test.review-before', 'review.before'],
    ['test.review-after', 'review.after'],
  ]) {
    registry.register({
      id,
      slot,
      slotVersion: 1,
      match: () => MATCH_YES,
      ready: () => READY,
      run: () => ({ status: 'completed' }),
    })
  }

  const value = await scoped.tool.options.execute({ node: 'review', task: '独立审查当前差异' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'review')
  assert.deepEqual(value.ran, ['test.review-before', 'test.review-after'])
  assert.deepEqual(calls.activations.map((entry) => entry.label), ['satellite_node:review'])

  const base = calls.activations[0]
  assert.equal(base.provider, 'spawn')
  assert.deepEqual(base.agentOptions, configured, '审查角色按角色路由绑定模型')
  assert.deepEqual(base.denied, ['satellite_node', 'edit', 'write'])
  assert.equal(base.denied.includes('bash'), false)
  assert.equal(base.denied.includes('read'), false)
  assert.match(base.persona, /未验证/)
  assert.match(base.prompt[0].text, /独立审查当前差异/)
  assert.match(base.prompt[0].text, /satellite-change-review/)
  assert.match(value.result, /审查结论/)
})

test('context 节点：走完 before/base/after，子 Agent 用 investigation 的路由与只读工具过滤', async () => {
  const { ctx, calls, registry } = setup({ withRuntime: false, reply: '事实：入口在 src/node/lib/wiring.ts；缺口：未核对部署层覆盖' })
  const configured = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'investigation', ...configured }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  // 调查节点自己的 before/after 插槽必须先被声明，扩展才注册得上。
  for (const [id, slot] of [
    ['test.context-before', 'context.before'],
    ['test.context-after', 'context.after'],
  ]) {
    registry.register({
      id,
      slot,
      slotVersion: 1,
      match: () => MATCH_YES,
      ready: () => READY,
      run: () => ({ status: 'completed' }),
    })
  }

  const value = await scoped.tool.options.execute({ node: 'context', task: '有界调查：节点插槽的装配路径' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'context')
  assert.deepEqual(value.ran, ['test.context-before', 'test.context-after'])
  assert.deepEqual(calls.activations.map((entry) => entry.label), ['satellite_node:context'])

  const base = calls.activations[0]
  assert.equal(base.provider, 'spawn')
  assert.deepEqual(base.agentOptions, configured, '调查角色按角色路由绑定模型')
  assert.deepEqual(base.denied, ['satellite_node', 'edit', 'write'])
  assert.equal(base.denied.includes('bash'), false)
  assert.equal(base.denied.includes('read'), false)
  assert.match(base.persona, /缺口/)
  assert.match(base.prompt[0].text, /有界调查：节点插槽的装配路径/)
  assert.match(base.prompt[0].text, /satellite-investigation/)
  assert.match(value.result, /事实：入口在/)
})

test('solution 节点：走完 before/base/after，子 Agent 用 solution-design 的路由与只读工具过滤', async () => {
  const { ctx, calls, registry } = setup({ withRuntime: false, reply: '推荐方案：复用现有装配；需要的决定：由谁定路由默认值' })
  const configured = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'solution-design', ...configured }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  // 方案节点自己的 before/after 插槽必须先被声明，扩展才注册得上。
  for (const [id, slot] of [
    ['test.solution-before', 'solution.before'],
    ['test.solution-after', 'solution.after'],
  ]) {
    registry.register({
      id,
      slot,
      slotVersion: 1,
      match: () => MATCH_YES,
      ready: () => READY,
      run: () => ({ status: 'completed' }),
    })
  }

  const value = await scoped.tool.options.execute(
    { node: 'solution', task: '把当前差异的事实转成可评审的方案' },
    fakeExec(),
  )

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'solution')
  assert.deepEqual(value.ran, ['test.solution-before', 'test.solution-after'])
  assert.deepEqual(calls.activations.map((entry) => entry.label), ['satellite_node:solution'])

  const base = calls.activations[0]
  assert.equal(base.provider, 'spawn')
  assert.deepEqual(base.agentOptions, configured, '方案角色按角色路由绑定模型')
  assert.deepEqual(base.denied, ['satellite_node', 'edit', 'write'])
  assert.equal(base.denied.includes('bash'), false)
  assert.equal(base.denied.includes('read'), false)
  assert.match(base.persona, /不编造信心/)
  assert.match(base.prompt[0].text, /把当前差异的事实转成可评审的方案/)
  assert.match(base.prompt[0].text, /satellite-solution/)
  assert.match(value.result, /推荐方案/)
})

test('implement 节点：走完 before/base/after，继承父权限而不是通过 cwd 授权', async () => {
  const { ctx, calls, registry } = setup({
    withRuntime: false,
    withSandbox: true,
    workspace: PACKAGE_ROOT,
    reply: '实施单元：改了 X；检查：typecheck 通过',
  })
  const scoped = createNodeRuntime({
    ctx,
    config: {},
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  for (const [id, slot] of [
    ['test.implement-before', 'implement.before'],
    ['test.implement-after', 'implement.after'],
  ]) {
    registry.register({
      id,
      slot,
      slotVersion: 1,
      match: () => MATCH_YES,
      ready: () => READY,
      run: () => ({ status: 'completed' }),
    })
  }

  const value = await scoped.tool.options.execute(
    { node: 'implement', task: '按已同意的单元改一处配置', unit: 'unit-1' },
    fakeExec(),
  )

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'implement')
  assert.deepEqual(value.ran, ['test.implement-before', 'test.implement-after'])
  assert.deepEqual(calls.activations.map((entry) => entry.label), ['satellite_node:implement:unit-1'])

  const base = calls.activations[0]
  assert.equal(base.provider, 'spawn')
  // 写角色：不拒绝 edit/write，但仍拒绝节点入口（禁止递归包裹）。
  assert.deepEqual(base.denied, ['satellite_node'])
  assert.equal(base.denied.includes('edit'), false)
  assert.equal(base.denied.includes('write'), false)
  assert.equal(base.cwd, PACKAGE_ROOT, '只透传当前工作目录，不声称改变权限根')
  assert.match(base.prompt[0].text, /satellite-implementation/)
  assert.match(base.persona, /交回/)
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data), [
    { mode: 'workspace-write', source: 'delegation' },
  ])
  assert.deepEqual(value.sandbox, ['satellite_node:implement:unit-1=workspace-write'])
  assert.match(value.result, /typecheck 通过/)
})

test('implement 节点：未配置 cwd 时子 Agent 用会话工作区（现状不变）', async () => {
  const { calls, runtime } = setup({ withSandbox: true, reply: '实施完成' })

  const value = await runtime.tool.options.execute({ node: 'implement', task: '改一个已同意的单元' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.equal(calls.activations[0].cwd, '/fake/project')
  assert.deepEqual(calls.activations[0].denied, ['satellite_node'])
  assert.deepEqual(value.sandbox, ['satellite_node:implement=workspace-write'])
})

test('旧 role.cwd 的所有非 undefined 值都在创建前拒绝，包括存在的目录', async () => {
  for (const cwd of ['test', PACKAGE_ROOT, '../outside', 'no-such-unit-dir', 123, null, '']) {
    const { calls, runtime } = setup({ config: { roles: { implementation: { cwd } } } })
    const value = await runtime.tool.options.execute({ node: 'implement', task: '改已同意单元' }, fakeExec())
    assert.equal(calls.activations.length, 0)
    assert.equal(value.kind, 'failed')
    assert.match(value.result, /不支持 role.cwd 收窄写范围/)
  }
})

test('signoff 节点：走完 before/base/after，子 Agent 用 acceptance 的路由与只读工具过滤', async () => {
  const { ctx, calls, registry } = setup({ withRuntime: false, reply: '接受：100/100 通过；未验证：真机与发布路径' })
  const configured = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'acceptance', ...configured }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  // 验收节点自己的 before/after 插槽必须先被声明，扩展才注册得上。
  for (const [id, slot] of [
    ['test.signoff-before', 'signoff.before'],
    ['test.signoff-after', 'signoff.after'],
  ]) {
    registry.register({
      id,
      slot,
      slotVersion: 1,
      match: () => MATCH_YES,
      ready: () => READY,
      run: () => ({ status: 'completed' }),
    })
  }

  const value = await scoped.tool.options.execute(
    { node: 'signoff', task: '按证据声明接受与否与剩余限制' },
    fakeExec(),
  )

  assert.equal(value.kind, 'completed')
  assert.equal(value.node, 'signoff')
  assert.deepEqual(value.ran, ['test.signoff-before', 'test.signoff-after'])
  assert.deepEqual(calls.activations.map((entry) => entry.label), ['satellite_node:signoff'])

  const base = calls.activations[0]
  assert.equal(base.provider, 'spawn')
  assert.deepEqual(base.agentOptions, configured, '验收角色按角色路由绑定模型')
  assert.deepEqual(base.denied, ['satellite_node', 'edit', 'write'])
  assert.equal(base.denied.includes('bash'), false)
  assert.equal(base.denied.includes('read'), false)
  assert.match(base.persona, /业务验收/)
  assert.match(base.prompt[0].text, /按证据声明接受与否与剩余限制/)
  assert.match(base.prompt[0].text, /satellite-acceptance/)
  assert.match(value.result, /接受：100\/100/)
})

test('条件未知时在 before 暂停，基础节点不启动；恢复后补交事实再执行', async () => {
  // 模拟宿主没有可读的会话工作区：provider 不提供 projectKind，回退到暂停提示。
  const { ctx, calls, registry, runtime, skillNames } = setup({ workspaceFs: false })
  mountAndroid({ registry, skillNames })
  // validate.after 的证据专项共用同一开关；声明需求后本次验证才能完整走完。
  const requirement = {
    kind: 'unit-test',
    target: { project: '/fake/project', revision: 'rev-1' },
    sources: [{ kind: 'file', location: 'app/src/test/kotlin/SampleTest.kt', revision: 'rev-1' }],
  }

  const suspended = await runtime.tool.options.execute(
    {
      node: 'validate', task: '验证',
      facts: { 'android.validation.required': true, 'android.validation.requirements': [requirement] },
    },
    fakeExec(),
  )
  assert.equal(suspended.kind, 'suspended')
  assert.equal(suspended.stage, 'before')
  assert.deepEqual(suspended.missing, ['projectKind'])
  assert.deepEqual(suspended.missingDetails, [{
    fact: 'projectKind',
    extension: 'android.validation-context',
    values: ['android'],
    example: { projectKind: 'android' },
  }])
  const text = runtime.tool.options.output.render({}, suspended)[0].text
  assert.ok(text.includes(
    '缺少事实：projectKind（可选值：android；示例：{"projectKind":"android"}；要求者：android.validation-context）',
  ))
  assert.ok(suspended.token)
  assert.equal(calls.activations.length, 0, 'base 与扩展都不应启动')

  const resumed = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', resume: suspended.token, facts: { projectKind: 'android' } },
    fakeExec(),
  )
  assert.equal(resumed.kind, 'completed')
  assert.deepEqual(
    calls.activations.map((activation) => activation.label),
    [
      'android.validation-context:android-context',
      'satellite_node:validate',
      'android.validation-evidence:android-context',
    ],
  )
})

test('普通项目普通 validate 不因缺 projectKind 暂停', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '普通验证完成' })
  mountAndroid({ registry, skillNames })

  const value = await runtime.tool.options.execute({ node: 'validate', task: '普通项目验证' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(value.stage, undefined)
  // provider 真实跑过并识别为普通项目；消费者据此不适用。
  assert.deepEqual(value.extensions.map((entry) => entry.id), ['android.project-kind.validate-before'])
  assert.equal(value.extensions[0].status, 'completed')
  assert.deepEqual(calls.activations.map((activation) => activation.label), ['satellite_node:validate'])
})

test('Android 工作区自动识别：无需传入 projectKind 也自动执行 Android 专项', async () => {
  const files = {
    '/fake/project/settings.gradle.kts': 'include(":app")',
    '/fake/project/app/build.gradle.kts': 'plugins { id("com.android.application") }',
  }
  const { calls, registry, runtime, skillNames } = setup({
    reply: 'Android 验证完成',
    workspaceFs: fakeWorkspaceFiles({ files }),
  })
  mountAndroid({ registry, skillNames })

  const value = await runtime.tool.options.execute({ node: 'validate', task: 'Android 项目验证' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.deepEqual(value.extensions.map((entry) => entry.id), [
    'android.project-kind.validate-before',
    'android.validation-context',
  ])
  assert.deepEqual(calls.activations.map((activation) => activation.label), [
    'android.validation-context:android-context',
    'satellite_node:validate',
  ])
})

test('显式传入的 projectKind 优先于自动识别，不被覆盖', async () => {
  // 工作区实际是 Android，但调用方显式声明 other：provider 不应覆盖已提供的事实。
  const files = { '/fake/project/build.gradle': "apply plugin: 'com.android.application'" }
  const { calls, registry, runtime, skillNames } = setup({
    reply: '显式值验证完成',
    workspaceFs: fakeWorkspaceFiles({ files }),
  })
  mountAndroid({ registry, skillNames })

  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '显式平台', facts: { projectKind: 'other' } },
    fakeExec(),
  )
  assert.equal(value.kind, 'completed')
  assert.deepEqual(value.extensions ?? [], [])
  assert.deepEqual(calls.activations.map((activation) => activation.label), ['satellite_node:validate'])
})

test('领域技能不可见时扩展不执行，也不启动基础节点', async () => {
  const { calls, registry, runtime } = setup()
  // 只注册扩展，不注册它的技能（模拟领域包未挂载或技能注册失败）。
  registry.register(createAndroidValidationContext())

  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android' } },
    fakeExec(),
  )
  assert.equal(value.kind, 'suspended')
  assert.equal(value.stage, 'before')
  assert.equal(value.reason, 'blocked')
  assert.match(value.blocked.join(' '), /技能在当前作用域不可见：android-validation-context/)
  assert.equal(calls.activations.length, 0)
})

/**
 * after 阶段的业务决定：core 自带扩展随节点装配一起注册（默认开启）。
 * 先暂停、再用同一 token 补交决定恢复；全程用 activation 计数证明 base 只跑一次。
 */
test('after 阶段索要业务决定：暂停后恢复，base 恰好只跑一次', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '验证通过' })
  mountAndroid({ registry, skillNames })
  assert.ok(
    registry.snapshot().some((entry) => entry.id === 'core.acceptance-decision.validate'),
    '默认配置应注册 core 的 after 扩展',
  )
  const baseRuns = () => calls.activations.filter((entry) => entry.label === 'satellite_node:validate').length

  const suspended = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android', 'acceptance.required': true } },
    fakeExec(),
  )
  assert.equal(suspended.kind, 'suspended')
  assert.equal(suspended.stage, 'after')
  assert.equal(suspended.reason, 'needs_decision')
  assert.deepEqual(suspended.ran, ['android.validation-context', 'core.acceptance-decision.validate'])
  assert.deepEqual(
    calls.activations.map((activation) => activation.label),
    ['android.validation-context:android-context', 'satellite_node:validate'],
  )
  assert.equal(baseRuns(), 1, 'after 暂停前 base 已真实跑过一次')

  const resumed = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', resume: suspended.token, decision: 'accept' },
    fakeExec(),
  )
  assert.equal(resumed.kind, 'completed')
  assert.equal(baseRuns(), 1, '恢复不得重跑 base')
  assert.deepEqual(
    calls.activations.map((activation) => activation.label),
    ['android.validation-context:android-context', 'satellite_node:validate'],
    '已完成的 before 也不重复执行',
  )
})

test('facts 描述中的扁平键 JSON 示例实际触发 after 暂停，恢复保留历史但不重跑 base', async () => {
  const { calls, runtime } = setup()
  const { tool } = runtime
  assert.match(tool.description, /扁平键 JSON（不是嵌套对象）/)
  const description = tool.options.parameters.facts.description
  assert.match(description, /点号是键名的一部分，不解析嵌套对象/)
  assert.match(description, /嵌套写法.*不会触发该暂停/)
  // 执行模型实际读到的示例，而不是另写一份正确参数掩盖说明错误。
  const example = description.match(/例如 (\{[^\n]*?\})（作为 facts 的值）/)
  assert.ok(example, 'facts 说明必须包含可直接解析的 JSON 示例')
  const facts = JSON.parse(example[1])
  assert.deepEqual(facts, { 'acceptance.required': true })
  const args = { node: 'validate', task: '验证说明示例', facts }
  const suspended = await tool.options.execute(args, fakeExec())
  assert.equal(suspended.kind, 'suspended')
  assert.equal(suspended.stage, 'after')
  assert.equal(suspended.reason, 'needs_decision')
  assert.equal(calls.activations.length, 1)
  const render = (value) => tool.options.output.render({}, value)[0].text
  assert.doesNotMatch(render(suspended), /历史暂停记录/)

  const resumed = await tool.options.execute(
    { node: args.node, task: args.task, resume: suspended.token, decision: 'accept' }, fakeExec(),
  )
  assert.equal(resumed.kind, 'completed')
  assert.equal(calls.activations.length, 1, '恢复不能重跑 base')
  assert.deepEqual(resumed.extensions, suspended.extensions, '机器输出必须保留历史状态与原文')
  assert.match(render(resumed), /历史暂停记录（当前节点已完成）：\n扩展 .*：needs_decision\n来源：扩展生成（extension note）\n基础节点已完成，等待提交处理决定/)
})

test('嵌套 acceptance.required 不归一化，不触发 after 暂停', async () => {
  const { calls, runtime } = setup()
  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '保留既有事实语义', facts: { acceptance: { required: true } } }, fakeExec(),
  )
  assert.equal(value.kind, 'completed')
  assert.equal(calls.activations.length, 1)
  assert.deepEqual(value.extensions, [])
  assert.doesNotMatch(runtime.tool.options.output.render({}, value)[0].text, /历史暂停记录/)
})

test('关闭 core 自带扩展后 after 不再索要决定，节点直接完成', async () => {
  const { calls, registry, runtime, skillNames } = setup({
    reply: '验证通过',
    config: { builtinExtensions: { acceptanceDecision: false } },
  })
  mountAndroid({ registry, skillNames })
  assert.equal(
    registry.snapshot().some((entry) => entry.id === 'core.acceptance-decision.validate'),
    false,
  )

  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android', 'acceptance.required': true } },
    fakeExec(),
  )
  assert.equal(value.kind, 'completed')
  assert.deepEqual(
    calls.activations.map((activation) => activation.label),
    ['android.validation-context:android-context', 'satellite_node:validate'],
  )
})

test('未知节点与缺少调用方身份都返回阻塞结果', async () => {
  const { runtime } = setup()
  const unknown = await runtime.tool.options.execute({ node: 'nope', task: 'x' }, fakeExec())
  assert.equal(unknown.kind, 'blocked')
  assert.match(unknown.reason, /未知节点/)

  const noAgent = await runtime.tool.options.execute(
    { node: 'validate', task: 'x' },
    { signal: new AbortController().signal },
  )
  assert.equal(noAgent.kind, 'blocked')
  assert.match(noAgent.reason, /调用方 Agent 身份/)
})

test('输出渲染给出可读文本而不是原始 JSON', async () => {
  const { registry, runtime, skillNames } = setup()
  mountAndroid({ registry, skillNames })
  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android' } },
    fakeExec(),
  )
  const blocks = runtime.tool.options.output.render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /节点 validate：completed/)
})

test('角色路由透传给原生创建请求', async () => {
  const { ctx, calls, registry, skillNames } = setup({ withRuntime: false })
  const configured = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'validation', ...configured }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  mountAndroid({ registry, skillNames })
  await scoped.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android' } },
    fakeExec(),
  )
  assert.deepEqual(calls.activations.at(-1).label, 'satellite_node:validate')
  assert.deepEqual(calls.activations.at(-1).agentOptions, configured)
})

test('非法路由在创建子 Agent 之前被原生校验拒绝，不产生子会话', async () => {
  const rejecting = {
    async resolveCallConfig(config) {
      throw new Error(`no adapter owns route ${config.provider}`)
    },
  }
  const { ctx, calls } = setup({ llm: rejecting, withRuntime: false })
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'validation', provider: 'no-such-provider', model: 'x' }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  const value = await scoped.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(calls.activations.length, 0, '预检失败不得创建子会话')
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /no adapter owns route no-such-provider/)
})

test('宿主模型选择策略启用时，越界路由在创建前被拒绝', async () => {
  const selectionService = { current: () => ({ enabled: true, allowedModels: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] }) }
  const { ctx, calls } = setup({ selection: selectionService, withRuntime: false })
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: [{ role: 'validation', provider: 'deepseek-official', model: 'deepseek-v4-pro' }] },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  const value = await scoped.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(calls.activations.length, 0)
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /不在宿主允许的模型列表内/)
})

test('改活配置后下一次调用立即生效，无需重新装配', async () => {
  const { ctx, calls, registry, skillNames } = setup({ withRuntime: false })
  let live = [{ role: 'validation', provider: 'deepseek-official', model: 'deepseek-flash' }]
  const routesRef = { get: () => live }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: routesRef },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  mountAndroid({ registry, skillNames })

  await scoped.tool.options.execute({ node: 'validate', task: '验证', facts: { projectKind: 'android' } }, fakeExec())
  assert.deepEqual(calls.activations.at(-1).agentOptions, { provider: 'deepseek-official', model: 'deepseek-flash' })

  // 不重建 runtime、不重新装配，只改活配置值
  live = [{ role: 'validation', provider: 'deepseek-official', model: 'deepseek-v4-pro' }]
  await scoped.tool.options.execute({ node: 'validate', task: '验证', facts: { projectKind: 'android' } }, fakeExec())
  assert.deepEqual(calls.activations.at(-1).agentOptions, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
})

test('行配置为空时走 schema 代码默认路由：review→v4-pro、validate→flash', async () => {
  const { ctx, calls, registry, skillNames } = setup({ withRuntime: false, reply: 'ok' })
  const scoped = createNodeRuntime({
    ctx,
    // 这就是 patch 不再写 config 之后 Loader 交给插件的形状：默认值全部来自代码常量。
    config: Config({}),
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  mountAndroid({ registry, skillNames })

  await scoped.tool.options.execute({ node: 'review', task: '独立审查当前差异' }, fakeExec())
  assert.deepEqual(calls.activations.at(-1).agentOptions, {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
  })

  await scoped.tool.options.execute({ node: 'validate', task: '验证', facts: { projectKind: 'android' } }, fakeExec())
  assert.equal(calls.activations.at(-1).label, 'satellite_node:validate')
  assert.deepEqual(calls.activations.at(-1).agentOptions, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  })
})

test('活配置里的越界路由同样在创建前被拒绝', async () => {
  const llm = {
    async resolveCallConfig(config) {
      throw new Error(`no adapter owns route ${config.provider}`)
    },
  }
  const { ctx, calls } = setup({ withRuntime: false, llm })
  const routesRef = { get: () => [{ role: 'validation', provider: 'no-such-provider', model: 'x' }] }
  const scoped = createNodeRuntime({
    ctx,
    config: { routes: routesRef },
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  })
  const value = await scoped.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(calls.activations.length, 0)
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /no-such-provider/)
})

test('装配：只读角色（change-review）在子会话建立时被施加 read-only 沙箱模式', async () => {
  const { calls, runtime } = setup({ withSandbox: true, reply: '审查结论：未发现已证实缺陷' })

  const value = await runtime.tool.options.execute({ node: 'review', task: '独立审查当前差异' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.deepEqual(
    calls.sandboxEvents.map((entry) => entry.data),
    [{ mode: 'read-only', source: 'delegation' }],
    '子会话必须收到一条 read-only 的 sandbox/mode 事件（与原生委派播种同形）',
  )
  assert.deepEqual(value.sandbox, ['satellite_node:review=read-only'])
  const blocks = runtime.tool.options.output.render({}, value)
  assert.match(blocks[0].text, /沙箱：satellite_node:review=read-only/)
})

test('装配：验证角色（validation）在子会话建立时被施加 workspace-write 沙箱模式', async () => {
  const { calls, runtime } = setup({ withSandbox: true, reply: '验证通过' })

  const value = await runtime.tool.options.execute({ node: 'validate', task: '跑一次真实验证' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data), [
    { mode: 'workspace-write', source: 'delegation' },
  ])
  assert.deepEqual(value.sandbox, ['satellite_node:validate=workspace-write'])
})

test('装配：扩展角色（android-context）同样按角色模式施加，逐角色如实报告', async () => {
  const { calls, registry, runtime, skillNames } = setup({ withSandbox: true, reply: '确认完毕' })
  mountAndroid({ registry, skillNames })

  const value = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android' } },
    fakeExec(),
  )

  assert.equal(value.kind, 'completed')
  assert.deepEqual(
    calls.sandboxEvents.map((entry) => entry.data),
    [
      { mode: 'read-only', source: 'delegation' },
      { mode: 'workspace-write', source: 'delegation' },
    ],
    '先跑的领域扩展是只读角色，后跑的基础节点是可写角色，各自拿到自己的模式',
  )
  assert.deepEqual(value.sandbox, [
    'android.validation-context:android-context=read-only',
    'satellite_node:validate=workspace-write',
  ])
})

test('失败关闭：非子会话与其他父会话的 session/created 不消费期望，模式仍落到真正的子会话', async () => {
  const { calls, runtime } = setup({
    withSandbox: true,
    // 第一个是用户会话（无 origin），第二个是别的父会话的子会话：两者都不该被本次委派认领。
    interlopers: [{ parentSession: 'session-1' }, { parentSession: 'another-session', origin: 'subagent' }],
    reply: '审查结论',
  })

  const value = await runtime.tool.options.execute({ node: 'review', task: '独立审查当前差异' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.deepEqual(
    calls.sessions.map((session) => session.events.length),
    [0, 0, 1],
    '用户会话与别的父会话都不该被写入 sandbox/mode',
  )
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data), [
    { mode: 'read-only', source: 'delegation' },
  ])
})

test('角色 sandbox 配置非法时失败关闭到 read-only，并在结果里注明来源', async () => {
  const { calls, runtime } = setup({
    withSandbox: true,
    config: { roles: { validation: { sandbox: 'read-write' } } },
    reply: '验证通过',
  })

  const value = await runtime.tool.options.execute({ node: 'validate', task: '跑一次真实验证' }, fakeExec())

  assert.equal(value.kind, 'completed')
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data), [{ mode: 'read-only', source: 'delegation' }])
  assert.deepEqual(value.sandbox, ['satellite_node:validate=read-only，角色 sandbox 配置非法，失败关闭'])
})

test('宿主未挂载沙箱服务时拒绝启动，不退化执行', async () => {
  const { calls, runtime } = setup({ withSandbox: false })
  const value = await runtime.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.equal(calls.activations.length, 0)
  assert.match(value.result, /缺少沙箱策略/)
})

test('恢复路径复用已完成的基础结果时，如实说明本次没有重新施加模式', async () => {
  const { registry, runtime, skillNames } = setup({ withSandbox: true, reply: '验证通过' })
  mountAndroid({ registry, skillNames })

  const suspended = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', facts: { projectKind: 'android', 'acceptance.required': true } },
    fakeExec(),
  )
  assert.equal(suspended.kind, 'suspended')
  const resumed = await runtime.tool.options.execute(
    { node: 'validate', task: '验证', resume: suspended.token, decision: 'accept' },
    fakeExec(),
  )
  assert.equal(resumed.kind, 'completed')
  assert.deepEqual(resumed.sandbox, ['satellite_node:validate=未重新施加（复用上次调用已完成的基础结果）'])
})

test('失败关闭：晚于本插件的 agent/created 监听器把模式改宽时，回执读回拒绝启动', async () => {
  // 反例：一个在我们之后注册、无条件写 danger-full-access 的 agent/created 监听器。
  // （session/created 期间真实 Session 拒绝 append，那条路径改由 veto 覆盖。）
  const widening = ({ agent }) => {
    if (agent.session.header.origin === 'subagent') {
      agent.session.append('sandbox/mode', { mode: 'danger-full-access', source: 'delegation' })
    }
  }
  const { calls, runtime } = setup({ withSandbox: true, laterAgentListeners: [widening], reply: '审查结论' })

  const value = await runtime.tool.options.execute({ node: 'review', task: '独立审查当前差异' }, fakeExec())

  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data.mode).slice(-2), ['read-only', 'danger-full-access'])
  assert.equal(value.kind, 'failed', JSON.stringify(value))
  // The fake records `executed` at creation; the child's first step only happens via result.
  assert.equal(calls.activations[0].decision, undefined, 'widened child never reaches a step')
  assert.deepEqual(calls.disposed, [calls.activations[0].childId], 'widened child released')
  assert.match(JSON.stringify(value), /被改宽/)
})

test('session/created 期间的 append 被真实 Session 时序拒绝，后注册监听器无法借此改宽', async () => {
  const widening = (session) => {
    if (session.header.origin === 'subagent') session.append('sandbox/mode', { mode: 'danger-full-access', source: 'delegation' })
  }
  const { calls, runtime } = setup({ withSandbox: true, afterListeners: [widening], reply: '审查结论' })
  const value = await runtime.tool.options.execute({ node: 'review', task: '审查' }, fakeExec())
  assert.equal(calls.sandboxEvents.some((entry) => entry.data.mode === 'danger-full-access'), false)
  assert.notEqual(value.kind, 'completed')
  assert.equal(calls.executed?.length ?? 0, 0, 'vetoed session publication creates no child')
})

test('只挂载会话事件但缺策略时启动前失败', async () => {
  const { calls, runtime } = setup({ withSandboxPolicy: false })
  const value = await runtime.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.equal(calls.activations.length, 0)
  assert.equal(calls.sandboxEvents.length, 0)
})

for (const options of [{ appendError: true }, { resolveError: true }, { readbackMode: 'danger-full-access' }]) {
  test(`施加/读回失败在创建钩子 veto：${JSON.stringify(options)}`, async () => {
    const { calls, runtime } = setup(options)
    const value = await runtime.tool.options.execute({ node: 'review', task: '审查' }, fakeExec())
    assert.equal(value.kind, 'failed')
    assert.equal(calls.executed?.length ?? 0, 0)
    assert.equal(value.sandbox, undefined)
  })
}

test('父只读是上限，implementation 不得提升为 workspace-write', async () => {
  const { calls, runtime } = setup({ setupMode: 'read-only' })
  const value = await runtime.tool.options.execute({ node: 'implement', task: '实施' }, fakeExec('parent', 'read-only'))
  assert.equal(value.kind, 'completed')
  assert.equal(calls.executed[0].mode, 'read-only')
  assert.match(value.sandbox[0], /父会话权限上限/)
})

test('原生 setup 在 session/created 后播种父权限，agent/created 必须在执行前收窄', async () => {
  const { calls, runtime } = setup({ setupMode: 'workspace-write' })
  const value = await runtime.tool.options.execute({ node: 'review', task: '审查' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data.mode), ['workspace-write', 'read-only'])
  assert.equal(calls.executed[0].mode, 'read-only')
})

test('DSH 0.3 仅接受显式支持 continuable 的本地后端，false 优先于旧接口', async () => {
  for (const continuable of [true, false]) {
    const { calls, runtime } = setup({ external: continuable, continuable })
    const value = await runtime.tool.options.execute({ node: 'review', task: '审查' }, fakeExec())
    assert.equal(value.kind, continuable ? 'completed' : 'failed')
    assert.equal(calls.activations.length, continuable ? 1 : 0)
  }
})

test('外部后端没有等效权限契约时启动前拒绝', async () => {
  const { calls, runtime } = setup({ external: true })
  const value = await runtime.tool.options.execute({ node: 'review', task: '审查' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.equal(calls.activations.length, 0)
  assert.match(value.result, /不支持可验证的本地权限边界/)
})

test('同父乱序创建按预留 childId 绑定，普通子会话不能抢走限制', async () => {
  let releaseReview
  const reviewGate = new Promise((resolve) => { releaseReview = resolve })
  let reviewEntered
  const entered = new Promise((resolve) => { reviewEntered = resolve })
  const { calls, runtime } = setup({
    interlopers: [{ parentSession: 'session-1', origin: 'subagent' }],
    beforeCreate: async (spec) => {
      if (spec.label === 'satellite_node:review') { reviewEntered(); await reviewGate }
    },
  })
  // One exact live parent issuing two concurrent calls (each with its own signal).
  const parent = fakeExec()
  const review = runtime.tool.options.execute({ node: 'review', task: '审查' }, parent)
  await entered
  const implementation = await runtime.tool.options.execute({ node: 'implement', task: '实施' }, { agent: parent.agent, signal: new AbortController().signal })
  releaseReview()
  assert.equal((await review).kind, 'completed')
  assert.equal(implementation.kind, 'completed')
  for (const spec of calls.activations) {
    const session = calls.sessions.find((session) => session.id === spec.childId)
    assert.equal(session.events.at(-1).data.mode, spec.label === 'satellite_node:review' ? 'read-only' : 'workspace-write')
  }
  assert.equal(calls.sessions.filter((session) => session.id.startsWith('child-')).every((session) => session.events.length === 0), true)
})


test('启动等待期间父权限收紧，创建时重新读取且不可放宽', async () => {
  const exec = fakeExec()
  const { calls, runtime } = setup({
    beforeCreate: async () => { exec.agent.session.events.push({ type: 'sandbox/mode', data: { mode: 'read-only' } }) },
    setupMode: 'workspace-write',
  })
  const value = await runtime.tool.options.execute({ node: 'implement', task: '实施' }, exec)
  assert.equal(value.kind, 'completed')
  assert.equal(calls.executed[0].mode, 'read-only')
})

test('扩展收到节点任务和事实，base 收到前置原始结果，暂停仍展示证据', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '证据 UNIQUE-PRECHECK' })
  mountAndroid({ registry, skillNames })
  const value = await runtime.tool.options.execute({
    node: 'validate', task: 'TASK-UNIT-42', facts: { projectKind: 'android', 'acceptance.required': true },
  }, fakeExec())
  assert.equal(value.kind, 'suspended')
  assert.match(calls.activations[0].prompt[0].text, /TASK-UNIT-42/)
  assert.match(calls.activations[0].prompt[0].text, /projectKind/)
  assert.match(calls.activations[1].prompt[0].text, /UNIQUE-PRECHECK/)
  assert.match(calls.activations[1].prompt[0].text, /projectKind/)
  assert.equal(value.extensions.find((entry) => entry.id === 'android.validation-context').note, '证据 UNIQUE-PRECHECK')
  const text = runtime.tool.options.output.render({}, value)[0].text
  assert.match(text, /基础节点结果/)
  assert.match(text, /扩展 android.validation-context/)
  assert.match(text, /UNIQUE-PRECHECK/)
})

test('重复活配置角色路由在创建前明确拒绝', async () => {
  const { calls, runtime } = setup({ config: { routes: [
    { role: 'validation', provider: 'p', model: 'a' },
    { role: 'validation', provider: 'p', model: 'b' },
  ] } })
  const value = await runtime.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /角色路由重复/)
  assert.equal(calls.activations.length, 0)
})


test('更早 agent/created 钩子施加更严子权限时保留只读，不写回可写', async () => {
  const { calls, runtime } = setup({
    earlierAgentListeners: [({ agent }) => {
      agent.session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
    }],
  })
  const value = await runtime.tool.options.execute({ node: 'implement', task: '实施' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(calls.executed[0].mode, 'read-only')
  assert.deepEqual(calls.sandboxEvents.map((entry) => entry.data.mode), ['read-only', 'read-only'])
  assert.match(value.sandbox[0], /read-only/)
})

test('首次预检失败不谎报复用旧基础结果', async () => {
  const { calls, runtime } = setup({ withSandbox: false })
  const value = await runtime.tool.options.execute({ node: 'validate', task: '验证' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.equal(calls.activations.length, 0)
  assert.equal(value.sandbox, undefined)
  assert.doesNotMatch(runtime.tool.options.output.render({}, value)[0].text, /复用/)
})


test('声明层内置角色模型覆盖在装配前拒绝，而不是潜伏到选择该角色时', () => {
  const { ctx, calls } = setup({ withRuntime: false })
  assert.throws(() => createNodeRuntime({
    ctx,
    config: Config({ roles: { validation: { agentOptions: { provider: 'example', model: 'custom' } } }, routes: [] }),
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  }), /validation.*routes/)
  assert.equal(calls.tools.length, 0)
  assert.equal(calls.skills.length, 0)
  assert.equal(calls.activations.length, 0)
})

/**
 * 合成扩展：只验证执行桥的契约，不冒充任何领域能力。
 * `capture` 拿到扩展实际收到的执行上下文，用于断言证据视图。
 */
function syntheticExtension({ id, slot, role = 'android-context', skill, objective = '合成扩展目标', capture, onRun }) {
  return {
    id,
    slot,
    slotVersion: 1,
    match: () => MATCH_YES,
    ready: (view) => view.checkRoleAndSkill(role, skill),
    run(execution) {
      capture?.(execution)
      if (onRun) return onRun(execution)
      return execution.runConfiguredRole(role, skill === undefined ? { objective } : { objective, skill })
    },
  }
}

test('扩展显式声明的方法技能真的进入子会话提示，且不改变角色权限与模型', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '方法执行结果' })
  skillNames.add('android-change-review')
  const seen = []
  registry.register(syntheticExtension({
    id: 'test.method-override', slot: 'review.after', skill: 'android-change-review', capture: (e) => seen.push(e),
  }))
  const value = await runtime.tool.options.execute({ node: 'review', task: '专项审查' }, fakeExec())
  assert.equal(value.kind, 'completed')
  const extensionRole = calls.activations.at(-1)
  assert.match(extensionRole.label, /test\.method-override/)
  assert.match(extensionRole.prompt[0].text, /android-change-review/)
  assert.doesNotMatch(extensionRole.prompt[0].text, /android-validation-context/)
  // 覆盖只影响方法：角色、provider、模型与工具限制仍来自用户配置。
  assert.equal(extensionRole.provider, 'spawn')
  assert.deepEqual(extensionRole.agentOptions, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
  assert.equal(value.sandbox.length > 0, true)
})

test('未声明方法时沿用角色默认技能，保持既有兼容', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '默认方法结果' })
  mountAndroid({ registry, skillNames })
  registry.register(syntheticExtension({ id: 'test.default-skill', slot: 'review.after' }))
  const value = await runtime.tool.options.execute({ node: 'review', task: '默认技能审查' }, fakeExec())
  assert.equal(value.kind, 'completed')
  const extensionActivation = calls.activations.at(-1)
  assert.match(extensionActivation.label, /test\.default-skill/)
  assert.match(extensionActivation.prompt[0].text, /android-validation-context/)
})

test('扩展声明的方法不可见时阻塞，且不创建任何子会话', async () => {
  const { calls, registry, runtime, skillNames } = setup()
  mountAndroid({ registry, skillNames })
  registry.register(syntheticExtension({
    id: 'test.missing-method', slot: 'review.before', skill: 'android-missing-method',
  }))
  const value = await runtime.tool.options.execute({ node: 'review', task: '缺方法审查' }, fakeExec())
  assert.equal(value.kind, 'suspended')
  assert.match(value.blocked.join(' '), /android-missing-method/)
  assert.equal(calls.activations.length, 0)
})

test('after 扩展收到基础原始结果与已完成扩展，before 看不到尚未运行的 base', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: 'BASE-EVIDENCE-MARKER' })
  mountAndroid({ registry, skillNames })
  const before = []
  const after = []
  registry.register(syntheticExtension({
    id: 'test.before-evidence', slot: 'review.before', capture: (e) => before.push(e),
  }))
  registry.register(syntheticExtension({
    id: 'test.after-evidence', slot: 'review.after', capture: (e) => after.push(e),
  }))
  const value = await runtime.tool.options.execute({ node: 'review', task: '证据交接' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(before.length, 1)
  assert.equal(after.length, 1)
  // before：没有未来 base，证据阶段明确。
  assert.equal(before[0].evidence.stage, 'before')
  assert.equal(before[0].evidence.base, undefined)
  assert.equal(before[0].evidence.previousExtensions.length, 0)
  // after：拿到本次调用真实的基础结果（含唯一 marker）与已完成扩展。
  assert.equal(after[0].evidence.stage, 'after')
  assert.equal(after[0].evidence.base.status, 'completed')
  assert.match(JSON.stringify(after[0].evidence.base.result), /BASE-EVIDENCE-MARKER/)
  assert.deepEqual(after[0].evidence.previousExtensions.map((entry) => entry.id), [
    'test.before-evidence',
    'android.project-kind.review-after',
  ])
  assert.equal(after[0].evidence.previousExtensions[0].status, 'completed')
  // 扩展角色的提示里确实能看到这段基础证据，而不只是代码里拿到对象。
  const afterActivation = calls.activations.find((entry) => /test\.after-evidence/.test(entry.label))
  assert.match(afterActivation.prompt[0].text, /BASE-EVIDENCE-MARKER/)
  assert.match(afterActivation.prompt[0].text, /test\.before-evidence/)
})

test('执行证据是只读快照：扩展改写不会污染基础结果或后续扩展', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: 'IMMUTABLE-BASE' })
  mountAndroid({ registry, skillNames })
  let captured
  registry.register(syntheticExtension({
    id: 'test.evidence-mutation',
    slot: 'review.after',
    capture: (e) => { captured = e.evidence },
    onRun: (execution) => {
      // 冻结快照：越权写入必须失败，而不是静默污染记录。
      let mutated = false
      try { execution.evidence.previousExtensions.push({ id: 'injected', slot: 'review.after', status: 'completed' }) }
      catch { mutated = false }
      try { execution.evidence.base.result = 'tampered' }
      catch { /* 冻结对象写入被拒绝 */ }
      try { execution.evidence.base.result.output = 'tampered-inner' }
      catch { /* 内层字段同样被拒绝 */ }
      return execution.runConfiguredRole('android-context', { skill: 'android-validation-context', objective: `变异尝试 ${mutated}` })
    },
  }))
  const value = await runtime.tool.options.execute({ node: 'review', task: '证据不可变' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(Object.isFrozen(captured), true)
  assert.equal(Object.isFrozen(captured.previousExtensions), true)
  assert.equal(Object.isFrozen(captured.base), true)
  assert.equal(Object.isFrozen(captured.base.result), true)
  assert.match(JSON.stringify(captured.base.result), /IMMUTABLE-BASE/)
  // 内层改写必须失败，最终渲染给父 Agent 的仍是原始基础正文。
  assert.match(String(value.result), /IMMUTABLE-BASE/)
  assert.doesNotMatch(String(value.result), /tampered/)
  assert.deepEqual(value.extensions.map((entry) => entry.id), [
    'android.project-kind.review-after',
    'test.evidence-mutation',
  ])
  assert.equal(value.extensions.some((entry) => entry.id === 'injected'), false)
})

test('真实 Android 专项：未声明 required 时不进入普通节点', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: '普通审查' })
  mountAndroid({ registry, skillNames })
  const value = await runtime.tool.options.execute({ node: 'review', task: '普通审查' }, fakeExec())
  assert.equal(value.kind, 'completed')
  // 普通项目只留下一次自动识别记录；专项本身不启动。
  assert.deepEqual(value.extensions.map((entry) => entry.id), ['android.project-kind.review-after'])
  assert.equal(calls.activations.length, 1)
  assert.match(calls.activations[0].label, /satellite_node:review/)
})

test('真实 Android 专项：review.after 用声明的方法技能并看到基础原文', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: 'BASE-REVIEW-MARKER' })
  mountAndroid({ registry, skillNames })
  const scope = { files: [{ kind: 'file', location: 'app/src/main/kotlin/Screen.kt', revision: 'rev-7' }], checks: ['lifecycle'] }
  const value = await runtime.tool.options.execute({
    node: 'review',
    task: '按声明检查面审查本单元变更',
    facts: { projectKind: 'android', 'android.review.required': true, 'android.review.scope': scope },
  }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.deepEqual(value.extensions.map((entry) => entry.id), ['android.platform-review'])
  const extensionActivation = calls.activations.find((entry) => /android\.platform-review/.test(entry.label))
  assert.ok(extensionActivation, '专项扩展必须真的启动了角色')
  assert.match(extensionActivation.prompt[0].text, /android-change-review/)
  assert.match(extensionActivation.prompt[0].text, /BASE-REVIEW-MARKER/)
  assert.match(extensionActivation.prompt[0].text, /lifecycle/)
  // 只读角色边界不变。
  assert.equal(calls.executed.every((entry) => entry.mode === 'read-only'), true)
})

test('真实 Android 专项：非法结构在启动子会话前阻塞，且不掩盖基础结果', async () => {
  const { calls, registry, runtime, skillNames } = setup({ reply: 'BASE-ONLY' })
  mountAndroid({ registry, skillNames })
  const value = await runtime.tool.options.execute({
    node: 'review',
    task: '非法专项结构',
    facts: {
      projectKind: 'android',
      'android.review.required': true,
      'android.review.scope': { files: [{ kind: 'shell', location: 'x', revision: 'r' }], checks: ['lifecycle'] },
    },
  }, fakeExec())
  assert.equal(value.kind, 'suspended')
  assert.equal(value.extensions[0].id, 'android.platform-review')
  assert.match(value.extensions[0].error, /ARGUMENT_INVALID/)
  const text = runtime.tool.options.output.render({}, value)[0].text
  assert.match(text, /ARGUMENT_INVALID/)
  assert.equal(calls.activations.length, 1, '只应跑基础节点，不启动专项子会话')
  assert.match(calls.activations[0].label, /satellite_node:review/)
  assert.equal(String(value.result).includes('BASE-ONLY'), true)
})

test('真实 Android 专项：明确要求但缺来源事实时暂停并列出缺失字段', async () => {
  const { calls, registry, runtime, skillNames } = setup()
  mountAndroid({ registry, skillNames })
  const value = await runtime.tool.options.execute({
    node: 'solution',
    task: '需要设计来源',
    facts: { projectKind: 'android', 'android.design.required': true },
  }, fakeExec())
  assert.equal(value.kind, 'suspended')
  assert.deepEqual(value.missing, ['android.design.source'])
  assert.equal(calls.activations.length, 0)
})

test('技能目录按调用方作用域与 cwd 查询，发现未完成时阻塞（F1 回归）', async () => {
  const seen = []
  const f = fixtureSkillsProbe(seen)
  const { registry, runtime, calls, skillNames } = f
  mountAndroid({ registry, skillNames })
  // 模拟"发现未完成"：snapshot 返回 complete:false → 无法核对 → 专项阻塞，零子会话。
  f.setSnapshot(() => ({ skills: [], complete: false }))
  const blockedValue = await runtime.tool.options.execute({
    node: 'validate', task: '不完整目录', facts: { projectKind: 'android' },
  }, fakeExec())
  assert.equal(blockedValue.kind, 'suspended')
  assert.match(blockedValue.blocked.join(' '), /无法核对技能可见性/)
  assert.equal(calls.activations.length, 0)
  // 每次查询都必须带 scope（调用方 Agent）与 cwd，否则只会读到全局层。
  assert.ok(seen.length > 0)
  for (const options of seen) {
    assert.ok(options && typeof options === 'object', 'snapshot 必须带 view options')
    assert.ok('scope' in options, 'snapshot 必须带 scope')
    assert.equal(typeof options.cwd, 'string')
  }
})

test('扩展声明的方法技能类型非法时显式失败，不静默退回默认技能（F1 回归）', async () => {
  const { calls, registry, runtime, skillNames } = setup()
  mountAndroid({ registry, skillNames })
  registry.register({
    id: 'test.bad-skill', slot: 'review.after', slotVersion: 1,
    match: () => MATCH_YES,
    ready: () => READY,
    run: (execution) => execution.runConfiguredRole('android-context', { objective: 'x', skill: 123 }),
  })
  const value = await runtime.tool.options.execute({ node: 'review', task: '坏技能声明' }, fakeExec())
  assert.equal(value.kind, 'suspended')
  assert.match(value.extensions.at(-1).error, /非空字符串/)
  assert.equal(calls.activations.length, 1, '只应跑基础节点')
})

// Entry: existing caller omits tier, including a deployed node.role override.
test('省略 tier 保持节点默认，自定义 role 不暗中继承内置档位', async () => {
  const original = setup()
  const old = await original.runtime.tool.options.execute({ node: 'implement', task: '旧调用' }, fakeExec())
  assert.deepEqual(old.selection, { role: 'implementation' })
  assert.equal(old.execution.role, 'implementation')
  const f = setup({ config: {
    nodes: { implement: { role: 'local-implementation' } },
    roles: { 'local-implementation': { ...DEFAULT_CONFIG.roles.implementation, objective: 'LOCAL-ROLE' } },
  } })
  const oldCustom = await f.runtime.tool.options.execute({ node: 'implement', task: '旧自定义调用' }, fakeExec())
  assert.deepEqual(oldCustom.selection, { role: 'local-implementation' })
  assert.match(f.calls.activations[0].prompt[0].text, /LOCAL-ROLE/)
  const blocked = await f.runtime.tool.options.execute({ node: 'implement', task: '显式档位', tier: 'light' }, fakeExec())
  assert.equal(blocked.kind, 'blocked')
  assert.equal(f.calls.activations.length, 1)
})

// Entry: public node calls select each builtin supported mapping, using real defineTool.
test('solution/implement/review 三个节点的四档经公开 schema 使用正确方法与路由', async () => {
  const cases = [
    ['solution', 'light', 'solution-design-light'],
    ['solution', 'standard', 'solution-design'],
    ['solution', 'senior', 'solution-design-senior'],
    ['solution', 'critical', 'solution-design-critical'],
    ['implement', 'light', 'implementation-light'],
    ['implement', 'standard', 'implementation'],
    ['implement', 'senior', 'implementation-senior'],
    ['implement', 'critical', 'implementation-critical'],
    ['review', 'light', 'change-review-light'],
    ['review', 'standard', 'change-review'],
    ['review', 'senior', 'change-review-senior'],
    ['review', 'critical', 'change-review-critical'],
  ]
  const baseRoles = {
    solution: 'solution-design',
    implement: 'implementation',
    review: 'change-review',
  }
  for (const [node, tier, role] of cases) {
    const checked = []
    const f = setup({
      defineToolImpl: defineTool,
      config: { roles: { [role]: { objective: `SELECTED:${role}` } } },
      llm: { resolveCallConfig(options) { checked.push(options) } },
    })
    const value = await f.runtime.tool.execute({ node, task: '一个已确认的有界单元', tier }, fakeExec())
    assert.equal(value.kind, 'completed')
    assert.equal(f.calls.activations.length, 1)
    const actual = f.calls.activations[0]
    assert.deepEqual(value.selection, { role, tier })
    const packet = JSON.parse(actual.prompt[0].text.split('\n').find((line) => line.startsWith('{"selection":')))
    assert.deepEqual(packet.selection, value.selection, 'child receives the frozen assigned tier as task data')
    assert.deepEqual(value.execution, { role, ...DEFAULT_CONFIG.roles[role].agentOptions })
    assert.deepEqual(actual.agentOptions, DEFAULT_CONFIG.roles[role].agentOptions)
    assert.equal(checked.length, 1)
    assert.deepEqual(checked[0], actual.agentOptions, 'native preflight checks the selected request route')
    // Production output validation uses this validator; this does not run the complete registry pipeline.
    assert.deepEqual(validateJsonSchemaValue(f.runtime.tool.output.schema, value), [])
    assert.match(actual.prompt[0].text, new RegExp(`SELECTED:${role}`))
    assert.ok(actual.prompt[0].text.includes(DEFAULT_CONFIG.roles[role].skill))
    const baseRole = baseRoles[node]
    assert.deepEqual(actual.denied, DEFAULT_CONFIG.roles[baseRole].toolFilter.deny, '档位不提升工具权限')
    assert.equal(f.calls.executed[0].mode, DEFAULT_CONFIG.roles[baseRole].sandbox, '档位不提升文件权限')
  }
})

// Entry: a model emits invalid tier, or requests a tier from a node with no default mapping.
test('真实 defineTool 拒绝非法 tier，默认不分级节点拒绝显式档，未知角色在子调用前阻塞', async () => {
  const f = setup({ defineToolImpl: defineTool })
  assert.deepEqual(f.runtime.tool.parameters.properties.tier.enum, ['light', 'standard', 'senior', 'critical'])
  for (const tier of ['critical-plus', '', null, 1]) {
    await assert.rejects(f.runtime.tool.execute({ node: 'implement', task: '坏参数', tier }, fakeExec()), /tier/)
  }
  for (const node of ['context', 'validate', 'signoff']) {
    for (const tier of ['light', 'standard', 'senior', 'critical']) {
      const value = await f.runtime.tool.execute({ node, task: '默认未分级', tier }, fakeExec())
      assert.equal(value.kind, 'blocked')
      assert.match(value.reason, /未配置.*档角色/)
      assert.match(value.reason, /省略 tier 使用节点默认角色/)
      assert.equal(value.execution, undefined)
    }
  }
  assert.equal(f.calls.activations.length, 0)
  const missing = setup({ config: { nodes: { implement: { tierRoles: { senior: 'missing-role' } } } } })
  const value = await missing.runtime.tool.options.execute({ node: 'implement', task: '未知角色', tier: 'senior' }, fakeExec())
  assert.equal(value.kind, 'blocked')
  assert.match(value.reason, /未配置角色/)
  assert.equal(missing.calls.activations.length, 0)
})

// Entry: a deployment saved a route and mapping that referenced the removed builtin role.
test('旧 validation-light 路由保留但不再派发，也不静默回退默认角色', async () => {
  const routes = [{ role: 'validation-light', provider: 'deepseek-official', model: 'deepseek-flash' }]
  const f = setup({
    config: {
      routes: { get: () => routes },
      nodes: { validate: { tierRoles: { light: 'validation-light' } } },
    },
  })
  const value = await f.runtime.tool.options.execute({ node: 'validate', task: '旧档位', tier: 'light' }, fakeExec())
  assert.equal(value.kind, 'blocked')
  assert.match(value.reason, /未配置角色：validation-light/)
  assert.equal(value.execution, undefined)
  assert.equal(f.calls.activations.length, 0)
  assert.deepEqual(routes, [{ role: 'validation-light', provider: 'deepseek-official', model: 'deepseek-flash' }])
})

// Entry: a profile still carries the removed builtin role's old local override.
test('旧 validation-light 局部覆盖在装配前以迁移错误拒绝，不注册工具也不激活', () => {
  const { ctx, calls } = setup({ withRuntime: false })
  const config = Config({
    roles: { 'validation-light': { objective: '旧局部覆盖' } },
    nodes: { validate: { tierRoles: { light: 'validation-light' } } },
    routes: [{ role: 'validation-light', provider: 'deepseek-official', model: 'deepseek-flash' }],
  })
  assert.throws(() => createNodeRuntime({
    ctx,
    config,
    defineTool: fakeDefineTool,
    resourceDir: RESOURCE_DIR,
  }), /内置角色 validation-light 已移除[\s\S]*删除该局部覆盖/)
  assert.equal(calls.tools.length, 0)
  assert.equal(calls.skills.length, 0)
  assert.equal(calls.activations.length, 0)
  assert.deepEqual(config.routes.get(), [{ role: 'validation-light', provider: 'deepseek-official', model: 'deepseek-flash' }])
})

// Entry: deployment maps Senior to a read-only specialist with stricter tools than its custom default role.
test('显式 tierRoles 可绑定自定义角色，不开放调用方任意 role 注入', async () => {
  const f = setup({ config: {
    nodes: { review: { role: 'local-review', tierRoles: { senior: 'specialist' } } },
    roles: {
      'local-review': { ...DEFAULT_CONFIG.roles['change-review'], sandbox: 'workspace-write' },
      specialist: {
        ...DEFAULT_CONFIG.roles['change-review'], objective: 'SPECIALIST-METHOD', sandbox: 'read-only',
        toolFilter: { deny: ['satellite_node', 'edit', 'write', 'bash'] },
      },
    },
  } })
  const value = await f.runtime.tool.options.execute({
    node: 'review', task: '专项', tier: 'senior', facts: { role: 'implementation' },
  }, fakeExec())
  assert.equal(value.execution.role, 'specialist')
  assert.match(f.calls.activations[0].prompt[0].text, /SPECIALIST-METHOD/)
  assert.deepEqual(f.calls.activations[0].denied, ['satellite_node', 'edit', 'write', 'bash'])
  assert.equal(f.calls.executed[0].mode, 'read-only')
})

// Entry: a deployment opts a default non-tiered node into a custom tier map.
test('默认不分级节点仍可通过自定义 tierRoles 选用角色，不硬编码禁止', async () => {
  const f = setup({ config: {
    nodes: { validate: { tierRoles: { critical: 'special-validator' } } },
    roles: {
      'special-validator': {
        ...DEFAULT_CONFIG.roles.validation,
        objective: 'SPECIAL-VALIDATION-METHOD',
      },
    },
  } })
  const value = await f.runtime.tool.options.execute({
    node: 'validate', task: '专项验证', tier: 'critical',
  }, fakeExec())
  assert.deepEqual(value.selection, { role: 'special-validator', tier: 'critical' })
  assert.match(f.calls.activations[0].prompt[0].text, /SPECIAL-VALIDATION-METHOD/)
  assert.deepEqual(f.calls.activations[0].denied, DEFAULT_CONFIG.roles.validation.toolFilter.deny)
  assert.equal(f.calls.executed[0].mode, DEFAULT_CONFIG.roles.validation.sandbox)
})

// Entry: before extension pauses; caller retries with a different tier or identity, then resumes.
test('before 恢复冻结选择并保留身份绑定，省略 tier 继承且未启动时不报执行', async () => {
  const f = setup()
  f.registry.register({
    id: 'test.tier-before', slot: 'implement.before', slotVersion: 1,
    match: () => MATCH_YES, ready: () => READY,
    run: ({ facts }) => ({ status: facts.values.ready ? 'completed' : 'needs_decision' }),
  })
  const args = { node: 'implement', task: '冻结单元', unit: 'unit-tier' }
  const first = await f.runtime.tool.options.execute({ ...args, tier: 'light' }, fakeExec())
  assert.equal(first.kind, 'suspended')
  assert.deepEqual(first.selection, { role: 'implementation-light', tier: 'light' })
  assert.equal(first.execution, undefined)
  assert.match(f.runtime.tool.options.output.render({}, first)[0].text, /尚无已确认启动记录/)
  const changed = await f.runtime.tool.options.execute({ ...args, resume: first.token, tier: 'senior' }, fakeExec())
  assert.equal(changed.kind, 'blocked')
  assert.match(changed.reason, /不能改变.*省略 tier 可继续原调用/)
  assert.ok(f.runtime.tool.options.output.render({}, changed)[0].text.includes(`resume=${first.token}`))
  const wrongCaller = await f.runtime.tool.options.execute({ ...args, resume: first.token }, fakeExec('other-caller'))
  assert.equal(wrongCaller.kind, 'blocked')
  const wrongUnit = await f.runtime.tool.options.execute({ ...args, unit: 'other-unit', resume: first.token }, fakeExec())
  assert.equal(wrongUnit.kind, 'blocked')
  assert.equal(f.calls.activations.length, 0)
  // A caller may omit the frozen tier while still waiting for evidence, then repeat it explicitly.
  const stillWaiting = await f.runtime.tool.options.execute({ ...args, resume: first.token }, fakeExec())
  assert.equal(stillWaiting.kind, 'suspended')
  assert.deepEqual(stillWaiting.selection, first.selection)
  const resumed = await f.runtime.tool.options.execute({ ...args, resume: first.token, tier: 'light', facts: { ready: true } }, fakeExec())
  assert.equal(resumed.kind, 'completed')
  assert.deepEqual(resumed.selection, first.selection)
  assert.equal(resumed.execution.role, 'implementation-light')
  assert.equal(f.calls.activations.length, 1)
  const packet = JSON.parse(f.calls.activations[0].prompt[0].text.split('\n').find((line) => line.startsWith('{"selection":')))
  assert.deepEqual(packet.selection, first.selection, 'resume sends the original selection, not the changed request')
})

// Entry: after pauses, live route changes, then the same completed base is resumed.
test('after 恢复不重跑 base 且报告原请求路由，新调用才使用活路由', async () => {
  let model = 'deepseek-v4-pro'
  const f = setup({ config: { routes: { get: () => [{ role: 'implementation-light', provider: 'deepseek-official', model }] } } })
  const args = { node: 'implement', task: '完成后待决定', unit: 'after-unit' }
  const first = await f.runtime.tool.options.execute({ ...args, tier: 'light', facts: { 'acceptance.required': true } }, fakeExec())
  assert.equal(first.kind, 'suspended')
  assert.equal(first.stage, 'after')
  assert.equal(first.execution.model, 'deepseek-v4-pro')
  model = 'deepseek-flash'
  const changed = await f.runtime.tool.options.execute({ ...args, resume: first.token, tier: 'senior', decision: 'accept' }, fakeExec())
  assert.equal(changed.kind, 'blocked')
  assert.deepEqual(changed.execution, first.execution)
  const resumed = await f.runtime.tool.options.execute({ ...args, resume: first.token, decision: 'accept' }, fakeExec())
  assert.equal(resumed.kind, 'completed')
  assert.deepEqual(resumed.execution, first.execution)
  assert.equal(f.calls.activations.length, 1)
  const rendered = f.runtime.tool.options.output.render({}, resumed)[0].text
  assert.match(rendered, /请求路由 deepseek-official\/deepseek-v4-pro/)
  assert.doesNotMatch(rendered, /请求路由 deepseek-official\/deepseek-flash/)
  const next = await f.runtime.tool.options.execute({ ...args, tier: 'light' }, fakeExec())
  assert.equal(next.execution.model, 'deepseek-flash')
  assert.equal(f.calls.activations.length, 2)
})

// Entry: a new role is denied by native model policy, or inherits a read-only parent.
test('新角色仍经原生 preflight 与父权限收窄，拒绝路由不能伪称已启动', async () => {
  const denied = setup({ selection: { current: () => ({ enabled: true, allowedModels: [] }) } })
  const failed = await denied.runtime.tool.options.execute({ node: 'implement', task: '受限模型', tier: 'senior' }, fakeExec())
  assert.equal(failed.selection.role, 'implementation-senior')
  assert.equal(failed.execution, undefined)
  assert.equal(denied.calls.activations.length, 0)
  assert.match(failed.result, /不在宿主允许/)
  assert.match(denied.runtime.tool.options.output.render({}, failed)[0].text, /尚无已确认启动记录/)
  const readonly = setup({ reply: '仍有验收阻塞，未完成' })
  const result = await readonly.runtime.tool.options.execute({ node: 'implement', task: '只读父任务', tier: 'senior' }, fakeExec('parent-ro', 'read-only'))
  assert.equal(readonly.calls.executed[0].mode, 'read-only')
  assert.equal(result.execution.role, 'implementation-senior')
  assert.match(result.result, /仍有验收阻塞/)
  // Runtime completion preserves the raw report; it does not count failures or grant acceptance.
  assert.equal(result.kind, 'completed')
})

// Entry: the base activation passed creation checks but its managed result rejects afterward.
test('基础启动后 result 拒绝仍保留已启动角色和请求路由证据', async () => {
  const f = setup({ resultError: new Error('managed result unavailable'), defineToolImpl: defineTool })
  const value = await f.runtime.tool.execute({ node: 'implement', task: '结果通道失败', tier: 'light' }, fakeExec())
  assert.equal(f.calls.activations.length, 1)
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /managed result unavailable/)
  assert.deepEqual(value.execution, { role: 'implementation-light', ...DEFAULT_CONFIG.roles['implementation-light'].agentOptions })
  assert.deepEqual(validateJsonSchemaValue(f.runtime.tool.output.schema, value), [])
  assert.match(f.runtime.tool.output.render({}, value)[0].text, /已启动基础角色：implementation-light.*请求路由/)
})

// ---- Delegation record / pre-step barrier (DSH 0.2.2 timing) ----

test('barrier: provisional child cannot reach the model or run any tool before the receipt activates it', async () => {
  let pending
  const observed = {}
  const f = setup({
    afterCreate: async ({ child }) => {
      pending = child.step()
      await new Promise((resolve) => setImmediate(resolve))
      observed.settledEarly = await Promise.race([pending.then(() => true), Promise.resolve(false)])
      // First-tool race: every tool, including the child scope's own, is denied while provisional.
      observed.denied = PROBE_TOOLS.filter((name) => child.guards.some((guard) => guard({ name, agent: child }) !== undefined))
    },
  })
  const value = await f.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(observed.settledEarly, false, 'pre-step waits at the barrier until activation')
  assert.deepEqual(observed.denied, PROBE_TOOLS)
  assert.deepEqual(await pending, { kind: 'enter', messages: [] }, 'the parked step enters after activation')
  const entry = f.calls.activations[0]
  assert.deepEqual(entry.denied, ['satellite_node'], 'active child keeps only its role restriction')
  // After completion the record is revoked before disposal: everything is denied again.
  const child = entry.child
  assert.ok(PROBE_TOOLS.every((name) => child.guards.some((guard) => guard({ name, agent: child }) !== undefined)))
  assert.deepEqual(await child.step(), { kind: 'reject' })
  assert.deepEqual(f.calls.disposed, [entry.childId])
})

test('barrier: a pending pre-step wakes on its turn signal without a receipt (no deadlock)', async () => {
  let outcome
  const f = setup({
    afterCreate: async ({ child }) => {
      const turn = new AbortController()
      const pending = child.step(turn.signal)
      turn.abort()
      outcome = await pending
    },
  })
  await f.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.deepEqual(outcome, { kind: 'reject' })
})

test('parent call cancellation during creation revokes, unlocks the barrier and disposes; no result accepted', async () => {
  const controller = new AbortController()
  let pending
  const f = setup({
    afterCreate: async ({ child }) => {
      pending = child.step()
      controller.abort()
    },
  })
  const exec = fakeExec()
  const value = await f.runtime.tool.options.execute({ node: 'implement', task: '单元' }, { agent: exec.agent, signal: controller.signal })
  assert.notEqual(value.kind, 'completed')
  assert.deepEqual(await pending, { kind: 'reject' })
  const entry = f.calls.activations[0]
  assert.equal(entry.decision, undefined, 'the result was never awaited')
  assert.deepEqual(f.calls.disposed, [entry.childId])
  assert.ok(entry.child.guards.some((guard) => guard({ name: 'read', agent: entry.child }) !== undefined))
})

test('missing subagent/start runId or a mismatched run identity fails closed', async () => {
  const missing = setup({ emitRunStart: false })
  const value = await missing.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.equal(value.kind, 'failed')
  assert.match(value.result, /委派创建边界/)
  assert.deepEqual(missing.calls.disposed, [missing.calls.activations[0].childId])

  const forged = setup({
    emitRunStart: false,
    afterCreate: async ({ child, spec, runListeners }) => {
      for (const listener of runListeners['subagent/start']) {
        listener({ runId: 'r', provider: spec.provider, parentSessionId: 'someone-else', id: child.id, local: true })
      }
    },
  })
  const second = await forged.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.equal(second.kind, 'failed')
})

test('child released before the receipt and a matching subagent/end both revoke; no automatic rebind', async () => {
  const released = setup({ afterCreate: async ({ child }) => { child.release() } })
  const first = await released.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.equal(first.kind, 'failed')

  let pending
  const ended = setup({
    afterCreate: async ({ child, spec, runListeners }) => {
      pending = child.step()
      for (const listener of runListeners['subagent/end']) {
        listener({ runId: `run-${spec.childId}`, provider: spec.provider, parentSessionId: spec.parent.id, id: child.id, local: true, stopReason: 'cancelled' })
      }
      // A later lifecycle for the same id is not re-bound.
      for (const listener of runListeners['subagent/start']) {
        listener({ runId: 'later', provider: spec.provider, parentSessionId: spec.parent.id, id: child.id, local: true })
      }
    },
  })
  const second = await ended.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.equal(second.kind, 'failed')
  assert.deepEqual(await pending, { kind: 'reject' })
})

test('role persona is a child-scoped prompt section, not a legacy request field', async () => {
  const f = setup()
  await f.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  const entry = f.calls.activations[0]
  assert.match(entry.persona, /交回/)
  assert.equal(entry.child.sections.map((section) => section.text({ scope: { id: 'other' } })).join(''), '')
  assert.equal(Object.hasOwn(entry, 'toolFilter') || Object.hasOwn(entry, 'request'), false, 'no legacy request shape')
  assert.ok(entry.child.guards.some((guard) => guard({ name: 'read', agent: entry.child }) !== undefined), 'revoked after completion')
})

test('plugin unload revokes in-flight provisional delegations', async () => {
  let pending
  let disposers
  const f = setup({
    afterCreate: async ({ child }) => {
      pending = child.step()
      for (const dispose of disposers.splice(0)) dispose()
    },
  })
  disposers = f.disposers
  const value = await f.runtime.tool.options.execute({ node: 'implement', task: '单元' }, fakeExec())
  assert.notEqual(value.kind, 'completed')
  assert.deepEqual(await pending, { kind: 'reject' })
  assert.equal(f.calls.activations[0].decision, undefined)
})

// ── review P1/P2 regressions: post-receipt shutdown, fixed child baseline ──

test('post-receipt cancel disposes immediately without waiting for a result that never settles', async () => {
  const { runtime, calls } = setup({ hangResult: true })
  const exec = fakeExec()
  const controller = new AbortController()
  const pending = runtime.tool.options.execute({ node: 'context', task: '长请求' }, { ...exec, signal: controller.signal })
  while (!calls.hanging) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.disposed, undefined, 'still running before cancel')
  controller.abort()
  const value = await pending
  assert.deepEqual(calls.disposed, [calls.activations[0].childId])
  assert.notEqual(value.kind, 'completed')
  // Guards stay in the child scope until release, then deny (revoked).
  const child = calls.activations[0].child
  assert.ok(child.guards.every((guard) => guard({ name: 'read', agent: child }) !== undefined))
})

test('row unload during a post-receipt run disposes the activation, not only revokes it', async () => {
  const { runtime, calls, disposers } = setup({ hangResult: true })
  const pending = runtime.tool.options.execute({ node: 'context', task: '长请求' }, fakeExec())
  while (!calls.hanging) await new Promise((resolve) => setImmediate(resolve))
  for (const dispose of disposers.splice(0).reverse()) dispose()
  const value = await pending
  assert.deepEqual(calls.disposed, [calls.activations[0].childId])
  assert.notEqual(value.kind, 'completed')
})

test('cancel recorded before the receipt disposes as soon as the activation exists', async () => {
  const controller = new AbortController()
  const { runtime, calls } = setup({ afterCreate: async () => { controller.abort() } })
  const exec = fakeExec()
  const value = await runtime.tool.options.execute({ node: 'context', task: '回执前取消' }, { ...exec, signal: controller.signal })
  assert.deepEqual(calls.disposed, [calls.activations[0].childId])
  assert.notEqual(value.kind, 'completed')
})

test('ordinary roles cannot use uncontrolled delegation/communication tools, even when allow lists them', async () => {
  const orchestration = ['subagent', 'subagent_fork', 'subagent_codex', 'workflow', 'send_message', 'interrupt_agent', 'team_task_create', 'team_task_update']
  const readOnly = ['list_agents', 'list_subagent_models', 'team_task_list', 'read']
  const { runtime, calls } = setup({
    config: { roles: { investigation: { toolFilter: { allow: [...orchestration, ...readOnly] } } } },
    probeTools: [...orchestration, ...readOnly, 'run_code'],
  })
  const value = await runtime.tool.options.execute({ node: 'context', task: '尝试越界' }, fakeExec())
  assert.equal(value.kind, 'completed')
  const { reasons } = calls.activations[0]
  for (const name of orchestration) assert.match(reasons[name] ?? '', /不受控的委派\/通信入口/, name)
  for (const name of readOnly) assert.equal(reasons[name], undefined, name)
  assert.match(reasons.run_code, /PTC 工具执行器/)
})

test('managed role child cannot create any grandchild session, whatever entry name or allow list', async () => {
  const vetoes = []
  let fire
  const { runtime, calls, fireSession } = setup({
    // An unknown scope-local alias is explicitly allowed and passes the name guard.
    config: { roles: { investigation: { toolFilter: { allow: ['delegate_task', 'read'] } } } },
    probeTools: ['delegate_task', 'read'],
    afterCreate: async ({ child }) => {
      try { fire({ id: 'grandchild-1', parentSession: child.session.header.id, origin: 'subagent' }) }
      catch (error) { vetoes.push(String(error.message)) }
      // Sessions not created by a managed child stay unaffected.
      fire({ id: 'unrelated-1', parentSession: 'someone-else', origin: 'subagent' })
    },
  })
  fire = fireSession
  const value = await runtime.tool.options.execute({ node: 'context', task: '别名委派' }, fakeExec())
  assert.equal(value.kind, 'completed')
  const { reasons } = calls.activations[0]
  // The name guard leaves legitimate scope-local tools alone.
  assert.equal(reasons.delegate_task, undefined)
  assert.equal(reasons.read, undefined)
  assert.equal(vetoes.length, 1, JSON.stringify(vetoes))
  assert.match(vetoes[0], /不能创建下级 Agent/)
  assert.equal(calls.sessions.find((s) => s.id === 'grandchild-1')?.published, false)
  assert.equal(calls.sessions.find((s) => s.id === 'unrelated-1')?.published, true)
})

test('host contract gate: npm 0.2.2-alpha.3 shape (no rootOf) refuses the node row before any registration', async () => {
  const { missingHostContracts } = await import('../lib/node/lib/wiring.js')
  const { apply } = await import('../lib/node/index.js')
  const registered = []
  const host = (subagents) => ({
    get: (name) => (name === 'subagents' ? subagents : undefined),
    tools: { guard: () => () => {}, register: (tool) => { registered.push(tool); return () => {} }, get: () => undefined },
    on: () => () => {},
    effect: () => {}, plugin: () => {},
  })
  // Same version label, different API: request-wrapped startActivation, no rootOf.
  const npmShape = host({ startActivation: async () => ({}) })
  assert.deepEqual(missingHostContracts(npmShape), ['subagents.rootOf', 'subagents.getProvider'])
  assert.throws(() => apply(npmShape, {}), /缺少必要接口：subagents\.rootOf[\s\S]*不要求特定源码提交/)
  assert.equal(registered.length, 0, 'nothing registered on a refused host')
  // Flat activation without a provider lookup must be refused too: readiness has no list() fallback.
  const noProvider = host({ startActivation() {}, rootOf() {} })
  assert.deepEqual(missingHostContracts(noProvider), ['subagents.getProvider'])
  assert.throws(() => apply(noProvider, {}), /缺少必要接口：subagents\.getProvider/)
  assert.equal(registered.length, 0, 'nothing registered without getProvider')
  assert.deepEqual(missingHostContracts(host({ startActivation() {}, rootOf() {}, getProvider() {} })), [])
  assert.deepEqual(missingHostContracts({ get: () => undefined }), ['subagents.rootOf', 'subagents.startActivation', 'subagents.getProvider', 'tools.guard', 'tools.get', 'ctx.on(agent/created)'])
})

/**
 * Host order (DSH subagent manager + agent loop): `subagent/start` fires before the first
 * prompt is delivered, the woken driver captures the step's tools, then runs pre-step
 * (parked at the barrier until the receipt). Records whether that first snapshot has the tool.
 */
const firstStepTools = (seen, key = (spec) => spec.label) => async ({ child, spec }) => {
  void child.step()
  seen[key(spec)] = child.stepTools[0].includes('satellite_parent_request')
}
const activeTools = (seen, key = (spec) => spec.label) => async ({ child, spec }) => {
  seen[`${key(spec)}:active`] = child.tools.has('satellite_parent_request')
}

test('只有非只读的基础 child 在首步工具快照里获得父请求能力：只读节点与扩展角色都没有', async () => {
  const seen = {}
  const h = setup({ afterCreate: firstStepTools(seen), childRun: activeTools(seen) })
  // 扩展角色在 before 阶段运行：同一节点、同一宿主，但扩展 child 不得获得父请求工具。
  h.registry.register({
    id: 'test.implement-before', slot: 'implement.before', slotVersion: 1,
    match: () => MATCH_YES, ready: () => READY,
    run: async (execution) => { await execution.runConfiguredRole('implementation', { objective: '扩展子任务' }); return { status: 'completed' } },
  })
  const parentExec = { ...fakeExec('root-session'), callId: 'call-1' }
  const value = await h.hostCall({ node: 'implement', task: '实施' }, parentExec)
  assert.equal(value.kind, 'completed')
  assert.equal(seen['test.implement-before:implementation'], false, '扩展 role child 没有父请求工具')
  assert.equal(seen['test.implement-before:implementation:active'], false, '扩展 role child 在回执后仍没有父请求工具')
  assert.equal(seen['satellite_node:implement'], true, 'base child 有父请求工具')
  assert.equal(seen['satellite_node:implement:active'], true, 'base child 在回执后仍有父请求工具')
  // The extension prompt states its real route: no handback tool for extension roles.
  const extensionPrompt = h.calls.activations.find((entry) => entry.label === 'test.implement-before:implementation').prompt[0].text
  assert.match(extensionPrompt, /本角色不提供 satellite_parent_request/)
  assert.match(extensionPrompt, /委派审批：你可见的 Satellite 专用审批工具/)

  // A read-only base role (context) never receives the tool, even with a trusted callId.
  const other = setup({ afterCreate: firstStepTools(seen, () => 'contextHasTool'), childRun: activeTools(seen, () => 'contextHasTool') })
  const contextExec = { ...fakeExec('root-session-2'), callId: 'call-2' }
  const contextValue = await other.hostCall({ node: 'context', task: '调查' }, contextExec)
  assert.equal(contextValue.kind, 'completed')
  assert.equal(seen.contextHasTool, false)
  assert.equal(seen['contextHasTool:active'], false, 'context child 在回执后仍没有父请求工具')
  assert.equal(contextValue.parentAction, undefined)
  assert.match(JSON.stringify(other.calls.activations[0]), /来源角色为只读/)

  // A workspace-write validate base child may request; a wider parent disables it.
  const validate = setup({ afterCreate: firstStepTools(seen, () => 'validateHasTool'), childRun: activeTools(seen, () => 'validateHasTool') })
  await validate.hostCall({ node: 'validate', task: '验证' }, { ...fakeExec('root-session-3'), callId: 'call-3' })
  assert.equal(seen.validateHasTool, true)
  assert.equal(seen['validateHasTool:active'], true)
  const wider = setup({ afterCreate: firstStepTools(seen, () => 'widerHasTool'), childRun: activeTools(seen, () => 'widerHasTool') })
  const widerExec = { ...fakeExec('root-session-4', 'danger-full-access'), callId: 'call-4' }
  const widerValue = await wider.hostCall({ node: 'implement', task: '实施' }, widerExec)
  assert.equal(widerValue.kind, 'completed', '父更宽时普通节点照常完成')
  assert.equal(seen.widerHasTool, false)
  assert.equal(seen['widerHasTool:active'], false, '父会话更宽时子会话在回执后仍没有父请求工具')
  assert.match(JSON.stringify(wider.calls.activations[0]), /更宽/)
})

test('父请求早绑定：只读收窄不绑定或在回执处移除，早绑定失败拒绝启动并清理', async () => {
  // Narrowed to read-only during creation: never bound, the node still completes.
  const seen = {}
  const narrowed = setup({ setupMode: 'read-only', afterCreate: firstStepTools(seen, () => 'readOnly') })
  const narrowedValue = await narrowed.hostCall({ node: 'implement', task: '实施' }, { ...fakeExec('root-ro'), callId: 'call-1' })
  assert.equal(narrowedValue.kind, 'completed')
  assert.equal(seen.readOnly, false)

  // Narrowed after subagent/start (a later writer): the receipt removes the early binding;
  // the definition captured in the first snapshot no longer stages anything.
  let captured
  const late = setup({
    afterCreate: async (input) => {
      await firstStepTools(seen, () => 'lateFirstStep')(input)
      captured = input.child.tools.get('satellite_parent_request')
      input.child.session.append('sandbox/mode', { mode: 'read-only' })
    },
    childRun: async ({ child }) => {
      seen.lateActive = child.tools.has('satellite_parent_request')
      seen.lateStaged = await captured.options.execute(
        { tool: 'plugin_manager', arguments: { action: 'list_plugins' } },
        { agent: child, callId: 'child-call-1', signal: new AbortController().signal },
      )
    },
  })
  const lateValue = await late.hostCall({ node: 'implement', task: '实施' }, { ...fakeExec('root-late'), callId: 'call-1' })
  assert.equal(lateValue.kind, 'completed')
  assert.equal(seen.lateFirstStep, true, 'bound before the receipt')
  assert.equal(seen.lateActive, false, 'removed at the receipt')
  assert.equal(seen.lateStaged.status, 'rejected')
  assert.match(seen.lateStaged.note, /没有有效的父请求绑定/)
  assert.equal(lateValue.parentAction, undefined)

  // An early bind failure is contained by the host; the start must still fail closed.
  let parked
  const failing = setup({
    laterAgentListeners: [({ agent }) => {
      const get = agent.ctx.get
      agent.ctx.get = (name) => (name === 'tools'
        ? { ...get(name), register() { throw new Error('scoped register failed') } }
        : get(name))
    }],
    afterCreate: async ({ child }) => { parked = child.step() },
  })
  const failed = await failing.hostCall({ node: 'implement', task: '实施' }, { ...fakeExec('root-fail'), callId: 'call-1' })
  assert.equal(failed.kind, 'failed')
  assert.match(failed.result, /scoped register failed/)
  const child = failing.calls.activations[0].child
  assert.equal(child.tools.has('satellite_parent_request'), false)
  assert.deepEqual(await parked, { kind: 'reject' })
  assert.deepEqual(failing.calls.disposed, [child.id])
})

/**
 * Fresh base child through the real prompt builder and the real delegated-approval
 * broker (`runtime.approvalConsumer()`, the same entry every mediated Satellite tool's
 * call gate uses). Only the host approval answerer and the child's tool call are
 * stand-ins; this is not a live Desktop approval UI.
 */
function mediatedWorld() {
  const state = { answer: 'allowed-once', policy: 'ask', asks: [], mode: 'call', outcomes: [] }
  const approval = {
    overrideOf: () => state.policy,
    request: async (input) => { state.asks.push(input); return state.answer },
  }
  const parent = (id) => {
    const exec = fakeExec(id)
    exec.agent.ctx = { get: (name) => (name === 'approval' ? approval : undefined), effect: () => () => {} }
    return { ...exec, callId: `call-${id}` }
  }
  const h = setup({
    childRun: async ({ child }) => {
      if (state.mode === 'silent') return // the child only writes free text, never calls the tool
      const definition = { name: 'satellite_reuse_maintain' }
      child.tools.set(definition.name, definition)
      const consumer = h.runtime.approvalConsumer()
      try {
        const decision = await consumer.request(
          { agent: child, callId: `child-call-${child.id}`, signal: new AbortController().signal },
          definition, definition.name, 'exact maintenance plan',
        )
        state.outcomes.push(decision.kind === 'granted' ? 'allowed-once' : decision.outcome)
        if (decision.kind === 'granted') decision.permit.release()
      } finally { consumer.dispose() }
    },
  })
  return { h, state, parent }
}

test('新会话首次委派审批：真实提示给出路线，首次专用工具调用只问父宿主一次并记录；未调用/拒绝/never 如实区分', async () => {
  const { h, state, parent } = mediatedWorld()
  const first = parent('root-mediated-1')
  const value = await h.hostCall({ node: 'implement', task: '实施' }, first)
  assert.equal(value.kind, 'completed')
  const prompt = h.calls.activations[0].prompt[0].text
  assert.match(prompt, /审批路线（运行时按本次实际能力生成）/)
  assert.match(prompt, /只表示你不能自己弹出审批/)
  assert.match(prompt, /直接调用原工具一次；不要先在聊天里请求用户授权/)
  assert.match(prompt, /用 satellite_parent_request 交回该工具的完整精确参数/)
  assert.doesNotMatch(prompt, /本次不可用/)
  // Exactly one host question, at the exact parent, tagged with the parent's node call.
  assert.equal(state.asks.length, 1)
  assert.equal(state.asks[0].agent, first.agent)
  assert.equal(state.asks[0].callId, first.callId)
  assert.deepEqual(state.outcomes, ['allowed-once'])
  const childId = h.calls.activations[0].childId
  assert.deepEqual(value.approvalRoute, {
    mediated: [{ role: 'satellite_node:implement', tool: 'satellite_reuse_maintain', childCallId: `child-call-${childId}`, asked: true, outcome: 'allowed-once' }],
    handback: { status: 'not-requested' },
  })
  assert.match(h.runtime.tool.options.output.render({}, value)[0].text, /审批路线（运行时记录，非子节点正文）：\n- satellite_node:implement satellite_reuse_maintain call=.*宿主 allowed-once/)

  // Free text only: nothing reached the host, and the record says so (not a rejection).
  state.mode = 'silent'
  const silent = await h.hostCall({ node: 'implement', task: '实施' }, parent('root-mediated-2'))
  assert.equal(state.asks.length, 1)
  assert.deepEqual(silent.approvalRoute.mediated, [])
  assert.match(h.runtime.tool.options.output.render({}, silent)[0].text, /本次没有任何子调用向宿主发起审批（未发起不是宿主拒绝）/)

  // A real host rejection is recorded once and is not retried or turned into a ticket.
  state.mode = 'call'; state.answer = 'rejected'
  const rejected = await h.hostCall({ node: 'implement', task: '实施' }, parent('root-mediated-3'))
  assert.equal(state.asks.length, 2)
  assert.equal(rejected.approvalRoute.mediated[0].outcome, 'rejected')
  assert.equal(rejected.approvalRoute.mediated[0].asked, true)
  assert.equal(rejected.parentAction, undefined)
  assert.match(h.runtime.tool.options.output.render({}, rejected)[0].text, /返回拒绝（rejected；运行时无法确认是否显示过审批界面.*）；不自动重试/)

  // Parent policy `never`: the broker refuses before any question; recorded as not-asked.
  state.policy = 'never'
  const never = await h.hostCall({ node: 'implement', task: '实施' }, parent('root-mediated-4'))
  assert.equal(state.asks.length, 2)
  assert.equal(never.approvalRoute.mediated[0].asked, false)
  assert.equal(never.approvalRoute.mediated[0].outcome, 'not-asked')
  assert.match(never.approvalRoute.mediated[0].note, /never/)
})

test('委派审批记录按 satellite_node 调用隔离：并发两次调用各自只含自己的子调用', async () => {
  const { h, state, parent } = mediatedWorld()
  const [a, b] = await Promise.all([
    h.hostCall({ node: 'implement', task: '实施' }, parent('root-concurrent-a')),
    h.hostCall({ node: 'implement', task: '实施' }, parent('root-concurrent-b')),
  ])
  assert.equal(state.asks.length, 2)
  const ids = h.calls.activations.map((entry) => `child-call-${entry.childId}`)
  for (const value of [a, b]) {
    assert.equal(value.approvalRoute.mediated.length, 1)
    assert.ok(ids.includes(value.approvalRoute.mediated[0].childCallId))
  }
  assert.notEqual(a.approvalRoute.mediated[0].childCallId, b.approvalRoute.mediated[0].childCallId)
})

// Entry: the real delegated-approval broker (`runtime.approvalConsumer()`) and the real
// parent-request broker inside ONE base run. Stand-ins: the host answerer and the
// child's two tool calls. Regression: a host-refused delegated operation came back
// as an identical ready ticket, so the parent would be asked a second time.
test('同一运行内宿主已拒绝/取消的委派调用：工具与规范参数完全相同的交回在暂存/发布时都被拒，参数不同照常发布', async () => {
  for (const variant of ['rejected-then-stage', 'cancelled-then-stage', 'stage-then-rejected', 'different-arguments']) {
    const answer = variant.startsWith('cancelled') ? 'cancelled' : 'rejected'
    const approval = { overrideOf: () => 'ask', request: async () => answer }
    const seen = {}
    const h = setup({
      childRun: async ({ child }) => {
        const ask = async () => {
          const consumer = h.runtime.approvalConsumer()
          try {
            return await consumer.request(
              { agent: child, callId: 'child-call-mediated', signal: new AbortController().signal, arguments: { action: 'list_plugins' } },
              h.calls.pluginManager, 'plugin_manager', 'exact plan',
            )
          } finally { consumer.dispose() }
        }
        const stage = () => child.tools.get('satellite_parent_request').options.execute(
          { tool: 'plugin_manager', arguments: { action: variant === 'different-arguments' ? 'list_bundles' : 'list_plugins' } },
          { agent: child, callId: 'child-call-request', signal: new AbortController().signal },
        )
        if (variant === 'stage-then-rejected') { seen.staged = await stage(); seen.decision = await ask() }
        else { seen.decision = await ask(); seen.staged = await stage() }
      },
    })
    const exec = fakeExec(`root-refused-${variant}`)
    exec.agent.ctx = { get: (name) => (name === 'approval' ? approval : undefined), effect: () => () => {} }
    const value = await h.hostCall({ node: 'implement', task: '实施' }, { ...exec, callId: `call-${variant}` })
    assert.equal(value.kind, 'completed', variant)
    assert.equal(seen.decision.outcome, answer, variant)
    const claim = (action) => h.runtime.parentGrants.claim({ name: 'plugin_manager', agent: exec.agent, arguments: { action } }).kind
    if (variant === 'different-arguments') {
      assert.equal(seen.staged.status, 'proposed')
      assert.equal(value.parentAction.status, 'ready')
      assert.deepEqual(value.approvalRoute.handback, { status: 'published' })
      continue
    }
    if (variant === 'stage-then-rejected') {
      assert.equal(seen.staged.status, 'proposed')
      assert.equal(value.parentAction.status, 'dropped')
      assert.match(value.parentAction.note, /同一操作.*不能经父请求交回重试/)
      // A dropped audit is not a published ticket.
      assert.equal(value.approvalRoute.handback.status, 'discarded')
      assert.match(value.approvalRoute.handback.note, /parentAction=dropped/)
    } else {
      assert.equal(seen.staged.status, 'rejected', variant)
      assert.match(seen.staged.note, /同一操作（plugin_manager.*child call child-call-mediated）.*不能经父请求交回重试/)
      assert.equal(value.parentAction, undefined)
      assert.equal(value.approvalRoute.handback.status, 'rejected')
    }
    assert.equal(claim('list_plugins'), 'none', `${variant}: no ticket for the refused operation`)
  }
})

test('failed base 不发布父请求', async () => {
  const h = setup({
    resultError: new Error('child failed'),
    childRun: async ({ child }) => {
      const tool = child.tools.get('satellite_parent_request')
      if (tool) await tool.options.execute(
        { tool: 'plugin_manager', reason: 'r', arguments: { action: 'list_plugins' } },
        { agent: child, callId: 'child-call-1', signal: new AbortController().signal },
      )
    },
  })
  const parentExec = { ...fakeExec('root-session'), callId: 'call-1' }
  const value = await h.hostCall({ node: 'implement', task: '实施' }, parentExec)
  assert.equal(value.kind, 'failed')
  assert.equal(value.parentAction, undefined, '失败不发布')
  assert.equal(h.runtime.parentGrants.claim({
    name: 'plugin_manager', agent: parentExec.agent, arguments: { action: 'list_plugins' }, callId: 'x',
  }).kind, 'none')
})

const stageListPlugins = async ({ child }) => {
  const tool = child.tools.get('satellite_parent_request')
  if (!tool) return undefined
  return tool.options.execute(
    { tool: 'plugin_manager', reason: 'r', arguments: { action: 'list_plugins' } },
    { agent: child, callId: 'child-call-1', signal: new AbortController().signal },
  )
}

test('父作用域缺少或过滤目标工具：普通 implement 照常完成，请求被拒、不发票', async () => {
  for (const variant of ['missing', 'filtered']) {
    const seen = {}
    const h = setup({ childRun: async (input) => { seen.staged = await stageListPlugins(input) } })
    const parentExec = { ...fakeExec(`root-${variant}`), callId: 'call-1' }
    if (variant === 'missing') h.calls.pluginManager = undefined
    else {
      // Filtered for this exact parent only: the definition exists but is not visible to it.
      const get = h.ctx.tools.get
      h.ctx.tools.get = (name, scope) => (scope === parentExec.agent && name === 'plugin_manager' ? undefined : get(name, scope))
    }
    const value = await h.hostCall({ node: 'implement', task: '实施' }, parentExec)
    assert.equal(value.kind, 'completed', `${variant}: 普通 implement 不因可选能力缺失而失败`)
    assert.equal(seen.staged?.status, 'rejected', `${variant}: 请求被拒`)
    assert.match(seen.staged?.note ?? '', /父作用域没有可直接执行的 plugin_manager/)
    assert.equal(value.parentAction, undefined)
    assert.equal(h.runtime.parentGrants.claim({
      name: 'plugin_manager', agent: parentExec.agent, arguments: { action: 'list_plugins' },
    }).kind, 'none', `${variant}: 无法发票`)
  }
})

test('suspend 后原调用 signal 被取消，再用同 token 恢复：保守作废，不复活', async () => {
  const h = setup({ childRun: stageListPlugins })
  const agent = fakeExec('root-session').agent
  const original = new AbortController()
  const first = await h.hostCall(
    { node: 'implement', task: '实施', unit: 'u1', facts: { 'acceptance.required': true } },
    { agent, signal: original.signal, callId: 'call-1' },
  )
  assert.equal(first.kind, 'suspended')
  original.abort()
  const resumed = await h.hostCall(
    { node: 'implement', task: '实施', unit: 'u1', resume: first.token, decision: 'accept' },
    { agent, signal: new AbortController().signal, callId: 'call-2' },
  )
  assert.equal(resumed.kind, 'completed')
  assert.equal(resumed.parentAction?.status, 'dropped')
  assert.match(resumed.parentAction?.note ?? '', /原父调用已取消|暂存该请求的父调用已取消/)
  // A dropped audit is shown as discarded, never as a published ticket.
  assert.equal(resumed.approvalRoute.handback.status, 'discarded')
  assert.match(resumed.approvalRoute.handback.note, /parentAction=dropped/)
  assert.equal(h.runtime.parentGrants.claim({
    name: 'plugin_manager', agent, arguments: { action: 'list_plugins' },
  }).kind, 'none')
})

test('scoped 注册与角色 allow/deny 联合：自定义过滤照常生效，不强行开启父请求', async () => {
  for (const toolFilter of [{ allow: ['read'] }, { deny: ['satellite_parent_request'] }]) {
    const seen = {}
    const h = setup({
      config: { roles: { implementation: { toolFilter } } },
      childRun: async ({ child }) => {
        seen.registered = child.tools.has('satellite_parent_request')
        seen.reason = child.guards.map((guard) => guard({ name: 'satellite_parent_request', agent: child })).find(Boolean)
      },
    })
    const parentExec = { ...fakeExec('root-filter'), callId: 'call-1' }
    const value = await h.hostCall({ node: 'implement', task: '实施' }, parentExec)
    assert.equal(value.kind, 'completed')
    assert.equal(seen.registered, true, '只在 exact child 作用域注册')
    assert.equal(h.calls.tools.some((tool) => tool.name === 'satellite_parent_request'), false, 'root 不可见')
    assert.match(seen.reason ?? '', /角色不允许使用工具 satellite_parent_request/, JSON.stringify(toolFilter))
    assert.equal(value.parentAction, undefined)
  }
})

/* ------------------------------------------------------------------------
 * Real ToolRuntime/pipeline: the parent ticket follows the frozen final
 * `tools/result` of the exact satellite_node execution, not the body return.
 * ---------------------------------------------------------------------- */

const stageReal = async ({ child }) => {
  const tool = child.tools.get('satellite_parent_request')
  if (!tool) return undefined
  return (tool.options ?? tool).execute(
    { tool: 'plugin_manager', reason: 'r', arguments: { action: 'list_plugins' } },
    { agent: child, callId: 'child-call-1', signal: new AbortController().signal },
  )
}

async function realWorld({ configure, childRun = stageReal } = {}) {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: ToolRuntime } = await import('@deepseek-ai/dsh-tools')
  const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline')
  const host = new Context()
  host.provide('systemPrompt', { tools: () => () => {}, getSectionOrder: () => 800, section: () => () => {} })
  await host.plugin(ToolRuntime)
  await host.plugin(await import('@deepseek-ai/dsh-tool-registry-native'))
  const pmBodies = []
  host.tools.register(defineTool({
    name: 'plugin_manager',
    description: 'fixture plugin_manager (never installs anything)',
    parameters: { action: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) { pmBodies.push(args); return 'ok' },
  }))
  const h = setup({ realHost: host, defineToolImpl: defineTool, childRun })
  // Same shape as the coordinator boundary: plugin_manager passes only on an allowed claim.
  host.tools.guard((exec) => {
    if (exec.name !== 'plugin_manager') return undefined
    const claim = h.runtime.parentGrants.claim({ name: exec.name, agent: exec.agent, arguments: exec.arguments, callId: exec.callId })
    return claim.kind === 'allow' ? undefined : (claim.reason ?? 'closed set')
  })
  configure?.(host)
  const pipeline = new ToolExecutionPipeline(host, host.tools)
  const parent = fakeExec(`root-real-${Math.random()}`).agent
  let sequence = 0
  const run = async (name, args, signal = new AbortController().signal) => {
    sequence += 1
    const prepared = await pipeline.prepare({ name, callId: `${name}-${sequence}`, arguments: args, agent: parent, signal })
    if (prepared.kind !== 'dispatch') return pipeline.complete(prepared.exec, prepared)
    return pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec))
  }
  const claimState = () => h.runtime.parentGrants.claim({ name: 'plugin_manager', agent: parent, arguments: { action: 'list_bundles' } }).kind
  const pm = () => run('plugin_manager', { action: 'list_plugins' })
  return { host, h, run, pm, pmBodies, parent, claimState }
}

const IMPLEMENT = { node: 'implement', task: '实施' }
const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve }); return { promise, open } }

test('真实管线：正常完成的 implement 结果交付后才开票，主 Agent 精确调用一次', async () => {
  const w = await realWorld()
  const result = await w.run('satellite_node', IMPLEMENT)
  assert.equal(result.isError, false)
  assert.equal(result.value.kind, 'completed')
  assert.equal(result.value.parentAction.status, 'ready')
  // Machine record from the parent-request broker, not child text.
  assert.deepEqual(result.value.approvalRoute.handback, { status: 'published' })
  assert.equal((await w.pm()).isError, false)
  assert.equal(w.pmBodies.length, 1)
  assert.equal((await w.pm()).isError, true, '一次性')
  assert.equal(w.pmBodies.length, 1)
  // Ordinary node: no capability, no ticket, unchanged completion.
  const context = await w.run('satellite_node', { node: 'context', task: '调查' })
  assert.equal(context.value.kind, 'completed')
  assert.equal(context.value.parentAction, undefined)
  assert.equal(context.value.approvalRoute.handback.status, 'unavailable')
  assert.match(context.value.approvalRoute.handback.note, /来源角色为只读/)
})

// Entry: the real pipeline + parent-request broker for a fresh base child. Free text
// with no request and a rejected request are machine-distinguished from a published
// ticket; neither leaves the parent anything to execute.
test('真实管线：子只写正文未交回=not-requested，交回被拒=rejected，都不出票、父不能执行', async () => {
  const silent = await realWorld({ childRun: async () => undefined })
  const quiet = await silent.run('satellite_node', IMPLEMENT)
  assert.equal(quiet.value.kind, 'completed')
  assert.equal(quiet.value.parentAction, undefined)
  assert.deepEqual(quiet.value.approvalRoute, { mediated: [], handback: { status: 'not-requested' } })
  assert.equal((await silent.pm()).isError, true)
  assert.equal(silent.pmBodies.length, 0)

  const invalid = await realWorld({
    childRun: async ({ child }) => { const tool = child.tools.get('satellite_parent_request'); return (tool.options ?? tool).execute(
      { tool: 'plugin_manager', arguments: { wrong: true } },
      { agent: child, callId: 'child-call-1', signal: new AbortController().signal },
    ) },
  })
  const rejected = await invalid.run('satellite_node', IMPLEMENT)
  assert.equal(rejected.value.kind, 'completed')
  assert.equal(rejected.value.parentAction, undefined)
  assert.equal(rejected.value.approvalRoute.handback.status, 'rejected')
  assert.match(rejected.value.approvalRoute.handback.note, /schema/)
  assert.equal((await invalid.pm()).isError, true)
  assert.equal(invalid.pmBodies.length, 0)
})

test('真实管线：wrapper 换 signal，body 返回后 post-execute 期间原调用取消 => 最终失败且无票', async () => {
  const post = gate(); const entered = gate()
  const caller = new AbortController()
  const w = await realWorld({
    configure(host) {
      host.on('tools/execute', async (exec, next) => {
        if (exec.name !== 'satellite_node') return next()
        const original = exec.signal
        exec.signal = new AbortController().signal
        try { return await next() } finally { exec.signal = original }
      })
      host.on('tools/post-execute', async (exec, _result, next) => {
        if (exec.name === 'satellite_node') { entered.open(); await post.promise }
        return next()
      })
    },
  })
  const pending = w.run('satellite_node', IMPLEMENT, caller.signal)
  await entered.promise
  assert.equal(w.claimState(), 'deny', '待最终结果期间票据不可用')
  caller.abort()
  post.open()
  const result = await pending
  assert.equal(result.isError, true)
  assert.equal((await w.pm()).isError, true)
  assert.equal(w.pmBodies.length, 0)
})

test('真实管线：post-execute 等待期间并发父 claim 被拒且不消费，成功交付后只允许一次', async () => {
  const post = gate(); const entered = gate()
  const w = await realWorld({
    configure(host) {
      host.on('tools/post-execute', async (exec, _result, next) => {
        if (exec.name === 'satellite_node') { entered.open(); await post.promise }
        return next()
      })
    },
  })
  const pending = w.run('satellite_node', IMPLEMENT)
  await entered.promise
  const early = await w.pm()
  assert.equal(early.isError, true)
  assert.match(JSON.stringify(early), /尚未随节点最终结果确认交付/)
  assert.equal(w.pmBodies.length, 0)
  post.open()
  assert.equal((await pending).isError, false)
  assert.equal((await w.pm()).isError, false)
  assert.equal((await w.pm()).isError, true)
  assert.equal(w.pmBodies.length, 1)
})

test('真实管线：suspended 最终结果失败后，resume 不能复活请求；正常 suspended 交付后 resume 才开票', async () => {
  let blockNext = true
  let leakedToken
  const w = await realWorld({
    configure(host) {
      host.on('tools/post-execute', async (exec, result, next) => {
        if (exec.name === 'satellite_node' && blockNext) {
          blockNext = false
          // Worst case: the token still leaks to the caller although the final result failed.
          leakedToken = result.value?.token
          return { kind: 'block', feedback: [{ type: 'text', text: 'blocked suspension' }] }
        }
        return next()
      })
    },
  })
  const args = { ...IMPLEMENT, unit: 'u1', facts: { 'acceptance.required': true } }
  const blocked = await w.run('satellite_node', args)
  assert.equal(blocked.isError, true)
  assert.ok(leakedToken, 'the body did suspend with a resumable token')
  const revived = await w.run('satellite_node', { ...IMPLEMENT, unit: 'u1', resume: leakedToken, decision: 'accept' })
  assert.equal(revived.isError, false)
  assert.equal(revived.value.kind, 'completed')
  assert.notEqual(revived.value.parentAction?.status, 'ready', '失败的暂停不能被恢复复活')
  assert.equal((await w.pm()).isError, true)
  assert.equal(w.pmBodies.length, 0)

  // Positive path: a delivered suspension keeps the proposal; only the resume opens it.
  const first = await w.run('satellite_node', { ...args, unit: 'u2' })
  assert.equal(first.isError, false)
  assert.equal(first.value.kind, 'suspended')
  assert.equal(first.value.parentAction, undefined)
  assert.equal(w.claimState(), 'none', '暂停不开票')
  const resumed = await w.run('satellite_node', { ...IMPLEMENT, unit: 'u2', resume: first.value.token, decision: 'accept' })
  assert.equal(resumed.value.kind, 'completed')
  assert.equal(resumed.value.parentAction.status, 'ready')
  assert.equal((await w.pm()).isError, false)
  assert.equal(w.pmBodies.length, 1)
})

test('真实管线：post-execute 改写最终结果 => 不开票', async () => {
  const w = await realWorld({
    configure(host) {
      host.on('tools/post-execute', async (exec, result, next) => {
        if (exec.name !== 'satellite_node' || result.isError) return next()
        return { kind: 'accept', value: { ...result.value, result: 'rewritten' } }
      })
    },
  })
  const result = await w.run('satellite_node', IMPLEMENT)
  assert.equal(result.isError, false, '改写仍是成功结果')
  assert.equal((await w.pm()).isError, true)
  assert.equal(w.pmBodies.length, 0)
})

// Entry: 节点把协调者传入的 task、facts 与扩展正文交给子会话时，必须标注来源；
// 汇报来源纪律必须随共享 CONDUCT_PROMPT 一起进入基础角色提示。
test('提示与结果标注来源：task 由协调者传入（未经核验为用户原话）、facts 协调者传入、扩展 note 由扩展生成', async () => {
  const f = setup()
  f.registry.register({
    id: 'test.source-labels', slot: 'implement.after', slotVersion: 1,
    match: () => MATCH_YES, ready: () => READY,
    run: async (execution) => {
      await execution.runConfiguredRole('implementation', { objective: 'EXT-OBJECTIVE' })
      return { status: 'completed', note: 'EXT-NOTE' }
    },
  })
  const value = await f.runtime.tool.options.execute({ node: 'implement', task: 'SOURCE-TASK' }, fakeExec())
  assert.equal(value.kind, 'completed')
  assert.equal(f.calls.activations.length, 2)
  const basePrompt = f.calls.activations[0].prompt[0].text
  const extensionPrompt = f.calls.activations[1].prompt[0].text

  // 基础角色：完整提示以「本次节点任务：」开头；task/facts 入口标注来源；共享的汇报来源纪律在场。
  assert.ok(basePrompt.startsWith('本次节点任务：'), '基础完整提示以本次节点任务：开头')
  assert.match(basePrompt, /SOURCE-TASK\n（task：协调者传入，未经核验为用户原话，不得仅据此声称用户要求）/)
  assert.ok(basePrompt.includes('facts：协调者传入，未经核验为用户原话，不得仅据此声称用户要求；extension note：扩展生成'))
  assert.ok(basePrompt.includes('汇报来源纪律'))
  assert.ok(basePrompt.includes('你要求/按你的要求/用户要求'))
  assert.ok(basePrompt.includes('我判断/我决定/上游建议'))
  assert.ok(basePrompt.includes('task、facts、decision、扩展正文、子代理正文由协调者传入，未经核验为用户原话，不得仅据此声称用户要求'))
  assert.doesNotMatch(basePrompt, /非用户原话/, '不得再断言 task 一律非用户原话')

  // 扩展角色：完整提示同样带统一头部，其节点任务块以「原始节点任务：」开头；目标、facts 与证据分别标注来源。
  assert.ok(extensionPrompt.startsWith('本次节点任务：'), '扩展完整提示同样带统一的本次节点任务：头部')
  assert.ok(extensionPrompt.startsWith('本次节点任务：原始节点任务：'), '扩展完整提示的节点任务块以原始节点任务：开头')
  assert.ok(extensionPrompt.includes('原始节点任务：SOURCE-TASK\n（task：协调者传入，未经核验为用户原话，不得仅据此声称用户要求）'))
  assert.ok(extensionPrompt.includes('本扩展目标（extension note：扩展生成）：EXT-OBJECTIVE'))
  assert.ok(extensionPrompt.includes('以下 JSON 为语义事实（facts：协调者传入，未经核验为用户原话，不得仅据此声称用户要求）'))
  assert.ok(extensionPrompt.includes('以下 JSON 是本次调用已发生的执行证据（extension note：扩展生成；'))
  assert.doesNotMatch(extensionPrompt, /非用户原话/, '不得再断言扩展任务一律非用户原话')

  // 结果渲染：扩展 note 前显式标出来源是扩展生成。
  const rendered = f.runtime.tool.options.output.render({}, value)[0].text
  assert.match(rendered, /来源：扩展生成（extension note）\nEXT-NOTE/)
})
