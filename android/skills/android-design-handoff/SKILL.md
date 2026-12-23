---
name: android-design-handoff
description: Fix the Android design source and revision for the current task, then hand off design facts separately from code-reuse candidates, without inventing a design.
whenToUse: Use as the method for the android.design-context slot extension when a solution step must start from a real design source.
---

# Android design handoff

## Purpose

Turn one declared design source into reviewable input for a solution step:

- the source and the exact revision actually read;
- design facts the source states, separated from inference;
- resource, typography, spacing and state constraints that follow from it;
- what the source does not answer.

## Method

1. Read the declared source.
   - `kind: file`: read that location and confirm the content matches the
     declared revision.
   - `kind: configured-tool`: use the already configured design capability that
     is visible to this call; do not invent a command or a tool name.
2. If the source cannot be read, is not visible, or the observed revision does
   not match the declared one, report a blocking gap with the exact reason and
   stop. Do not substitute another source.
3. Separate what the source states from what you inferred, and label each.
4. Map the design to Android artifacts only where the project already has a
   place for it: resource qualifiers, theme tokens, existing components.
5. Record code-reuse candidates separately from design facts.
6. Report open questions as open. Do not fill a missing design decision.

## Figma sources

When the declared design source is Figma, or the task asks to compare a Figma source
with Android UI or copy, load the `figma-design-inspection` skill by name and follow
it for the read-only boundary, the official design-to-code guide precondition, Code
Connect suggestions, tool parameters and the audit method. This Skill still fixes
the source and revision first, and design facts stay separate from code-reuse
candidates.

If `figma-design-inspection` cannot be loaded, the only allowed minimal fallback is a
read-only one, and only when the user chose the Figma MCP as the source:

- first load the official `figma-design-to-code` skill or the MCP resource
  `skill://figma/figma-design-to-code/SKILL.md`, as the Figma tool's own precondition
  requires; if neither is available, stop;
- read only inside the scope the user selected for that MCP source; never call a
  write, mapping or comment operation, never treat a suggestion as authorization, and
  never change the source on your own;
- for a local `.fig` source, if the built-in `builtin:inspect-local-fig` entry is not
  available, report the loaded Satellite version or the missing tool and stop; do not
  suggest adding a parser per project or using a shell.

Without that selection, report the gap and stop.

## Do not

- search for another design source when the declared one is unreachable;
- draw, guess, or reconstruct missing screens;
- change resource files, start a device, or run a build.
