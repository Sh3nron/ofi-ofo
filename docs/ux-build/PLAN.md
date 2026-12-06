# UX redesign build plan (shared rules for every agent)

Branch: `ux-redesign`. Read this whole file before doing anything.

## Inputs (read these first)

- `docs/ux-proposal.md`: the approved UX proposal (flows, vocabulary, HIG rules, backend list).
- `docs/mockups/ux-mockup.html`: the approved clickable mockup. **It is the visual source of truth.**
  Match its tokens, spacing, radii, copy and layout. PNG renders of every screen are in
  `docs/mockups/screens/*.png`.
- `docs/ux-build/api-contract.md`: the API the new UI uses (written in Phase A by the backend agent).

## Architecture (decided, do not change)

- New React app lives in **`web/`** with its **own `package.json` and lockfile** (root `package.json`
  keeps its single runtime dependency).
- Stack: Vite + React 19 + TypeScript + Tailwind CSS 4 + shadcn/ui + **Bklit UI for every chart**
  (`npx shadcn@latest add @bklit/<name>`; registry `https://ui.bklit.com/r/{name}.json`; docs
  `https://bklit.com/llms.txt`). Routing: `react-router` (declarative/library mode, history routes).
  Server data: `@tanstack/react-query`. No other UI or chart libraries. No Recharts, no Chart.js,
  no hand-rolled SVG charts.
- `vite build` outputs to **`src/web/`** (that is what `src/http/static.ts` serves). The built files are
  committed, because installers and Docker run from source with `npm ci --omit=dev` and no build step.
  Until Phase C the old vanilla files (`src/web/index.html`, `app.js`, `app.css`) stay in place, so do
  **not** run a build that writes into `src/web/` before Phase C. During development use `vite dev`
  with a proxy (see below).
- CSP (`src/http/static.ts`): `script-src 'self'` stays strict (no inline scripts, no eval, no CDN).
  `style-src` may become `'self' 'unsafe-inline'` only if Radix or Motion need it; say so in a comment.
  No external fonts, images or requests. Use the system font stack.
- Two color themes, each with a dark and a light variant (4 palettes total):
  - **Violet**: the mockup look (violet accent, purple/navy ambient background). Default.
  - **Neutral**: graphite/gray surfaces, no tinted ambient glow (or a barely visible neutral one), a
    restrained neutral accent (e.g. near-white on dark / near-black on light, or a muted blue); status
    colors and chart palette stay readable.
  Light vs dark follows the OS (`prefers-color-scheme`), per HIG ("avoid an app-specific appearance
  setting"). The theme (Violet / Neutral) is a user choice in Settings › General › Appearance, stored in
  `localStorage` and applied as `data-theme="violet|neutral"` on `<html>` before first paint (via a tiny
  external script file, since inline scripts are blocked by CSP). Honor `prefers-reduced-motion`,
  `prefers-reduced-transparency`, `prefers-contrast: more` in every palette.

## Design system (mandatory)

The console is built on one design system. Everything visual comes from it.

- **Tokens in three layers**, all CSS custom properties in `web/src/styles/`:
  1. primitives (raw palette values, per theme × light/dark),
  2. semantic tokens (`--bg`, `--surface`, `--surface-2`, `--ink`, `--ink-2`, `--accent`, `--ok`,
     `--warn`, `--danger`, `--line`, `--glass`, `--chart-1..6`, radii, spacing, type scale, shadows,
     motion durations/easings),
  3. component mapping (shadcn theme variables and Bklit chart variables point at semantic tokens).
  Themes only swap primitives → semantic values. Components and features use **semantic tokens only**.
- **Reusable components** live in `web/src/components/` (and `components/ui/` for shadcn primitives,
  `components/charts/` for Bklit wrappers). Feature code composes them; it does not restyle them.
  Variants are added to the shared component (via `cva`), never by one-off class overrides in features.
- **No raw colors, no arbitrary pixel values, no inline `style` for visual design in `features/`.**
  `npm --prefix web run lint:design` (a small script) fails on hex/rgb/hsl colors and Tailwind
  arbitrary color values inside `web/src/features/`.
- The design system is documented in `docs/ux-build/design-system.md` (tokens, components with props,
  do/don't) and shown live at the dev-only `/__kit` route, in all four palettes.

## Folder ownership (to avoid edit collisions between parallel agents)

```
web/src/app/          shell, router, providers, top bar, nav        (Phase A frontend agent)
web/src/components/   shared design-system components + ui/ (shadcn) + charts/ (bklit)  (Phase A frontend)
web/src/lib/          api client, query hooks, SSE hook, formatting (Phase A frontend)
web/src/features/auth/        setup, sign-in                        (Phase B agent 1)
web/src/features/overview/    overview + Get set up card            (Phase B agent 1)
web/src/features/agents/      agents list, New Agent sheet, agent detail, access editor (Phase B agent 2)
web/src/features/devices/     devices, add device, device detail, requests bell + page (Phase B agent 3)
web/src/features/activity/    activity                              (Phase B agent 4)
web/src/features/settings/    settings panes                        (Phase B agent 4)
src/ (server, TypeScript)     backend API changes                   (Phase A backend agent only)
```

In Phase B, only edit files inside your own `features/<name>/` folder. Routes are already wired:
`web/src/app/routes.tsx` lazily imports named page exports from `web/src/features/<name>/index.tsx`
(currently re-exporting placeholders). Replace those re-exports with your real pages; do not edit
`routes.tsx`. If you need a change to a shared component, do not edit it: build what you need locally in
your folder and list the request in your final report.

Phase B ports (each agent uses only its own, so parallel agents don't collide):

| Agent | Gateway port | Vite port | Data dir |
|---|---|---|---|
| B1 auth + overview | 7501 | 5181 | `~/.cache/ofo-ux/b1-data` |
| B2 agents | 7502 | 5182 | `~/.cache/ofo-ux/b2-data` |
| B3 devices + requests | 7503 | 5183 | `~/.cache/ofo-ux/b3-data` |
| B4 activity + settings | 7504 | 5184 | `~/.cache/ofo-ux/b4-data` |

Run Vite with `OFO_GATEWAY_PORT=<gateway> OFO_VITE_PORT=<vite> npm --prefix web run dev`.
`/tmp` is near its quota on this machine: put data dirs, screenshots and temp files under
`~/.cache/ofo-ux/`, and run root tests with `TMPDIR=~/.cache/ofo-tmp`.

## Rules

- **Do not commit, push, or create branches.** The orchestrator commits between phases.
- Do not edit `docs/ux-proposal.md`, `docs/mockups/`, or this file.
- Do not delete or rewrite code you don't own. Don't touch `companion/`, `install/`, `bin/`.
- Server code: match existing style (2-space, no semicolons, double quotes, `.ts` imports, Node type
  stripping, no build). Add vitest tests next to the code for every new route. `npm run check` must pass.
- Web code: TypeScript strict, no `any` unless unavoidable, function components, Tailwind classes using
  the design tokens (CSS variables) instead of raw hex. Accessible: real buttons/links, labels on inputs,
  visible focus ring, `aria-*` where needed, keyboard works everywhere, status never by color alone.
- Copy: use the proposal vocabulary (Agent, Access, Can view / Can control, Devices, Requests,
  Activity, Remote access). Title Case for buttons ("Create Agent", "Save Changes"), sentence case for
  everything else. Errors say how to fix it and appear next to the field.
- HIG behaviors that matter: one prominent button per view on the trailing side; alerts only for
  uncommon destructive actions, with a specific verb button plus Cancel; reversible actions get a toast
  with Undo instead; one sheet at a time; empty states always have a next step; no alerts at launch.

## Running a dev gateway for testing

Never use port 7420 (the user's real gateway may run there). Use a throwaway data dir:

```bash
mkdir -p /tmp/opencode/ofo-dev && OFIOFO_DATA_DIR=/tmp/opencode/ofo-dev OFIOFO_PORT=7499 \
  OFIOFO_BIND=127.0.0.1 OFIOFO_TUNNEL=0 node src/main.ts serve
# setup token: OFIOFO_DATA_DIR=/tmp/opencode/ofo-dev node src/main.ts setup-token
```

`vite dev` proxies `/api`, `/mcp` and `/v1` to `http://127.0.0.1:7499`. Note that the dashboard session
cookie is `SameSite=Strict`, which works through the proxy because it's the same origin.
Kill any server you start before you finish.

## Final report (every agent)

End with: files created/changed, what works, what you verified and how (commands and results), anything
left undone, and requests for shared changes. Be honest about anything you did not verify.
