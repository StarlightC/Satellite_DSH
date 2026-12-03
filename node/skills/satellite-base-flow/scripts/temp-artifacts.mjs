#!/usr/bin/env node
/**
 * Per-run intermediate artifact directories for Satellite agents.
 *
 * Plain Node CLI. The consumer project root is always passed explicitly; this
 * script does not discover a project from `cwd`, the DSH profile, or the
 * Satellite checkout.
 *
 *   node <skill-base>/scripts/temp-artifacts.mjs init --project <root>
 *   node <skill-base>/scripts/temp-artifacts.mjs check --project <root> --run <id>
 *   node <skill-base>/scripts/temp-artifacts.mjs finish --project <root> --run <id> --token <token>
 *   node <skill-base>/scripts/temp-artifacts.mjs keep --project <root> --run <id> --token <token> [--note <text>]
 *   node <skill-base>/scripts/temp-artifacts.mjs release --project <root> --run <id> --token <token> --reason <text>
 *   node <skill-base>/scripts/temp-artifacts.mjs cleanup --project <root> --run <id> --token <token>
 *
 * All artifacts of one run live in `<project>/.satellite/tmp/<run-id>/`. The
 * ownership record stores only a token hash. `cleanup` removes one run that is
 * explicitly `finished` and whose token matches; it never infers completion from
 * age, PID, process tables, or "looks unused". `keep` is lifted only by an
 * explicit `release`, with the matching token and a stated reason; release returns
 * the run to `active` and deletes nothing. It does not follow symlinks below the
 * project root and never removes `.satellite` history or `.satellite/tmp`.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const USAGE =
  'usage: temp-artifacts.mjs <init|check|finish|keep|release|cleanup> --project <dir> ' +
  '[--run <id>] [--token <token>] [--note <text>] [--reason <text>]'
const OWNER_FILE = 'owner.json'
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const STATUSES = new Set(['active', 'finished', 'keep'])
const COMMANDS = new Set(['init', 'check', 'finish', 'keep', 'release', 'cleanup'])
const OPTIONS = {
  init: ['project'],
  check: ['project', 'run', 'token'],
  finish: ['project', 'run', 'token', 'note'],
  keep: ['project', 'run', 'token', 'note'],
  release: ['project', 'run', 'token', 'reason'],
  cleanup: ['project', 'run', 'token'],
}

class CliError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!COMMANDS.has(command)) throw new CliError(USAGE)
  const options = Object.create(null)
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]
    if (!flag.startsWith('--') || flag.length === 2) {
      throw new CliError(`${USAGE}; unexpected argument: ${flag}`)
    }
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new CliError(`${flag} requires a value`)
    }
    const name = flag.slice(2)
    if (Object.hasOwn(options, name)) throw new CliError(`duplicate option: ${flag}`)
    options[name] = value
  }
  for (const name of Object.keys(options)) {
    if (!OPTIONS[command].includes(name)) throw new CliError(`${command} does not accept --${name}`)
  }
  return { command, options }
}

function required(options, name) {
  const value = options[name]
  if (typeof value !== 'string' || value.length === 0) throw new CliError(`--${name} is required`)
  return value
}

function digest(token) {
  return createHash('sha256').update(token).digest('hex')
}

/** Resolve the explicitly supplied project root to a canonical absolute path. */
async function projectRoot(value) {
  if (typeof value !== 'string' || value.length === 0) throw new CliError('--project is required')
  const absolute = resolve(value)
  const info = await stat(absolute).catch(() => undefined)
  if (info === undefined) throw new CliError(`project root does not exist: ${absolute}`)
  if (!info.isDirectory()) throw new CliError(`project root is not a directory: ${absolute}`)
  // A project root may itself be reached through a symlink (for example /tmp on
  // macOS). Canonicalize it once; every component below is checked as a real
  // directory before it is used.
  return realpath(absolute)
}

async function realDirectory(path) {
  const info = await lstat(path).catch(() => undefined)
  return info !== undefined && !info.isSymbolicLink() && info.isDirectory()
}

async function ensureRealDirectory(path) {
  if (await realDirectory(path)) return
  const existing = await lstat(path).catch(() => undefined)
  if (existing !== undefined) throw new CliError(`refusing: ${path} is a symlink or not a directory`)
  try {
    await mkdir(path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!(await realDirectory(path))) throw new CliError(`refusing: ${path} is a symlink or not a directory`)
}

/** Locate `<project>/.satellite/tmp`, creating only its own two directories. */
async function tmpRoot(project, { create }) {
  const satellite = join(project, '.satellite')
  const tmp = join(satellite, 'tmp')
  if (create) {
    await ensureRealDirectory(satellite)
    await ensureRealDirectory(tmp)
    return tmp
  }
  if (!(await realDirectory(satellite))) throw new CliError(`no .satellite/tmp in ${project}`)
  if (!(await realDirectory(tmp))) throw new CliError(`no .satellite/tmp in ${project}`)
  return tmp
}

function runPath(tmp, runId) {
  if (!RUN_ID.test(runId) || runId === '.' || runId === '..') {
    throw new CliError(`invalid run id: ${runId} (expected one safe path segment)`)
  }
  const path = join(tmp, runId)
  if (dirname(path) !== tmp) throw new CliError(`refusing: run path escapes .satellite/tmp`)
  return path
}

/** Verify one existing run is a direct, real child of `.satellite/tmp`. */
async function existingRun(tmp, runId) {
  const path = runPath(tmp, runId)
  const info = await lstat(path).catch(() => undefined)
  if (info === undefined) throw new CliError(`run not found: ${runId}`)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CliError(`refusing: ${runId} is a symlink or not a directory`)
  }
  const canonical = await realpath(path)
  if (canonical !== path) throw new CliError(`refusing: ${runId} resolves outside .satellite/tmp`)
  return path
}

async function readOwner(runDir, runId) {
  const ownerPath = join(runDir, OWNER_FILE)
  const info = await lstat(ownerPath).catch(() => undefined)
  if (info === undefined) throw new CliError(`run ${runId} has no ownership record`)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError(`run ${runId} ownership record is not a regular file`)
  }
  let owner
  try {
    owner = JSON.parse(await readFile(ownerPath, 'utf8'))
  } catch {
    throw new CliError(`run ${runId} ownership record is not valid JSON`)
  }
  if (
    owner === null ||
    typeof owner !== 'object' ||
    owner.schemaVersion !== 1 ||
    typeof owner.runId !== 'string' ||
    typeof owner.tokenHash !== 'string' ||
    typeof owner.createdAt !== 'string' ||
    typeof owner.updatedAt !== 'string' ||
    !STATUSES.has(owner.status)
  ) {
    throw new CliError(`run ${runId} ownership record is invalid`)
  }
  if (owner.runId !== runId) throw new CliError(`run ${runId} ownership record belongs to another run`)
  return owner
}

async function writeOwner(runDir, owner) {
  await writeFile(join(runDir, OWNER_FILE), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 })
}

function tokenMatches(owner, token) {
  if (typeof token !== 'string' || token.length === 0) throw new CliError('--token is required')
  const actual = Buffer.from(digest(token), 'hex')
  const expected = Buffer.from(owner.tokenHash, 'hex')
  return actual.length === expected.length && actual.length > 0 && timingSafeEqual(actual, expected)
}

async function init(options) {
  const project = await projectRoot(options.project)
  const tmp = await tmpRoot(project, { create: true })
  let runId
  for (;;) {
    runId = `run-${randomBytes(6).toString('hex')}`
    try {
      await mkdir(join(tmp, runId))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const runDir = join(tmp, runId)
  const token = randomBytes(32).toString('hex')
  const now = new Date().toISOString()
  try {
    await writeOwner(runDir, {
      schemaVersion: 1,
      runId,
      tokenHash: digest(token),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    await rm(runDir, { recursive: true, force: true })
    throw error
  }
  return { ok: true, command: 'init', runId, token, path: runDir, status: 'active' }
}

async function loadRun(options) {
  const project = await projectRoot(options.project)
  const tmp = await tmpRoot(project, { create: false })
  const runId = required(options, 'run')
  const runDir = await existingRun(tmp, runId)
  const owner = await readOwner(runDir, runId)
  return { runId, runDir, owner }
}

async function check(options) {
  const { runId, runDir, owner } = await loadRun(options)
  if (options.token !== undefined && !tokenMatches(owner, options.token)) {
    throw new CliError('token rejected')
  }
  const entries = (await readdir(runDir, { withFileTypes: true })).map((entry) => entry.name).sort()
  return {
    ok: true,
    command: 'check',
    runId,
    path: runDir,
    status: owner.status,
    createdAt: owner.createdAt,
    updatedAt: owner.updatedAt,
    note: owner.note ?? null,
    releasedAt: owner.releasedAt ?? null,
    releaseReason: owner.releaseReason ?? null,
    entries,
  }
}

async function finish(options) {
  const { runId, runDir, owner } = await loadRun(options)
  if (!tokenMatches(owner, required(options, 'token'))) throw new CliError('token rejected')
  if (owner.status === 'keep') {
    throw new CliError(`refusing: run ${runId} is marked keep and cannot be marked discardable`)
  }
  const now = new Date().toISOString()
  const next = {
    ...owner,
    status: 'finished',
    updatedAt: now,
    ...(options.note === undefined ? {} : { note: options.note }),
  }
  await writeOwner(runDir, next)
  return { ok: true, command: 'finish', runId, path: runDir, status: 'finished' }
}

async function keep(options) {
  const { runId, runDir, owner } = await loadRun(options)
  if (!tokenMatches(owner, required(options, 'token'))) throw new CliError('token rejected')
  const now = new Date().toISOString()
  const next = {
    ...owner,
    status: 'keep',
    updatedAt: now,
    ...(options.note === undefined ? {} : { note: options.note }),
  }
  // A new retention decision makes an earlier release decision stale.
  delete next.releasedAt
  delete next.releaseReason
  await writeOwner(runDir, next)
  return { ok: true, command: 'keep', runId, path: runDir, status: 'keep' }
}

async function release(options) {
  const { runId, runDir, owner } = await loadRun(options)
  if (!tokenMatches(owner, required(options, 'token'))) throw new CliError('token rejected')
  if (owner.status !== 'keep') {
    throw new CliError(`refusing: run ${runId} status is ${owner.status}; only a keep run can be released`)
  }
  const reason = required(options, 'reason')
  const now = new Date().toISOString()
  const next = {
    ...owner,
    status: 'active',
    updatedAt: now,
    releasedAt: now,
    releaseReason: reason,
  }
  await writeOwner(runDir, next)
  return {
    ok: true,
    command: 'release',
    runId,
    path: runDir,
    status: 'active',
    releasedAt: now,
    releaseReason: reason,
  }
}

async function cleanup(options) {
  const { runId, runDir, owner } = await loadRun(options)
  if (!tokenMatches(owner, required(options, 'token'))) throw new CliError('token rejected')
  if (owner.status !== 'finished') {
    throw new CliError(`refusing: run ${runId} status is ${owner.status}; only a finished run can be removed`)
  }
  await rm(runDir, { recursive: true, force: false })
  if ((await lstat(runDir).catch(() => undefined)) !== undefined) {
    throw new CliError(`run ${runId} still exists after removal`)
  }
  return { ok: true, command: 'cleanup', runId, path: runDir, removed: true }
}

async function main(argv) {
  const { command, options } = parseArgs(argv)
  switch (command) {
    case 'init':
      return init(options)
    case 'check':
      return check(options)
    case 'finish':
      return finish(options)
    case 'keep':
      return keep(options)
    case 'release':
      return release(options)
    case 'cleanup':
      return cleanup(options)
    default:
      throw new CliError(USAGE)
  }
}

main(process.argv.slice(2))
  .then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  })
  .catch((error) => {
    const message = error instanceof CliError ? error.message : `unexpected: ${error.message}`
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`)
    process.exitCode = 1
  })
