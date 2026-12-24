---
name: satellite-validation
description: Execute bounded project verification, retain actual evidence and failures, and report unverified scope without fixing source code.
whenToUse: Use for the validate node or a delegated verification unit; orchestration belongs to the parent.
---

# Validation execution

Run only the checks relevant to the assigned unit. Do not call `satellite_node`,
advance the workflow, delegate implementation, or repair source code. Test/build
outputs may be written within the granted workspace; this is not permission to
change the implementation, test expectations, configuration, or dependencies.

## Before running

- Read the assigned scope and any supplied extension evidence. Treat raw reports
  as evidence to check, not verified machine facts or permission.
- Identify the project's existing verification entry points and select the smallest
  checks that demonstrate the claim. State what each check covers and excludes.
- If a command would need a device, network, destructive setup, new dependency or
  additional permission not already allowed, return that prerequisite to the parent.
  When `satellite_parent_request` is available, it can stage one exact call of an
  existing parent tool; it is not user consent or a permission grant, and the parent
  still checks the original tool's own conditions and host approval.
  A visible Satellite tool with delegated approval (for example an Android build)
  asks the parent host itself when called; the child's own `never` approval only
  stops self-prompting. Call it directly when needed instead of asking in chat, and
  report only its returned rejection or cancellation as a host refusal.

## Minimum sufficient verification budget

A check earns its place by naming the real production path or reproduction it
exercises and the unique regression it can catch; combining existing paths is not a
default reason, and coverage a higher-level check already holds is not copied. Do not
reshape production code for a check or a fake, and do not treat test count or line
count as a quota. Probe a suspicion's reachability and actual impact before adding
work; unknown stays unknown. After a fix, run only the affected set and reuse
unchanged evidence; the final round is one necessary run, not a full suite per
review. When implementation already supplied valid evidence for the same input and
coverage, fill the uncovered gap instead of rerunning it. A documentation or
static-resource change with no compile applicability gets its format or reference
check, or an existing targeted entry, not a forced compile or full suite; executable
SVG, loading behaviour, cross-platform resources, or visual requirements are checked
at the surface they affect. Stop at the stated stop condition. Necessary safety
checks stay, and a light documentation edit needs no strongly coupled string test.

## Intermediate artifacts

Verification output that is not part of the implementation — logs, captured
stdout/stderr, generated fixtures — belongs in one run directory created with the
base flow's
[run-directory reference](../satellite-base-flow/references/temp-artifacts.md), not
in ad-hoc directories. Initialize before the first artifact, collect all background
runs, then `finish` only a run whose evidence is no longer needed and `keep` a run
whose failure or output must remain for review/acceptance. A `keep` run is not
permanent: once the review or acceptance that needed the evidence is complete, a
writable wrap-up node holding the run credential may `release` it with an explicit
reason before the normal finish/cleanup path; nothing releases it by default. Record
the run id/path with the evidence; cleanup without a retained evidence path is not
evidence.

Running the helper is an ordinary script invocation under this role's permissions,
sandbox, and host approval; it is not `satellite_skill_script_run` and does not
change that tool.

## Run and return

Execute the selected checks and retain the command, exit status, actual result and
relevant evidence location. A completed agent run is not a passing test. A fast
proxy check (a targeted test, a local metric) is only candidate evidence and can
itself be miscalibrated; a conclusion needs the real or complete verification.

When deciding what a check has to prove, what to record with it, or how to classify a
run that failed, was blocked, or was only partial, read
[the evidence record reference](references/evidence-record.md).

Report failures without fixing them or weakening assertions. Distinguish code
failures from environment/permission blocks, and list checks not run. A validation
step is bounded evidence: do not silently replace required integration, device,
security or visual checks with a narrower local check.

`validate` has no default role tier. On repeated same-cause failures or unresolved
rework, report the prior evidence and keep the failure; do not rerun a deterministic
failure without a changed hypothesis. The parent decides whether the task difficulty,
a later implementation/review assignment, the required checks, or a specialist
method should change. A validation failure alone does not select a stronger model or
create a validation tier. At most one clearly transient environment retry is
appropriate; never retry a denied approval as a workaround. An unavailable
higher/specialist assignment is a capability gap, not permission to claim success.
Hand back what was verified, what failed, and what remains unverified; the parent
decides reassignment, further checks and acceptance.
