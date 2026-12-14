# Lists, grids and state

<!--
Derived from android/skills @ 3b5552aefa4cdf0fe5996a002ff4dea7f0e14fe9:
  jetpack-compose/adaptive/SKILL.md (steps 5-7);
  jetpack-compose/adaptive/references/android/develop/ui/compose/layouts/adaptive/grid/index.md;
  jetpack-compose/adaptive/references/android/guide/navigation/navigation-3/save-state.md
Attribution: Google / Android. Licensed Apache-2.0; see ../../LICENSE-APACHE-2.0.txt.
Modified by Satellite DSH: condensed, ExoPlayer sample shortened to rules, ownership routed to state-effects. See ../../THIRD_PARTY_SOURCES.md.
-->

## 1. Adaptive lazy lists

- `LazyVerticalGrid`: `columns = GridCells.Adaptive(minSize)`.
- `LazyVerticalStaggeredGrid`: `StaggeredGridCells.Adaptive(minSize)`.
- `LazyColumn` of uniform cards that look stretched on wide windows: convert to
  `LazyVerticalGrid` with an adaptive column; a list of text rows, chat, or a
  settings list usually should stay a column with a constrained max width.
- Pick `minSize` as the narrowest width at which the item is still readable;
  state the chosen value and why.
- Keep `key`/`contentType` when converting; their rules are in
  `android-compose-performance`.

## 2. Non-lazy grids

For a small fixed set of items in a `Column`/`Row`, `Grid` (Compose 1.11+,
`@OptIn(ExperimentalGridApi::class)`) can choose rows/columns from its
constraints. Replace the container, do not nest `Grid` inside it, and do not
switch to a lazy grid for a handful of items. Because it is experimental, ask
before introducing it; a `FlowRow` or a size-class branch is the stable
alternative.

```kotlin
Grid(config = {
    val maxWidthDp = constraints.maxWidth.toDp()
    val (cols, rows) = if (maxWidthDp < 800.dp) 2 to 4 else 4 to 2
    val gap = 8.dp
    val cell = ((maxWidthDp - gap * (cols - 1)) / cols).coerceAtLeast(0.dp)
    repeat(cols) { column(cell) }
    repeat(rows) { row(cell) }
    gap(gap)
}) { /* items */ }
```

## 3. App bars

Each top-level destination owns its app bar scroll behavior.
`enterAlwaysScrollBehavior` hides on scroll down and returns on any scroll up;
`exitUntilCollapsedScrollBehavior` returns only at the top. Hiding bars on
compact height windows recovers space; do not hide them as a default on large
windows.

## 4. State across recreation

Rotation, fold/unfold, resize and desktop window changes recreate the
Activity. Audit every `remember`, not only `remember { mutableStateOf() }`:

| Holds | Use |
| --- | --- |
| Draft text, query, toggles, selection | `rememberSaveable` (key by the entity id when it should reset per item) |
| Custom class / `Set` | `rememberSaveable(stateSaver = …) { mutableStateOf(…) }`, or `@Serializable` with `rememberSerializable` where available |
| `LazyListState`/`LazyGridState`/`LazyStaggeredGridState`/`ScrollState` | `rememberLazyListState()` etc.; `remember { LazyListState() }` loses position |
| Navigation back stack | The navigation library's saveable back stack; one per top-level destination |
| Screen/business state | Screen-level holder (`ViewModel`) plus `SavedStateHandle` for process death |

Pass `saver =` only when the block returns the value itself; with a delegated
`MutableState`, use `stateSaver =`.

Media playback (ExoPlayer/Media3) created in composition is released and
recreated: save position and play-when-ready with `rememberSaveable`, update
them during playback (listener plus periodic read), restore before
`prepare()`, and in the lifecycle stop path capture `playWhenReady` before
pausing so pause does not overwrite the user's choice. A player owned by a
service or `ViewModel` does not need this.

Ownership and effect keys for all of the above follow
`android-compose-state-effects`; this table only names the adaptive trigger.
Verify with a recreation test (rotate/resize or `StateRestorationTester`) at the
declared revision; reading the code is not proof the state survives.
