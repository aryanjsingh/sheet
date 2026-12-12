# Spectrum UI design adaptation

Sheet's interface uses the design language and selected component patterns from
[Spectrum UI](https://ui.spectrumhq.in/docs), the React component library by
Arihant Jain and contributors. The dark-only Rust app renders HTML/CSS through a Rust WebAssembly editor.
The original JavaScript implementation remains a migration reference. The React, Tailwind CSS, and Motion examples were studied and adapted to
the application's controls and behavior; Spectrum UI is not a runtime package
dependency, and the app is not a React conversion.

The visual adaptation is implemented in `public/spectrum.css`,
`public/dashboard.css`, and `public/spectrum-surfaces.css`, with interface behavior
in `public/app/spectrum.mjs` and the existing application modules.

The shipped Rust editor has its own stylesheets in `rust/ui`. Each selector has one
owning file, so a control's size never depends on load order:

| File | Owns |
| --- | --- |
| `tokens.css` | Every colour, control height, radius, icon size, type size and panel width |
| `styles.css` | Document defaults, the app grid, canvas mechanics and artboard labels |
| `spectrum.css` | Shared controls, window strip, sidebar, tool dock and inspector |
| `dashboard.css` | The file dashboard |
| `spectrum-surfaces.css` | Menus, dialogs, command search, tooltips and toasts |
| `presentation.css`, `presentation-share.css` | Presentation mode and its share dialog |

Controls are 28px in panels (`--control-sm`) and 32px elsewhere (`--control`), on a 4px
rhythm. White marks the primary action; blue is reserved for selection and focus.

## Source record

Sources were inspected on 2026-10-23. Upstream GitHub `main` resolved to
[`acdc998c64829f8ae037be48e3c273ccc8d71f60`](https://github.com/arihantcodes/spectrum-ui/commit/acdc998c64829f8ae037be48e3c273ccc8d71f60).
The registry URLs below return the original editable source and dependencies.
They are the public source endpoints documented by Spectrum UI; the documentation
site may display a sign-in panel around its code viewer.

| Upstream component | Documentation | Source | Native adaptation |
| --- | --- | --- | --- |
| Nav List Card | [Preview and API](https://ui.spectrumhq.in/docs/nav-list-card) | [Registry JSON](https://ui.spectrumhq.in/r/nav-list-card.json) | Compact sidebar groups, softly elevated surfaces, icon rows, rounded hover states, and gentle press feedback. |
| Tree Nav | [Preview and API](https://ui.spectrumhq.in/docs/tree-nav) | [Registry JSON](https://ui.spectrumhq.in/r/tree-nav.json) | File-navigation hierarchy, compact text, subtle active-row treatment, and a diamond selection indicator. |
| Command Search | [Preview and API](https://ui.spectrumhq.in/docs/command-search) | [Registry JSON](https://ui.spectrumhq.in/r/command-search.json) | Search surface, grouped results, keycap hints, clear selected rows, and keyboard navigation. Real user queries replace the upstream demonstration's automatic typing. |
| Status Badge | [Preview and API](https://ui.spectrumhq.in/docs/status-badge) | [Registry JSON](https://ui.spectrumhq.in/r/status-badge.json) | Small tinted pills with semantic foreground colors and subtle inset borders for state feedback. |
| Animated Switch (reference) | [Preview and API](https://ui.spectrumhq.in/docs/animated-switch) | [Registry JSON](https://ui.spectrumhq.in/r/animated-switch.json) | Studied for neutral control styling and short state transitions; Sheet retains its existing checkbox controls rather than reproducing the full draggable switch. |
| Toast Stack | [Preview and API](https://ui.spectrumhq.in/docs/toast-stack) | [Registry JSON](https://ui.spectrumhq.in/r/toast-stack.json) | Rounded notification surfaces, compact icon/title rhythm, polite live announcements, and restrained entrance motion. |
| Kbd Key | [Preview and API](https://ui.spectrumhq.in/docs/kbd-key) | [Registry JSON](https://ui.spectrumhq.in/r/kbd-key.json) | Compact monospace keycaps with a subtle lower edge for search and shortcut hints. |
| Expandable Action Bar | [Preview and API](https://ui.spectrumhq.in/docs/expandable-action-bar) | [Registry JSON](https://ui.spectrumhq.in/r/expandable-action-bar.json) | Floating grouped tool surface, compact icon actions, active-state fill, and pointer/focus feedback. Tool labels retain Sheet's existing tooltip behavior. |
| Button | [Variants](https://ui.spectrumhq.in/docs/button) | [UI primitive](https://github.com/arihantcodes/spectrum-ui/blob/acdc998c64829f8ae037be48e3c273ccc8d71f60/components/ui/button.tsx) | Primary, secondary, outlined, and ghost controls with consistent sizes, disabled state, and visible keyboard focus. |
| Card | [Variants](https://ui.spectrumhq.in/docs/card) | [UI primitive](https://github.com/arihantcodes/spectrum-ui/blob/acdc998c64829f8ae037be48e3c273ccc8d71f60/components/ui/card.tsx) | Dark surfaces with subtle borders, small shadows, generous corner radii, and clear header/content spacing. |

General tokens come from the upstream
[global stylesheet](https://github.com/arihantcodes/spectrum-ui/blob/acdc998c64829f8ae037be48e3c273ccc8d71f60/app/globals.css)
and [motion tokens](https://github.com/arihantcodes/spectrum-ui/blob/acdc998c64829f8ae037be48e3c273ccc8d71f60/lib/ease.ts).

## Design rules carried into Sheet

- Neutral surfaces establish hierarchy: white and `#fafafa` against soft gray,
  with `#171717` primary controls and `#737373` secondary text. Source light-mode
  borders use `#e5e5e5`; dark-mode surfaces and borders use `#0a0a0a` and
  `#262626`, with `#fafafa` foreground and `#a3a3a3` muted text.
- Typography is compact and clear. Spectrum uses Geist Sans and Inter, with
  Geist Mono for code and keycaps. Application fonts may use local/system
  fallbacks without adding a remote font dependency.
- Nav List Card uses a 16px surface radius, 32px navigation rows, 16px icons,
  14px labels, and 12px medium-weight group captions. Its white surface combines
  a faint 1px outline and two small shadows rather than a heavy border.
- Tree Nav uses 32px rows, 13px labels, an 8px active-row radius, a 24px rail
  gutter, and a 7px diamond indicator. Its active fill is black at 4% opacity
  in light mode or white at 6% in dark mode.
- Command Search uses a 14px outer radius, 8px inset padding, 36px input/result
  rows, 8px row radii, and a 44px keyboard-help footer. Native text input and
  Sheet's actual file/command results replace the demo content.
- Status badges use full pill corners, 13px medium text, a 14px icon, and muted
  semantic colors. Amber, rose, emerald, sky, violet, indigo, and neutral variants
  in the source pair a very light fill with a darker label and an inset ring.
- Animated Switch's medium source size is 44 by 24px, with a 20px thumb and
  2px track padding. It switches between neutral gray and near-black and keeps
  the current state available to assistive technology.
- Toast surfaces use 16px corners, 12px padding, a 14px title, and 12px secondary
  text. The upstream default lifetime is 4.2 seconds and announcements are polite.
- Motion is brief and purposeful: navigation glides, button press feedback,
  and soft panel entrances. The upstream CSS ease-out curve is
  `cubic-bezier(0.16, 1, 0.3, 1)`. Native CSS transitions replace Motion springs;
  reduced-motion preferences suppress travel and nonessential animation.

These are source references and design constraints, not an assertion that every
demo feature is reproduced. Sheet's existing file, canvas, presentation, sharing,
and collaboration workflows remain the behavioral foundation. Controls use the
application's own data and event handling.

## License and attribution

The original [upstream LICENSE](https://github.com/arihantcodes/spectrum-ui/blob/acdc998c64829f8ae037be48e3c273ccc8d71f60/LICENSE)
is preserved in [`third-party/spectrum-ui/LICENSE`](../third-party/spectrum-ui/LICENSE).
[`third-party/spectrum-ui/NOTICE`](../third-party/spectrum-ui/NOTICE) records the
origin, reference revision, and native adaptation. No upstream root NOTICE file
was present when checked. Modified implementation files identify the adaptation
in their source comments.
