import test from 'node:test'
import assert from 'node:assert/strict'

import {
  detectProjectKind, PROJECT_KIND_LIMITS,
} from '../lib/android/lib/execution/project.js'
import {
  createAndroidProjectKindProvider, createAndroidProjectKindProviders,
  PROJECT_KIND_SLOTS, projectKindProviderId,
} from '../lib/android/lib/project-kind.js'

const ROOT = '/workspace'
const signal = () => new AbortController().signal

/** 内存只读工作区：目录由文件路径推导，与节点注入给扩展的读取面同形。 */
function fakeFs({ files = {}, root = ROOT } = {}) {
  const dirs = new Set([root])
  for (const file of Object.keys(files)) {
    let dir = file.slice(0, file.lastIndexOf('/'))
    while (dir.length > root.length) {
      dirs.add(dir)
      dir = dir.slice(0, dir.lastIndexOf('/'))
    }
  }
  return {
    async resolve(path, options = {}) {
      const key = path.startsWith('/')
        ? path
        : path === '.'
          ? (options.cwd ?? root)
          : `${options.cwd ?? root}/${path}`
      return { targetKey: key }
    },
    async stat(target) {
      if (target.targetKey in files) return { type: 'file', size: Buffer.byteLength(files[target.targetKey]) }
      if (dirs.has(target.targetKey)) return { type: 'directory' }
      return undefined
    },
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

test('Groovy 根构建文件声明 Android 插件时识别为 android', async () => {
  const kind = await detectProjectKind({
    projectRoot: ROOT,
    fs: fakeFs({ files: { [`${ROOT}/build.gradle`]: "apply plugin: 'com.android.application'" } }),
    signal: signal(),
  })
  assert.equal(kind, 'android')
})

test('Kotlin DSL 模块的 android {} 块识别为 android', async () => {
  const files = { [`${ROOT}/app/build.gradle.kts`]: 'android { namespace = "sample.app" }' }
  const kind = await detectProjectKind({ projectRoot: ROOT, fs: fakeFs({ files }), signal: signal() })
  assert.equal(kind, 'android')
})

test('settings include 的嵌套模块构建文件也参与识别', async () => {
  const files = {
    [`${ROOT}/settings.gradle.kts`]: 'include(":feature:login")',
    [`${ROOT}/feature/login/build.gradle.kts`]: 'plugins { id("com.android.library") }',
  }
  const kind = await detectProjectKind({ projectRoot: ROOT, fs: fakeFs({ files }), signal: signal() })
  assert.equal(kind, 'android')
})

test('没有构建文件、只有模块 Manifest 时识别为 android', async () => {
  const kind = await detectProjectKind({
    projectRoot: ROOT,
    fs: fakeFs({ files: { [`${ROOT}/app/src/main/AndroidManifest.xml`]: '<manifest />' } }),
    signal: signal(),
  })
  assert.equal(kind, 'android')
})

test('普通 Node 项目（无 Android 标记）识别为 other', async () => {
  const kind = await detectProjectKind({
    projectRoot: ROOT,
    fs: fakeFs({ files: {
      [`${ROOT}/package.json`]: '{"name":"sample"}',
      [`${ROOT}/src/index.ts`]: 'export {}',
    } }),
    signal: signal(),
  })
  assert.equal(kind, 'other')
})

test('读取失败或超出有界范围时不提供结论，而不是猜 other', async () => {
  const fs = fakeFs({ files: { [`${ROOT}/build.gradle`]: 'android { }' } })
  fs.readBytes = async () => { throw new Error('read denied') }
  assert.equal(await detectProjectKind({ projectRoot: ROOT, fs, signal: signal() }), undefined)

  const manyDirs = Object.fromEntries(
    Array.from({ length: PROJECT_KIND_LIMITS.candidateDirs + 1 }, (_, index) => [`${ROOT}/module${index}/package.json`, '{}']),
  )
  assert.equal(
    await detectProjectKind({ projectRoot: ROOT, fs: fakeFs({ files: manyDirs }), signal: signal() }),
    undefined,
  )
})

test('provider 只声明 provides，调用方显式值优先且不被覆盖', () => {
  for (const slot of PROJECT_KIND_SLOTS) {
    const extension = createAndroidProjectKindProvider(slot)
    assert.equal(extension.id, projectKindProviderId(slot))
    assert.equal(extension.slot, slot)
    assert.deepEqual([...extension.provides], ['projectKind'])
    assert.equal(extension.match({ values: {} }).kind, 'yes')
    assert.equal(extension.match({ values: { projectKind: 'android' } }).kind, 'no')
    assert.equal(extension.match({ values: { projectKind: 'other' } }).kind, 'no')
    assert.equal(extension.verify('projectKind', 'android', { values: {} }), true)
    assert.equal(extension.verify('projectKind', 'android', { values: { projectKind: 'other' } }), false)
    assert.equal(extension.verify('projectKind', 'ios', { values: {} }), false)
  }
  const providers = createAndroidProjectKindProviders()
  assert.deepEqual(providers.map((entry) => entry.slot), [...PROJECT_KIND_SLOTS])
  assert.equal(new Set(providers.map((entry) => entry.id)).size, PROJECT_KIND_SLOTS.length)
})

test('provider 用注入的只读工作区产出事实；不可读时不提供事实', async () => {
  const extension = createAndroidProjectKindProvider('validate.before')
  const android = await extension.run({
    signal: signal(),
    workspace: {
      root: ROOT,
      fs: fakeFs({ files: { [`${ROOT}/app/src/main/AndroidManifest.xml`]: '<manifest />' } }),
    },
  })
  assert.equal(android.status, 'completed')
  assert.deepEqual(android.facts, { projectKind: 'android' })

  const other = await extension.run({ signal: signal(), workspace: { root: ROOT, fs: fakeFs() } })
  assert.deepEqual(other.facts, { projectKind: 'other' })

  const unavailable = await extension.run({ signal: signal() })
  assert.equal(unavailable.status, 'completed')
  assert.equal(unavailable.facts, undefined)
  assert.match(unavailable.note, /未推断 projectKind/)
})
