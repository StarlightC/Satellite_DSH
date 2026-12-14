# Posture and input

<!--
Derived from android/skills @ 3b5552aefa4cdf0fe5996a002ff4dea7f0e14fe9:
  jetpack-compose/adaptive/SKILL.md (steps 8-9);
  jetpack-compose/adaptive/references/foldable-tabletop.md;
  jetpack-compose/adaptive/references/keyboard_shortcuts.md;
  jetpack-compose/adaptive/references/tooltips.md;
  jetpack-compose/adaptive/references/custom_cursors.md;
  jetpack-compose/adaptive/references/android/develop/ui/compose/layouts/adaptive/mediaquery/index.md
Attribution: Google / Android. Licensed Apache-2.0; see ../../LICENSE-APACHE-2.0.txt.
Modified by Satellite DSH: condensed, shortcut table trimmed, scope guards added. See ../../THIRD_PARTY_SOURCES.md.
-->

## 1. Foldable posture

Candidates: media playback, video calls, camera, photo editing, presentations,
recipes — screens with viewing content plus separate controls. Other screens
need no posture layout.

1. Split the screen into a viewing composable and a controls composable.
2. Detect posture: `mediaQuery { windowPosture == UiMediaScope.Posture.Tabletop }`
   (experimental), or the stable `currentWindowAdaptiveInfo().windowPosture`
   (`isTabletop`, hinge list). Book posture is the vertical-hinge equivalent.
3. Read hinge bounds from the window posture and convert them to the
   container's local coordinates (`windowToLocal`); bars, insets and
   multi-window move the hinge relative to your layout. Never assume 50/50.
4. Tabletop: content above the hinge top, controls below the hinge bottom.
   Flat: the normal layout.
5. If both layouts use the same composables and only positions change, a
   `Grid` with two configs avoids recreating them; if they differ, branch.

A posture layout cannot be verified on a phone emulator; name the foldable
emulator/device or report it unverified.

## 2. Keyboard shortcuts

1. Inventory actions (top-level destinations, primary screen actions) and
   existing key handling before adding any.
2. Use OS conventions with Ctrl: Ctrl+S save, Ctrl+F find, Ctrl+N new,
   Ctrl+Z/Ctrl+Shift+Z undo/redo, Ctrl+1…9 destinations, Ctrl+Tab next item,
   Enter send / Shift+Enter newline in chat, Ctrl+Enter for long-form send,
   Space/arrows for a focused player, Escape to dismiss temporary UI (not as
   general Back). Never override text-editing shortcuts inside text fields.
3. Scope the handler: app-wide at the root scaffold, screen-wide at the screen,
   modal inside the dialog/sheet, contextual on the focused surface.
4. Use `onPreviewKeyEvent` when the shortcut must work while a text field is
   focused; handle only `KeyEventType.KeyDown`, ignore repeats for one-shot
   commands, and return `false` for disabled or unhandled commands.
5. Keys reach only the focused path; a handler needs a focused ancestor. Do
   not steal focus with an invisible root.
6. Publish every shortcut to the Keyboard Shortcut Helper with the action's
   visible label and the same keys as the handler.

Focus order and keyboard tests belong to `android-compose-ui-testing`.

## 3. Tooltips

- Targets: icon-only controls (icon buttons, FABs, app-bar actions, nav items
  with hidden labels) and controls with a hidden shortcut. Skip controls whose
  visible text is already clear, and those whose long-press already drags or
  opens a menu.
- Text: reuse the icon's `contentDescription` string resource; keep the
  `contentDescription`. Short, sentence case, verb first; add shortcuts only if
  accurate (`Save (Ctrl+S)`); for disabled controls say what enables them.
- API: `TooltipBox` + `PlainTooltip` (`RichTooltip` for details or one action),
  one `rememberTooltipState()` per box, wrapping exactly one control. The
  position-provider helper differs by Material 3 version; check it first.
- A tooltip is never the only source of a label, instruction or error.

## 4. Pointer cursors and precision

Apply `Modifier.pointerHoverIcon` on the element itself, only where the cursor
carries meaning:

| Element | Cursor |
| --- | --- |
| Movable/draggable surface | Grab; Grabbing only during drag |
| Drawing/precision canvas | Crosshair |
| Split-pane divider, resize handle | Resize arrow matching the axis |
| Links, icon-only active controls, nav items | Hand; Default when disabled |
| Custom selectable text | Text (standard text fields already do this) |
| Short blocked region | Wait |

Do not put Hand on every clickable surface. When pointer precision is coarse
or blunt (touch, TV/remote), keep or enlarge touch targets (48dp minimum); fine
pointer precision does not justify shrinking targets below accessibility
minimums.

Hover and cursor behavior is unverified without a mouse/trackpad session on a
desktop window, emulator or ChromeOS/desktop device.
