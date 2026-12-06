# OFI OFO dashboard

React 19 + TypeScript + Vite + Tailwind CSS 4 dashboard, served by the gateway
from `../src/web/` (the committed build output).

The root [contributor guide](../CONTRIBUTING.md#develop-the-dashboard) covers
the full workflow. From the repository root:

```sh
npm run web:install   # npm ci --prefix web
npm run web:check     # typecheck + design-system lint
npm run web:build     # writes ../src/web, which the gateway serves
```

Inside this directory, the same steps are `npm run dev`, `npm run typecheck`,
`npm run lint:design` and `npm run build`. For live development, start a
throwaway gateway and point the Vite dev proxy at it from the repository root:

```sh
OFO_GATEWAY_PORT=7499 OFO_VITE_PORT=5173 npm run web:dev
```

Design rules: use the semantic tokens in `src/styles/` and the shared
components in `src/components/`; feature code in `src/features/` must not use
raw colors, arbitrary Tailwind color values, or inline visual styles. The
`lint:design` script enforces this. `npm run web:build` must be run (and the
resulting `src/web/` committed) after any UI change; CI rebuilds into a temp
directory and fails if the committed output is stale.
