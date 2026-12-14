---
name: android-compose-adaptive
description: Decide and review Jetpack Compose adaptive layouts for phones, tablets, foldables and desktop windows — window-size breakpoints, navigation bar/rail switching, list-detail and supporting panes, adaptive lists and grids, configuration-change state, foldable posture and keyboard/pointer input — without claiming a form factor works that was not rendered or tested.
whenToUse: Load when a Compose change targets large screens, foldables, resizable or desktop windows, letterboxing, navigation rail/bar switching, multi-pane layouts, adaptive grids, state loss on rotation/fold/resize, tabletop posture, or keyboard shortcuts, tooltips and cursors; read the matching reference before proposing an edit.
---

<!--
Derived from android/skills @ 3b5552aefa4cdf0fe5996a002ff4dea7f0e14fe9:
  jetpack-compose/adaptive/SKILL.md and its references.
Attribution: Google / Android. Licensed Apache-2.0; see ../LICENSE-APACHE-2.0.txt.
Modified by Satellite DSH: condensed, reorganized into decision rules, version and evidence caveats added, links adjusted. See ../THIRD_PARTY_SOURCES.md.
-->

# Compose adaptive layouts

## Authority and limits

Read-only adaptive-layout method unless an implementation node authorizes a
change. It does not run Gradle, previews, screenshot tests, emulators or
devices, and does not invent product requirements such as which screens become
multi-pane. A layout read from code is a candidate for each form factor; only a
rendered preview, screenshot test or device run at the declared revision is
evidence that it looks right there. The calling node's role, sandbox and
authorization remain authoritative; this method widens neither.

## Preconditions

1. Record the Compose, Material 3, `material3-adaptive`, `window` and
   Navigation versions from the version catalog before recommending an API.
   `mediaQuery`/`derivedMediaQuery`, `Grid` and `FlexBox` are **experimental**
   (Compose UI 1.11+) and need explicit user agreement before they enter the
   codebase; `currentWindowAdaptiveInfo()` and `WindowSizeClass` are the
   stable fallback.
2. Identify the navigation library. The upstream multi-pane route assumes
   Navigation 3 `SceneStrategy`; for Navigation 2 or a custom back stack, report
   the mismatch and the options instead of migrating navigation unasked.
3. Screens still on Views/Fragments are out of scope; report them, do not
   migrate.
4. Fix the target form factors and the visible requirement first. "Make it
   adaptive" without a screen and a target width/posture is a missing decision.

## Decision workflow

Scan all seven areas below; before flagging or editing an area, open its
reference and apply its scope guard. This summary is a router, not the rule.

1. **Window size and breakpoints.** Branch on the window's available size,
   never on device type, physical screen, orientation or `isTablet`. Use the
   `WindowSizeClass` width bounds (compact < 600dp, medium 600–839dp,
   expanded ≥ 840dp) and decide at the lowest composable that needs it, passing
   the result down. Remove manifest/runtime orientation and aspect-ratio locks
   that cause letterboxing; never add `android:configChanges` to hide state
   loss. Read `references/windows-navigation-panes.md` before changing this area.
2. **Navigation area.** Bottom bar on compact, rail on larger windows via
   `NavigationSuiteScaffold`; keep existing hide/show behavior through its
   state rather than dropping it. Read `references/windows-navigation-panes.md`.
3. **Multi-pane.** Use list-detail for list → item relationships and a
   supporting pane for main → complementary content; with Navigation 3, express
   panes as scene metadata on entries. Detail screens drop the back arrow and
   full-screen mode when shown beside the list. Media-heavy detail usually
   should stay single-pane unless requested. Read
   `references/windows-navigation-panes.md` before changing this area.
4. **Lists and grids.** Prefer `GridCells.Adaptive(minWidth)` /
   `StaggeredGridCells.Adaptive` over a fixed column count; choose a minimum
   width at which the item is still readable. Lazy-container keys and item
   cost belong to `android-compose-performance`. Read
   `references/lists-state.md` before changing this area.
5. **Configuration-change state.** Audit every `remember` that holds user
   input, selection, scroll or playback; rotation, fold/unfold and resize
   recreate the Activity. Use `rememberSaveable`/saveable state factories and
   save navigation back stacks. Ownership decisions belong to
   `android-compose-state-effects`. Read `references/lists-state.md`.
6. **Foldable posture.** Treat tabletop/book as optional enhancements for
   media, camera, calls and similar screens. Place content relative to the real
   hinge bounds in local coordinates; never assume a 50/50 split. Read
   `references/posture-input.md` before changing this area.
7. **Keyboard, pointer and desktop input.** Shortcuts for frequent actions with
   correct scope and KeyDown filtering; tooltips for icon-only controls;
   hover cursors only where they carry meaning; touch targets that adapt to
   pointer precision. Read `references/posture-input.md`.

## False-positive guards

- A phone-only app with a product decision to stay phone-only is not a defect;
  report the letterboxing consequence and stop.
- Landscape on a phone is still a compact-height window; "landscape" is not a
  size class and must not switch to a tablet layout by itself.
- `BoxWithConstraints` measuring the composable's own slot is a valid local
  decision; do not replace it with a window size class when the component, not
  the window, owns the breakpoint.
- `remember` for a value derived from saved state or from arguments is not a
  state-loss bug; only user-produced or scroll/playback state needs saving.
- Not every screen needs a pane, a posture layout or a shortcut. Recommend one
  only with a screen relationship or task requirement as evidence.

## Evidence and reporting

For each changed or reviewed screen, name the windows it was checked at
(for example phone portrait, 600dp, 840dp+, tabletop) and how: code reading,
`@Preview` with device specs, screenshot test, or device/emulator run. Code
reading alone is reported as "unverified at <form factor>". Screenshot and
preview setup, golden updates and their determinism belong to
`android-compose-ui-testing`; do not regenerate reference images without the
user reviewing the diffs. Device and emulator runs belong to an approved
validation path.

## References

- [Windows, navigation and panes](references/windows-navigation-panes.md) —
  breakpoints, `mediaQuery`, letterboxing, navigation suite, list-detail and
  supporting panes.
- [Lists, grids and state](references/lists-state.md) — adaptive lazy grids,
  experimental `Grid`, saveable UI/scroll/navigation/media state.
- [Posture and input](references/posture-input.md) — tabletop/book posture,
  keyboard shortcuts, tooltips, pointer cursors and precision.

## Related

- [Compose state and effects](../android-compose-state-effects/SKILL.md) —
  who owns the state that must survive recreation.
- [Compose performance](../android-compose-performance/SKILL.md) — lazy keys,
  `BoxWithConstraints`/subcomposition cost and measurement rules.
- [Compose UI testing](../android-compose-ui-testing/SKILL.md) — semantic,
  keyboard/focus and screenshot evidence per form factor.
