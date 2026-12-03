# Intermediate artifacts in one run directory

Read this when an agent creates temporary or intermediate files in the project it
is working on: logs, captured output, diffs, traces, copies, generated fixtures.
It extends [the public base flow](../SKILL.md) and is shared by the investigation,
implementation, validation, and acceptance methods. It describes one directory
convention and its cleanup entry point; it does not widen a role's permissions,
sandbox, tool filter, or host approval.

## One location per run

Agent-created intermediate artifacts go under the consumer project's
`.satellite/tmp/<run-id>/` only. Do not create an ad-hoc scratch directory with a
different name, write into the existing `.satellite/` history, change the consumer
project's `.gitignore`, cache, or build layout, or use the Satellite checkout or
profile as scratch space.

The helper is a plain Node script at the `satellite-base-flow` skill's resource
base: `<satellite-base-flow skill base>/scripts/temp-artifacts.mjs`. Locate it from
that skill's resource base path — the skill that owns this reference — not from the
calling skill's own resource base, the current working directory, the profile
directory, or a Satellite development checkout. The script itself also never
discovers a project from those places: the consumer project root is an explicit
`--project` argument.

Running it is an ordinary script invocation. It remains subject to the executing
role's file and command permissions, its sandbox, and host approval. It is not a
`satellite_skill_script_run` declared script and does not change that tool's
contract.

```sh
node "<satellite-base-flow skill base>/scripts/temp-artifacts.mjs" init --project "<project-root>"
```

Pass an absolute project root when possible. The command prints one JSON object.

## Commands

| Command | Effect |
| --- | --- |
| `init --project <root>` | Exclusively creates `.satellite/tmp/<run-id>/` and its ownership record; returns `runId`, `token`, `path`, and `status: "active"`. |
| `check --project <root> --run <id> [--token <token>]` | Read-only. Reports status, timestamps, note, release fields, path, and entry names for one run; when a token is supplied it must match. |
| `finish --project <root> --run <id> --token <token> [--note <text>]` | Marks a run `finished`: explicitly complete and its contents discardable. A `keep` run is refused; use `release` first. |
| `keep --project <root> --run <id> --token <token> [--note <text>]` | Marks a run `keep`: its evidence must be retained. This is also the safe transition from `finished`. |
| `release --project <root> --run <id> --token <token> --reason <text>` | Lifts a `keep` decision after an explicit decision that the retention reason has ended: records `releasedAt`/`releaseReason`, returns the run to `active`, and deletes nothing. Only a `keep` run can be released; the normal `finish`/`cleanup` steps still apply. |
| `cleanup --project <root> --run <id> --token <token>` | Removes one `finished` run whose token matches. Everything else is refused. |

The token is returned only by `init`; the ownership record stores its hash, not the
token. Keep the token only as long as this run may need cleanup. If a later node
must finish, release, or clean the run, hand it the original token; the record
cannot recover it.

## Lifecycle

1. `init` before the first intermediate artifact.
2. Write intermediate files only inside the returned `path`.
3. Collect every background job — wait for it, read its result, record the evidence —
   before deciding the run's state. Do not clean up while work can still write.
4. After the work:
   - completed run whose contents are not needed: `finish`, then `cleanup`;
   - failed run, or any run whose output is still needed for review or acceptance:
     `keep` (or leave it `active`). Failure evidence is retained by default.
   - `keep` is not permanent, but nothing lifts it by default. Only after the review
     or acceptance that needed the evidence has finished, and the retention reason
     is gone, does a writable executing node holding the original run credential
     call `release --reason <why retention ended>`. `release` returns the run to
     `active`; the normal `finish` then `cleanup` steps still apply. Do not release
     while acceptance is pending or while failed evidence is still needed, and do
     not treat release as permission to delete.
5. `check` may be used at any time to report the actual state, release fields, and
   path.
6. Report the run id/path, whether it was removed or retained, and why. A cleanup
   claim without the run id/path and its explicit `finished` state is not a report.
   A cleanup is evidenced by the pre-deletion `finish`/`check` output showing
   `finished` and by the successful exit of `cleanup` itself; a post-deletion
   `check` of the removed record is not required and cannot succeed.

## Deletion boundary

`cleanup` deletes only when all of these hold:

- the project root and run id are explicit arguments;
- `.satellite`, `.satellite/tmp`, and `<run-id>` are each a real directory, not a
  symlink, and the run resolves directly under `.satellite/tmp`;
- the run has a valid ownership record whose `runId` names this directory;
- the supplied token matches the recorded token hash;
- the recorded status is exactly `finished`.

It does not infer completion from file age, PIDs, process tables, or whether a
process "looks active", and it does not claim system-wide process detection. A live
process is not a supported keep signal; use `keep` when evidence must survive.
Wrong or missing token, `active` or `keep` status, an unknown/invalid record, a
missing run, and symlink/escape attempts are refusals and delete nothing.

`release` performs no deletion at all. Every command names exactly one run; there is
no scan, glob, wildcard, batch, or age/PID-based mode. A directory directly under
`.satellite/tmp` without a valid ownership record is unknown history and is left in
place, even if a run id is guessed.

The recursive removal does not follow links inside the run directory: a symlink is
removed as a link, and its target outside the run is left intact. The `.satellite`
directory, its `tmp` container, and its history are never removed.

## Role limits

- **Read-only investigation** must not call `init`, `finish`, `keep`, `release`, or
  `cleanup`. `check` and ordinary reads are read-only.
- **Implementation and validation** create one run for their own artifacts. Apart
  from the explicit wrap-up case below, they do not create, release, or clean
  another node's run.
- **Wrap-up after the original executing node exits.** A later writable executing
  node that holds the original run credential may `check` that run, `release` it
  after an explicit decision that the retention reason has ended, then `finish` and
  `cleanup` it. It acts as the run's wrap-up owner with the original credential, not
  as a takeover: without both the credential and the explicit release decision the
  run stays retained.
- **Acceptance** is read-only: it judges the reported disposition and does not
  create, finish, keep, release, or clean runs.
- **The parent coordinator** only orchestrates nodes. It does not create, release,
  finish, keep, or clean a child's run on the child's behalf, and it cannot supply a
  missing keep or release decision; with no explicit wrap-up decision the run stays
  retained.

This convention does not add `.satellite/tmp/` to the consumer project's
`.gitignore` or change its caches or build layout.
