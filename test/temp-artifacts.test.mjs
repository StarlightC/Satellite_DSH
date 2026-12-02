import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadSkill, resourceDirFrom } from '../lib/skills.js'

// 真实生产路径：包内技能资源 -> 普通 Node CLI -> 消费项目里的 .satellite/tmp。
// 测试只通过 CLI 的公开输出和文件系统结果判断，不依赖内部实现细节。
const NODE_ENTRY = new URL('../lib/node/index.js', import.meta.url).href
const NODE_DIR = resourceDirFrom(NODE_ENTRY, 'node')
const SCRIPT = join(NODE_DIR, 'skills/satellite-base-flow/scripts/temp-artifacts.mjs')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'satellite-temp-artifacts-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function invoke(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

function success(result) {
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function refusal(result) {
  assert.notEqual(result.status, 0, `expected refusal, got: ${result.stdout}`)
  const error = JSON.parse(result.stderr)
  assert.equal(error.ok, false)
  return error.error
}

test('基础流程技能真实暴露运行目录脚本与共享参考', () => {
  const skill = loadSkill(NODE_DIR, 'satellite-base-flow')
  assert.ok(existsSync(SCRIPT), SCRIPT)
  assert.ok(existsSync(join(skill.resourceBase.path, 'references/temp-artifacts.md')))
  const content = readFileSync(skill.path, 'utf8')
  assert.match(content, /references\/temp-artifacts\.md/)
  assert.match(content, /scripts\/temp-artifacts\.mjs/)
})

test('init 独占创建统一目录，check 只读，finish 后才可 cleanup', (t) => {
  const project = fixture(t)
  // 已存在的 .satellite 历史不参与本约定，也不能被 init 改写。
  mkdirSync(join(project, '.satellite'))
  writeFileSync(join(project, '.satellite', 'history.md'), 'keep')
  const init = success(invoke(['init', '--project', project]))
  assert.equal(init.status, 'active')
  assert.match(init.runId, /^run-[0-9a-f]{12}$/)
  assert.equal(init.path, join(project, '.satellite', 'tmp', init.runId))
  assert.ok(existsSync(init.path))

  const ownerPath = join(init.path, 'owner.json')
  const before = readFileSync(ownerPath, 'utf8')
  const checked = success(invoke(['check', '--project', project, '--run', init.runId]))
  assert.equal(checked.status, 'active')
  assert.deepEqual(checked.entries, ['owner.json'])
  assert.equal(readFileSync(ownerPath, 'utf8'), before)

  // 活跃运行默认保留：失败证据不会因为一次 cleanup 调用被删掉。
  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.ok(existsSync(init.path))

  const finished = success(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(finished.status, 'finished')
  const removed = success(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(removed.removed, true)
  assert.equal(existsSync(init.path), false)
  // 只删本次运行目录，不删 .satellite/tmp 本身，也不动 .satellite 历史。
  assert.ok(existsSync(join(project, '.satellite', 'tmp')))
  assert.equal(readFileSync(join(project, '.satellite', 'history.md'), 'utf8'), 'keep')
})

test('check 不创建 .satellite 目录', (t) => {
  const project = fixture(t)
  assert.match(refusal(invoke(['check', '--project', project, '--run', 'run-missing'])), /no \.satellite\/tmp/)
  assert.equal(existsSync(join(project, '.satellite')), false)
})

test('错误 token 与 keep 证据都拒绝删除，keep 不能被 finish 覆盖', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))

  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', '0'.repeat(64)]))
  assert.ok(existsSync(init.path))

  const kept = success(invoke(['keep', '--project', project, '--run', init.runId, '--token', init.token, '--note', 'validation failed']))
  assert.equal(kept.status, 'keep')
  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  const checked = success(invoke(['check', '--project', project, '--run', init.runId]))
  assert.equal(checked.status, 'keep')
  assert.equal(checked.note, 'validation failed')

  refusal(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.ok(existsSync(init.path))
})

test('finished 运行可以转为 keep，之后拒绝删除', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))
  success(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token]))
  const kept = success(invoke(['keep', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(kept.status, 'keep')
  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.ok(existsSync(init.path))
})

test('release 同 token 且需明确理由：默认 keep 拒绝收尾，释放后才可 finish 与 cleanup', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))

  // release 只解除 keep 决策，不能当成第二条 finish。
  refusal(invoke(['release', '--project', project, '--run', init.runId, '--token', init.token, '--reason', 'premature']))
  assert.equal(success(invoke(['check', '--project', project, '--run', init.runId])).status, 'active')

  success(invoke(['keep', '--project', project, '--run', init.runId, '--token', init.token, '--note', 'needed for acceptance']))
  // 默认 keep 仍然拒绝 finish 和 cleanup。
  refusal(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token]))
  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(success(invoke(['check', '--project', project, '--run', init.runId])).status, 'keep')

  // 错误 token 不改变 keep 状态。
  refusal(invoke(['release', '--project', project, '--run', init.runId, '--token', '0'.repeat(64), '--reason', 'acceptance done']))
  assert.equal(success(invoke(['check', '--project', project, '--run', init.runId])).status, 'keep')

  // 没有明确理由的释放同样拒绝。
  refusal(invoke(['release', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(success(invoke(['check', '--project', project, '--run', init.runId])).status, 'keep')

  // 明确理由释放后回到 active；正常完成路径仍然需要 finish，再由 cleanup 删除。
  const released = success(invoke(['release', '--project', project, '--run', init.runId, '--token', init.token, '--reason', 'review and acceptance complete']))
  assert.equal(released.status, 'active')
  const checked = success(invoke(['check', '--project', project, '--run', init.runId]))
  assert.equal(checked.status, 'active')
  assert.equal(checked.releaseReason, 'review and acceptance complete')
  assert.equal(typeof checked.releasedAt, 'string')
  refusal(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(success(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token])).status, 'finished')
  const removed = success(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(removed.removed, true)
  assert.equal(existsSync(init.path), false)
})

test('两个运行互不干扰，只删指定运行', (t) => {
  const project = fixture(t)
  const first = success(invoke(['init', '--project', project]))
  const second = success(invoke(['init', '--project', project]))
  assert.notEqual(first.runId, second.runId)

  success(invoke(['finish', '--project', project, '--run', first.runId, '--token', first.token]))
  success(invoke(['cleanup', '--project', project, '--run', first.runId, '--token', first.token]))
  assert.equal(existsSync(first.path), false)
  assert.ok(existsSync(second.path))
  assert.equal(success(invoke(['check', '--project', project, '--run', second.runId])).status, 'active')
})

test('拒绝 symlink、越界 run id，且不创建路径外内容', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))
  const tmp = join(project, '.satellite', 'tmp')
  const outside = join(project, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(tmp, 'run-linked'))

  assert.match(refusal(invoke(['check', '--project', project, '--run', 'run-linked'])), /symlink/)
  refusal(invoke(['cleanup', '--project', project, '--run', '../outside', '--token', init.token]))
  refusal(invoke(['cleanup', '--project', project, '--run', '..', '--token', init.token]))
  assert.ok(existsSync(outside))
  assert.deepEqual(readdirSync(outside), [])
})

test('init 拒绝跟随 .satellite symlink', (t) => {
  const project = fixture(t)
  const outside = join(project, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(project, '.satellite'))

  assert.match(refusal(invoke(['init', '--project', project])), /symlink or not a directory/)
  assert.deepEqual(readdirSync(outside), [])
})

test('cleanup 不跟随运行目录内部链接', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))
  const outside = join(project, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'keep')
  symlinkSync(outside, join(init.path, 'linked-out'))

  success(invoke(['finish', '--project', project, '--run', init.runId, '--token', init.token]))
  success(invoke(['cleanup', '--project', project, '--run', init.runId, '--token', init.token]))
  assert.equal(existsSync(init.path), false)
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep')
})

test('所有权记录与目录不符时拒绝操作', (t) => {
  const project = fixture(t)
  const init = success(invoke(['init', '--project', project]))
  const moved = join(project, '.satellite', 'tmp', 'run-moved')
  renameSync(init.path, moved)

  assert.match(refusal(invoke(['check', '--project', project, '--run', 'run-moved'])), /another run/)
  assert.ok(existsSync(moved))
})
