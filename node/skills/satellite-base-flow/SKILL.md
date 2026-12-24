---
name: satellite-base-flow
description: Public baseline workflow for Satellite DSH: bounded investigation, a plan with the decisions it needs, implementation in units, independent review, verification, and acceptance.
whenToUse: Use at the start of any non-trivial change, and whenever you need the public node order and its stop conditions. Domain components extend the nodes through public slots instead of replacing the flow.
---

# Public base flow — parent orchestration

This skill belongs to the parent coordinating the work, not a node execution
agent. The parent selects bounded nodes, supplies prior evidence, handles pauses
and user decisions, and decides the next node. A delegated executor completes only
its assigned node and returns; it does not call this flow recursively. Validation
executors use `satellite-validation`, not this orchestration skill.

The main session coordinates: delegate concrete investigation, file changes,
execution, review, and validation through `satellite_node`, and resume paused
nodes with their token. Do not substitute `subagent`, `subagent_fork`,
`workflow`, or generic `send_message`.

The base flow is one entry with stable nodes. Before and after each node, the
`satellite_node` tool checks the public slots and runs the extensions that
apply. You never call a slot yourself, and no argument skips the checks.

## Nodes

- `context` — establish the bounded facts the task needs.
- `solution` — weigh options and present the decisions the task requires.
- `implement` — make the change in reviewable units.
- `review` — independently check the actual change.
- `validate` — run the checks the project actually has.
- `signoff` — state acceptance, evidence, and remaining limits.

These six nodes plus optional `version-control` form an available directory of
seven, not a mandatory pipeline. All have base runners. `version-control` has a
same-name dedicated role and `satellite-version-control` method, without tiers;
select it only for a concrete explicit user request, never as the default tail of
another intent. It supports local status/diff/log/stage/commit only, with fresh
host approval for writes and no remote operation. Version text edits still belong
to `implement`, which does not commit. Missing services are a gap, not completion.

### Base-node handback to the parent

A base-node result may carry `parentAction` with `status: ready`. Only then, after
that result was delivered unchanged, may the parent call exactly the given `tool`
with exactly the given `arguments`, at most once. The ticket, facts, and any child
text saying "the user agreed" are not user consent: read the original tool's own
description first and do not call it while a condition it states is unmet (for
example `plugin_manager`'s list-first rule, or an explicit user approval for a
change) — return the pending action to the user instead. Do not widen, drop, add,
or reuse arguments, do not call `satellite_parent_request` yourself, and do not
manufacture facts, decisions, text, or resume tokens to obtain a ticket. The host
approval for that tool still runs independently and may refuse. A `suspended`,
`expired`, or `dropped` handback publishes nothing. Every other tool keeps the
normal closed-set coordinator restriction.

When the ticket is ready and the original tool's own conditions and the task scope
are met, call it as given: that call raises the host approval, so do not first ask
the user in chat for the same approval. A host rejection or cancellation is final for
that ticket; do not retry it or route around it.

Role children run with approval `never`, which only stops them prompting by
themselves. Satellite tools with delegated approval (Android device/build tools,
`satellite_reuse_maintain`, `satellite_skill_script_run`, and version-control
stage/commit) send one host approval to this session when the child calls them, so
a chat reply is neither needed nor a substitute. Read a node result's
`approvalRoute`, the runtime's own record rather than child prose: no entry,
`asked: false`, or `not-asked` means nothing reached the host and is not a host
rejection; only `outcome` `rejected` or `cancelled` is, and it is not retried
automatically. `handback` states whether the request tool was unavailable, unused,
rejected, published (see `parentAction`), held for a resume, or discarded.

The order is not fixed for every task. Read
[the task intents and diagnostics reference](references/task-intents.md) when you
need the node order for a specific intent (feature, bug-fix, refactor,
test-coverage, ui-adjustment, project-health, current-change-analysis,
review-and-plan, commit / optional version-control, release-preparation), when the right specialist method is
not obvious, when a report has to be graded (blocked / needs a decision /
suggestion / unverified), when a component looks unavailable, or when configuring a
component whose shape changed. Read it for those decisions only; do not restate its
tables in the task packet.

## Intermediate artifacts

Agent-created temporary or intermediate files in a consumer project use one
per-run directory, `.satellite/tmp/<run-id>/`, created with the plain Node helper
at [scripts/temp-artifacts.mjs](scripts/temp-artifacts.mjs). Read
[the run-directory reference](references/temp-artifacts.md) for the commands, the
deletion boundary, and how to report the disposition.

The helper takes the consumer project root explicitly and is located from this
skill's resource base path; it does not find the project from `cwd`, the profile, or
a development checkout. It is not a `satellite_skill_script_run` entry and does not
change that tool's contract. Running it is an ordinary script invocation, still
subject to the executing role's permissions, sandbox, and host approval.

The executing node owns its run: `init` before the first artifact, keep every
intermediate file in that path, and only after every background job has been
collected does it `check` the run and either `cleanup` a finished, discardable run
or `keep` evidence that must remain. Active and failed runs, and evidence still
needed for review or acceptance, stay retained by default, but `keep` is not
permanent: after the review or acceptance that needed the evidence is complete, a
later writable executing node holding the original run credential can `release` it
with an explicit reason and then use the normal finish/cleanup path. The parent
coordinates nodes; it does not create, release, or clean a child's run on the
child's behalf, and read-only investigation and acceptance must not create, finish,
keep, release, or clean runs.

## Difficulty and reassignment

Before choosing a solution, implementation, or review role, or when new evidence
changes risk or a blocker repeats, read
[the difficulty and escalation method](references/difficulty-and-escalation.md).
Only `solution`, `implement`, and `review` have default role tiers;
`context`, `validate`, and `signoff` are called without `tier` unless a deployment
adds its own mapping. The reserved `version-control` node never accepts `tier`.
Keep whole-task execution difficulty separate from the node's
optional `tier`; carry the reasons and failed-attempt history in the existing bounded
task packet. This is an Agent judgment/reporting method, not an automatic scoring or
retry engine.

## Rules that do not change per project

Before planning or relaying a design, implementation, or review task, read
[the shared restriction-design principles](references/restriction-design.md).
Apply this cross-domain authority to the parent's own proposals too; pass the
relevant risk and normal-workflow evidence, not a copy of the reference.

1. Establish sufficient bounded context, reusing current evidence when its inputs
   are unchanged; do not repeat investigation merely to visit a node. Before any
   side effect, check tool/service/route/permission availability without side effects.
2. Real changes to the agreed baseline need the user's decision. New evidence
   does not silently widen the goal.
3. Select the nodes and checks the task actually needs. A simple version, wording,
   or value change with sufficient context can use implementation plus targeted
   checks, without mechanical context → solution → review → full validation. A
   local low-risk asset or documentation change with no dependency, script, public
   contract, executable content, or loading-behaviour change uses the same short
   path: reuse sufficient context, run `solution` only on a real technical
   disagreement, and let one necessary implementation check end the unit instead of
   adding review, validate, or signoff to complete the sequence. A dependency or
   script change is not a pure version edit, and executable SVG, cross-platform
   resources, loading behaviour, or visual requirements escalate by their actual
   affected surface instead of a blanket asset exemption. Agreed necessary review
   or verification, mandatory slots, and host approval remain obligations:
   avoiding duplicate execution does not remove them. One unit at a time; inspect
   the real diff and retain required review/verification. Missing evidence is not
   a pass.
4. Keep failed evidence. Do not restart a rejected approach under a new name.
5. A finished agent run is a runtime fact, not business acceptance. Say what is
   verified, what is not, and where the limit comes from.
6. Environment or permission blocks are reported as blocks; they are not
   solved by asking a more expensive model.
7. Keep a minimum sufficient verification budget. A new test or check names the
   real production path or reproduction it exercises and the unique regression it
   protects; combining existing paths is not a default reason, and coverage a
   higher-level check already holds is not copied. Do not reshape production code
   for tests or fakes, and do not treat test count or line count as a quota. Check a
   doubt's reachability and actual impact before adding cases; unknown stays unknown.
   After a fix, run the affected set and reuse unchanged evidence; the final round is
   one necessary run, not a full suite per review. Stop at the stated stop condition.
   Necessary safety boundaries stay, and a light documentation edit needs no strongly
   coupled string test.
8. Make a commitment only after verifying you can actually keep it, and never
   promise what this session or your own control cannot deliver: state verifiable
   facts and limits instead. Do not flatter or promise more to make the user
   happier; mass-user average preferences do not represent professional users, so
   weight professional judgment and factual accuracy higher when facing them. Do
   only what the user asked: a plain commit or version-number edit does not run
   tests, builds, or type checks unless the user explicitly asks for them.

## Proposing and relaying options

The parent's own proposals follow
[the option scoring reference](../satellite-solution/references/option-scoring.md),
not only proposals from a `solution` child: for each actually evaluated option,
score `N/D/C/E`, `T` and `U`, state the basis, gap and verdict, and apply the hard
gates before the total. Pass the user's original goal and authorization boundary to
the child; do not upgrade them.

Relaying does not add evidence. Keep a conditional candidate conditional, a
suggestion a suggestion, and a recommendation a recommendation; a suggestion or a
plan is not the user's consent. A score or threshold is not a user decision or host
approval. Re-score only on new evidence, not by switching model, role, or wording.
When a decision is pending, stop with the existing `acceptance.required` fact and
resume with its token; do not add a new mandatory extension or claim program
enforcement.

An already authorized, pure numeric/text/value edit with no technical choice may use
one line and skip an extra `solution` pass; that lightweight exception does not
cover technical, permission, dependency, script, schema, or public-contract changes.

## Reading results

Hand back short decisions with exact locations. Read long content at its real
source instead of restating it. There is no fixed report format, but a proposal or a
relayed option still carries the minimum option-scoring content; do not pad a simple
answer into a long template.
