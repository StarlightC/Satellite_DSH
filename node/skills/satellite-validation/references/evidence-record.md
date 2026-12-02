# Recording evidence

Read this when you have to decide what to run and what to keep from a check. It
extends [the validation method](../SKILL.md).

## Select the smallest check that demonstrates the claim

Name the claim first, then the cheapest check that can fail for that reason: a build
or type check for a compile-time claim, the project's own test entry point for a
behavioural claim, a real invocation for a runtime claim. State what the check
covers and what it excludes; "the suite passed" is not coverage of an untested path.

Use the project's existing entry points. Do not add dependencies, change test
expectations, or repair the source to make a check pass.

## Record each run

- the exact command and the directory it ran in;
- environment facts that matter to the result (runtime version, target, feature
  flags), so the run can be judged rather than repeated blindly;
- the exit status and the observed result;
- where the raw output lives, and what it was truncated to;
- what the check proves and what it does not.

## Keep intermediate output in a run

When a check needs its own scratch files, initialize one run directory with the
base flow's
[run-directory reference](../../satellite-base-flow/references/temp-artifacts.md)
and write only inside it. Put the run id and path in the evidence record so the
output can be found later.

Collect all background jobs before cleaning up. `finish` a run only when its output
is no longer needed; `keep` a failed run, or one whose output is still needed for
review or acceptance. `cleanup` removes only a finished run with the matching
credential; report whether the run was removed or retained. A failed run's evidence
is retained by default; do not erase the only copy of a failed result to tidy up.

## Reuse without repeating blindly

Record the evidence source and revision/digest, coverage, exact command, relevant
environment and untested items. Reuse only if the inputs relevant to that claim
(source, dependencies, scripts, configuration and execution environment) are
unchanged; identify any invalidated coverage. A dependency/script change is not a
pure version edit. Reusing evidence avoids duplicate execution, not an agreed
necessary review or mandatory slot. Authorization and host approval never carry
over as reusable evidence.

## Classify the outcome honestly

- **code failure** — the check ran as intended and the claim did not hold;
- **environment or permission block** — the check could not run, or stopped for a
  reason outside the code: missing tool, denied access, unavailable device or
  network. Report the prerequisite to the parent; do not silently retry with wider
  permissions and do not report it as a code failure;
- **partial or flaky** — the run did not establish the claim. Say which part is
  unverified instead of averaging the result into a pass;
- **not run** — state it plainly. Unverified is a result, not a gap to fill with
  assumption.

## Retain it

Keep the failed run and its output. A later green run does not erase the earlier
failure unless the cause was actually addressed, and you do not re-run expensive or
destructive steps just to turn a report green.
