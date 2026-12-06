# Web UI credits

The OFI OFO dashboard is built with open-source libraries and adapts a few
MIT-licensed component patterns into this repository. Versions are pinned in
[`web/package-lock.json`](../web/package-lock.json); each installed package
ships its own license text under `web/node_modules`.

## Libraries

| Project | License | Used for |
| --- | --- | --- |
| [React](https://react.dev/) and React DOM | MIT | Component runtime |
| [Vite](https://vite.dev/) | MIT | Development server and production build |
| [Tailwind CSS](https://tailwindcss.com/) | MIT | Utility CSS and the design tokens |
| [shadcn/ui](https://ui.shadcn.com/) | MIT | Accessible primitives (dialog, sheet, menu, tabs, switch, tooltip, command palette) |
| [Radix UI](https://www.radix-ui.com/) | MIT | Underlying accessible primitives |
| [Bklit UI](https://bklit.com/) | MIT | Every chart (area, bar, line, pie/donut, sparkline) |
| [lucide](https://lucide.dev/) | ISC | Icons |
| [Motion](https://motion.dev/) | MIT | Enter/exit transitions and reduced-motion handling |
| [D3](https://d3js.org/) (`d3-array`, `d3-scale`, `d3-shape`) | ISC | Scales, ticks and path geometry for charts |
| [Sonner](https://sonner.emilkowalski.com/) | MIT | Toasts, including Undo |
| [TanStack Query](https://tanstack.com/query) | MIT | Server state, caching and invalidation |
| [React Router](https://reactrouter.com/) | MIT | Client-side routes and deep links |

Smaller utilities: [cmdk](https://cmdk.paco.me/) (MIT),
[Number Flow](https://number-flow.barvian.me/) (MIT),
[class-variance-authority](https://cva.style/) (Apache-2.0),
[clsx](https://github.com/lukeed/clsx) (MIT),
[tailwind-merge](https://github.com/dcastil/tailwind-merge) (MIT) and
[tw-animate-css](https://github.com/Wombosvideo/tw-animate-css) (MIT).

## Vendored component patterns

The accessible primitives in [`web/src/components/ui/`](../web/src/components/ui/)
adapt [shadcn/ui](https://github.com/shadcn-ui/ui) components. The chart
components in [`web/src/components/charts/`](../web/src/components/charts/)
adapt [Bklit UI](https://github.com/bklit/bklit-ui) registry components
(MIT). A small set of chart patterns adapts
[visx](https://github.com/airbnb/visx); its notice is kept in
[`web/src/components/charts/patterns/LICENSE-visx-pattern`](../web/src/components/charts/patterns/LICENSE-visx-pattern).

Copyright (c) the shadcn/ui authors

Copyright (c) the Bklit UI authors

Copyright (c) 2017-2018 Harrison Shoff (visx patterns)

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Apple Human Interface Guidelines

The web UI adapts these patterns from the published
[Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines)
(design guidance, not code):

- [Navigation and toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars):
  one top navigation with short labels, a visible selection, and separate
  search and account controls. Every destination stays reachable on narrow
  screens.
- [Layout](https://developer.apple.com/design/human-interface-guidelines/layout)
  and [Typography](https://developer.apple.com/design/human-interface-guidelines/typography):
  keep primary actions on the trailing side, reveal secondary detail on
  demand, and use the platform's system font.
- [Materials](https://developer.apple.com/design/human-interface-guidelines/materials)
  and [Color](https://developer.apple.com/design/human-interface-guidelines/color):
  reserve translucency for navigation chrome, keep content surfaces solid, and
  pair status color with text. Both palettes respond to light/dark, increased
  contrast and reduced transparency.
- [Buttons](https://developer.apple.com/design/human-interface-guidelines/buttons)
  and [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility):
  one prominent action per view, visible pressed and focus states, a minimum
  44 × 44 CSS pixel target, keyboard operation everywhere, and alerts only for
  uncommon destructive actions.

No external fonts, icon CDNs or remote images are loaded. The system font
stack is used throughout.
