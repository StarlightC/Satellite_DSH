# Windows, navigation and panes

<!--
Derived from android/skills @ 3b5552aefa4cdf0fe5996a002ff4dea7f0e14fe9:
  jetpack-compose/adaptive/SKILL.md (steps 2-4);
  jetpack-compose/adaptive/references/letterboxing.md;
  jetpack-compose/adaptive/references/android/develop/ui/compose/layouts/adaptive/mediaquery/index.md;
  jetpack-compose/adaptive/references/android/guide/navigation/navigation-3/recipes/material-listdetail.md
Attribution: Google / Android. Licensed Apache-2.0; see ../../LICENSE-APACHE-2.0.txt.
Modified by Satellite DSH: condensed, stable fallback and scope guards added. See ../../THIRD_PARTY_SOURCES.md.
-->

**Scope:** decisions driven by the app window's size and the screen
relationships inside it. Posture and input live in `posture-input.md`.

## 1. Breakpoints

| Width class | Window width | Typical layout |
| --- | --- | --- |
| Compact | < 600dp | Single pane, bottom navigation bar |
| Medium | 600–839dp | Rail; one pane or a narrow two-pane |
| Expanded | ≥ 840dp | Rail/drawer; two panes |

Height classes (compact < 480dp) matter for phone landscape and short
windows: avoid tall fixed headers and stacked bars there.

Stable read (preferred until experimental APIs are agreed):

```kotlin
val sizeClass = currentWindowAdaptiveInfo().windowSizeClass
val twoPane = sizeClass.isWidthAtLeastBreakpoint(
    WindowSizeClass.WIDTH_DP_EXPANDED_LOWER_BOUND,
)
```

The helper names differ between `window`/`material3-adaptive` versions; check
the catalog version before writing them. Experimental alternative (Compose UI
1.11+, requires `ComposeUiFlags.isMediaQueryIntegrationEnabled = true` in
`Application.onCreate` and user agreement):

```kotlin
val narrowerThanExpanded by derivedMediaQuery {
    windowWidth < WindowSizeClass.WIDTH_DP_EXPANDED_LOWER_BOUND.dp
}
```

Use `derivedMediaQuery` for width/height reads, which change often during a
resize; plain `mediaQuery` for posture, pointer or keyboard queries.

Rules:

- Decide from window size, not from `Configuration.orientation`, display
  metrics or a device-type flag; multi-window and desktop windows break them.
- Read the size class once near the screen root and pass a plain value or
  layout mode down; leaves should not each read window info.
- A component sized by its parent slot uses its own constraints
  (`BoxWithConstraints`, custom layout); see `android-compose-performance` for
  the subcomposition cost in lazy items.

## 2. Letterboxing

Letterboxing (bars around the app) usually comes from:

- `android:resizeableActivity="false"`, `android:maxAspectRatio`,
  `android:minAspectRatio` in the manifest;
- a fixed `android:screenOrientation`;
- runtime `requestedOrientation = SCREEN_ORIENTATION_PORTRAIT`/`LANDSCAPE`
  variants.

Removing these is a product decision when the app intentionally targets phones
only; report it, then change only with agreement. Never "fix" state loss by
adding `android:configChanges`; it hides recreation bugs and stops resources
from reloading.

## 3. Navigation area

- Replace a bottom-bar `Scaffold` with `NavigationSuiteScaffold`
  (`material3-adaptive-navigation-suite`); convert each bar item to a suite
  item. It chooses bar, rail or drawer from the window.
- If the bar was conditionally hidden (camera, full-screen photo, scroll),
  keep that behavior with `rememberNavigationSuiteScaffoldState()` and drive
  `show()`/`hide()` from a keyed `LaunchedEffect` on the visibility boolean.
- Do not hard-code a rail for "tablet" and a bar for "phone".
- Destinations keep one back stack per top-level item; state saving is in
  `lists-state.md`.

## 4. Multi-pane

Identify the relationship from code before proposing panes:

| Relationship | Evidence | Pattern |
| --- | --- | --- |
| List → detail | Selecting an item in a list opens its details | List-detail |
| Main → supporting | A main screen opens complementary info (comments, specs) | Supporting pane |
| Media-heavy detail | Detail wants the full window | Stay single-pane unless requested |

Navigation 3 (upstream-preferred route): add
`androidx.compose.material3.adaptive:adaptive-navigation3`, create the strategy
with `rememberListDetailSceneStrategy()` or
`rememberSupportingPaneSceneStrategy()`, pass it to `NavDisplay` via
`sceneStrategies`, and tag entries with metadata:

```kotlin
entry<ConversationList>(
    metadata = ListDetailSceneStrategy.listPane(
        detailPlaceholder = { SelectConversationPlaceholder() },
    ),
) { ConversationListScreen(onOpen = { backStack.add(Conversation(it)) }) }

entry<Conversation>(metadata = ListDetailSceneStrategy.detailPane()) { key ->
    ConversationScreen(key.id, showBack = false)
}
```

With other navigation stacks, `ListDetailPaneScaffold`/`SupportingPaneScaffold`
or a hand-written two-pane branch are options; present them with their
migration cost rather than switching navigation libraries unasked.

Pane rules:

- Show a placeholder when no detail is selected.
- A detail beside its list hides its back arrow and drops full-screen mode.
- Back from a detail on expanded width should clear the selection, not leave
  the app; check predictive back behavior.
- Selection must survive moving between one and two panes (fold/unfold,
  resize); keep it in saved state, not in the detail composable.
