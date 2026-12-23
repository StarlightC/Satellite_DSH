# Figma sources and audit

This reference describes a bounded, read-only audit of a declared Figma source
against an existing implementation or item list. It does not choose a design
source, replace the task's own design handoff, invent design decisions, translate
copy, or authorize changes to Figma, code, or resources. It assumes no particular
platform or technology stack.

## Choose and lock one source

Use the source the task explicitly identifies and record its identity and the
revision or version actually observed. A local `.fig` source requires an exact
file and one exact page. A Figma MCP source requires the declared file/node or
selected node. Do not silently switch between these routes, substitute a source,
or change pages when the chosen source is unavailable. Report the concrete read,
visibility, or revision gap instead. If the source does not expose a stable
revision, record what it does expose and leave the revision limitation explicit.

Respect the applicable file-access authorization, the Figma read/write boundary,
and host controls for the exact source and operation. Read access is not permission
to change remote Figma state. Apply the boundary and the official-guide
precondition in the `figma-design-inspection` SKILL.md before using Figma tools;
do not duplicate or bypass them here.

## Read only through an available, authorized route

For a local file, use the built-in reader (`satellite_skill_script_run` with
`script: "builtin:inspect-local-fig"`, described in the `figma-design-inspection`
SKILL.md and its local reader reference). Supply only inputs in its declared
contract, and interpret its output according to that contract. Approval for one
invocation does not imply approval for another. Do not borrow another project's
script or parameters, hand-parse as a workaround for a refused or unavailable
reader, or route around the configured execution boundary. If the reader cannot run
(refused approval, unsupported host, missing `node` or `unzip`, sandbox denial),
report that exact blocker and stop the local-file read.

For Figma MCP, use the configured read capability only within the declared
source, under the Code Connect and parameter rules in the
`figma-design-inspection` SKILL.md. A suggestion is not source evidence or
authorization to write.

## Treat source output as bounded evidence

Read warnings and completeness indicators before drawing conclusions. Pagination,
output caps, truncation, omitted data, or an unreadable node make the affected
content incomplete; do not infer absence until the relevant results are complete.
Report unreadable portions as unverified, not as empty or matching.

Distinguish visible content from hidden layers and annotation candidates. Treat
loose page-level content as a note candidate unless its role is established.
Do not treat unresolved component instances, inherited content, variants, or
overrides as fully rendered content unless the chosen source actually resolves
them. Keep source facts separate from interpretation, and quote or identify only
content the source actually returned.

## Compare the declared entry

Match the selected design frame or node to an existing implementation item (for
example a screen, page, component, or list entry) using available names, controls,
and states; record the source node identity and the implementation location for
each match (source node ↔ implementation/item). Ask only when a real ambiguity
remains; do not guess a match or reconstruct a missing design.

For the matched entry, compare:

1. **Controls and responsibilities:** each interactive design element against its
   implementation counterpart and handler or owner. Record missing and extra
   controls.
2. **States:** states the source actually shows (for example loading, empty,
   error, disabled, selected, hidden, or conditional) against the implementation's
   existing state model. Do not claim a state that was not observed.
3. **Text and semantics:** classify each item before judging it:
   - visible design-authored text;
   - placeholder or initial/default value;
   - display transformation performed by the implementation;
   - dynamic data shown as a sample;
   - accessibility-only label or semantics;
   - annotation, hidden content, or unresolved/inherited instance content.

Keep localization and accessibility distinctions explicit. Do not translate,
invent, or edit localized copy; compare only the declared design text with the
relevant existing implementation/resource evidence and identify locales not
inspected.
Accessibility labels and semantics are not interchangeable with visible copy;
report what each source actually exposes and leave unavailable evidence
unverified. This audit reports findings and does not change implementation files.

## Report evidence and gaps separately

Keep two lists:

- **Confirmed differences:** identify the design node and observed text/state,
  the implementation/resource location and value, and the text class above. Both
  sides must have evidence; if one side is absent, state that explicitly rather
  than implying a comparison was made.
- **Not matched / unverified:** include unmatched design or implementation
  elements, unresolved instances or annotation candidates, incomplete or truncated
  source results, states or locales not inspected, and other limits of the selected
  source or read route.

For each claim, retain enough source and implementation location detail to review it.
Separate direct observations from inferences, and do not claim coverage beyond
the exact source, revision, page/node, and results actually read.
