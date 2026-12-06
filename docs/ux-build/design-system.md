# OFI OFO console design system

Status: Phase A foundation. Source of visual truth remains `docs/mockups/ux-mockup.html`;
this file documents how that look is encoded so feature agents compose it instead of
re-inventing it.

Everything lives in `web/src`:

```
styles/           CSS token layers (primitives → semantic → shadcn/Bklit mapping)
components/ui/    shadcn primitives (generated; do not restyle per feature)
components/charts/ Bklit chart source + the three typed wrappers
components/       shared design-system components (this document)
app/              shell, top bar, command palette, auth gate, routes, /__kit
lib/              API client, query keys, SSE, formatters, theme hook
```

The dev-only **`/__kit`** route shows every component and chart in all four palettes.
Run `npm --prefix web run dev`, open `http://localhost:5173/__kit`.

---

## 1. Theme mechanics

The console has **two palette families** and **two OS appearances**, so four palettes:

| Palette | Family | Appearance |
|---|---|---|
| Violet dark | `violet` | dark (mockup look, default) |
| Violet light | `violet` | light (lavender ambient) |
| Neutral dark | `neutral` | dark (graphite, restrained near-white accent) |
| Neutral light | `neutral` | light (neutral gray, near-black accent) |

- Light/dark **follows the OS** (`prefers-color-scheme`). There is deliberately no
  light/dark switch in the app (HIG: avoid an app-specific appearance setting).
- Violet/Neutral is a user choice, stored in `localStorage` under **`ofo.theme`**.
- `web/public/theme-init.js` is a tiny classic script loaded in `<head>` before the
  app bundle. It sets `data-theme="violet|neutral"` and `data-scheme="dark|light"`
  on `<html>`, so there is no flash. Inline scripts are blocked by CSP, hence a file.
- `useTheme()` in `web/src/lib/theme.ts` exposes:

```ts
const { theme, setTheme, scheme, options } = useTheme()
// theme: "violet" | "neutral"
// setTheme(next) persists "ofo.theme" and updates <html data-theme>
// scheme: "dark" | "light" (resolved OS appearance, read-only)
// options: [{ value, label, description }] for the Appearance control
```

The Settings agent should render the Appearance control as a `SegmentedControl`
(Violet / Neutral) and call `setTheme(value)`. Do not add a light/dark control.

The dev kit forces a palette with `data-theme` + `data-scheme` and
`data-forced-scheme`; it restores the real values on unmount. This is the only
allowed theme override.

Reduced-motion, reduced-transparency and increased-contrast are handled centrally
in `styles/base.css` for every palette:

- `prefers-reduced-motion`: transitions/animations collapse to ~0 ms.
- `prefers-reduced-transparency`: glass becomes opaque and blur is removed.
- `prefers-contrast: more`: stronger hairlines, `ink-2` promoted to `ink`, ambient
  glow removed, surfaces opaque.

---

## 2. Token layers

### 2.1 Primitives — `web/src/styles/primitives.css`

Raw values per palette. **Never use these in components or features.** They exist
only so a palette can swap values without touching semantics.

Key primitives:

| Primitive | Violet dark | Violet light | Neutral dark | Neutral light |
|---|---|---|---|---|
| `--p-bg` | `#0e0b1a` | `#f5f2fb` | `#0c0d0f` | `#f4f5f7` |
| `--p-surface` | `#17142a` | `#ffffff` | `#161719` | `#ffffff` |
| `--p-surface-2` | `#201c38` | `#f0ecf9` | `#202226` | `#eceef1` |
| `--p-surface-3` | `#2a2547` | `#e4ddf3` | `#2a2c31` | `#e1e4e8` |
| `--p-ink` | `#f4f2fa` | `#17122b` | `#f3f4f6` | `#14161a` |
| `--p-ink-2` | `#b9b5cc` | `#4a4363` | `#b9bdc5` | `#4a4f57` |
| `--p-ink-3` | `#a29db8` | `#5a5272` | `#a3a8b1` | `#555b65` |
| `--p-accent` | `#8e7cff` | `#5b45e0` | `#e8eaed` | `#1f2329` |
| `--p-on-accent` | `#0e0b1a` | `#ffffff` | `#101113` | `#ffffff` |
| `--p-ok` | `#4cd07d` | `#1f8a50` | `#4cd07d` | `#1f8a50` |
| `--p-warn` | `#f2b544` | `#9a6400` | `#f2b544` | `#9a6400` |
| `--p-danger` | `#ff6b6b` | `#c62f36` | `#ff6b6b` | `#c62f36` |
| ambient 1/2/3 | `#3a2160` / `#1d2a5a` / `#5a2a6e` | lavender | neutral gray | neutral gray |

Chart primitives (`--p-chart-1…6`) are a six-hue palette (violet, cyan, pink,
amber, lavender, teal/mint). Neutral themes keep the hues but adjust lightness so
series remain distinguishable on graphite. Status and chart colours are never the
only signal: status pills include a dot **and** a word; chart legends label series
and every chart has text summary + screen-reader table.

### 2.2 Semantic tokens — `web/src/styles/semantic.css`

This is what components use. Values point at primitives.

| Group | Tokens | Use |
|---|---|---|
| Background | `--bg` | page |
| Surfaces | `--surface`, `--surface-2`, `--surface-3`, `--surface-alpha`, `--surface-inset` | cards, inset rows, hover/pressed, input wells |
| Glass | `--glass`, `--glass-strong`, `--glass-border`, `--overlay` | nav, search, popovers, sheets, toasts, scrim |
| Ambient | `--ambient-1/2/3` | body radial background |
| Lines | `--line`, `--line-2` | hairline borders, stronger control borders |
| Ink | `--ink`, `--ink-2`, `--ink-3` | primary text, secondary text, large-only/quiet text |
| Brand | `--accent`, `--accent-2`, `--accent-soft`, `--accent-line`, `--on-accent` | primary buttons, focus, selected chips |
| Status | `--ok`, `--ok-ink`, `--ok-bg`; same for `--warn`, `--danger`; `--neutral-ink`, `--neutral-bg` | status pills, alerts, chart trend |
| Charts | `--chart-1…6`, plus Bklit tokens in mapping | series, legends, ring segments |
| Radii | `--radius-sheet` 28, `--radius-card` 24, `--radius-tile` 18, `--radius-inner` 14, `--radius-input` 12, `--radius` 12 | shape |
| Spacing | `--space-1…16` | 4/8/12/16/20/24/28/32/40/48/64 px |
| Type | `--type-caption` 12.5, `--type-small` 13, `--type-body` 15, `--type-headline` 15, `--type-title` 20, `--type-large-title` 28, `--type-number` 30; weights 450/550/650/700; leading/tracking | type scale |
| Shadows | `--shadow-card`, `--shadow-popover`, `--shadow-sheet`, `--shadow-savebar` | elevation |
| Motion | `--motion-fast` 120 ms, `--motion-base` 180 ms, `--motion-slow` 280 ms, `--ease-out`, `--ease-in-out` | transitions |

Tailwind utilities are mapped from these names in `@theme inline`:
`bg-surface`, `bg-surface-2`, `bg-card`, `text-ink`, `text-ink-2`, `border-line`,
`text-brand`, `bg-brand`, `text-ok-ink`, `bg-ok-bg`, `text-caption`, `text-title`,
`text-large-title`, `text-number`, `rounded-xl/2xl/3xl` (tile/card/sheet), etc.

`web/src/lib/utils.ts` registers our custom `text-caption`, `text-small`,
`text-body`, `text-headline`, `text-title`, `text-large-title`, `text-number`
utilities with `tailwind-merge`. Without that, tailwind-merge would mistake
`text-small` for a colour and drop a combined `text-on-accent`, which broke small
primary buttons in the Neutral palettes.

> **Components must use semantic utilities or CSS variables only.** A raw hex/rgb/
> hsl/oklch value outside `styles/primitives.css` is a bug.

### 2.3 Component mapping — `web/src/styles/theme-mapping.css`

Maps semantic values onto shadcn (`--background`, `--card`, `--primary`, `--border`,
`--ring`, `--popover`, …) and Bklit (`--chart-background`, `--chart-label`,
`--chart-grid`, `--chart-tooltip-*`, `--chart-scale-*`, `--legend-*`, …).
Themes never touch these; they only swap primitives.

### 2.4 Contrast

Measured with WCAG relative luminance (surface / background):

| Palette | ink | ink-2 | ink-3 | status ink | on-accent / accent |
|---|---|---|---|---|---|
| Violet dark | 16.2 / 17.5 | 9.0 / 9.8 | 6.4 / 6.9 | 8.9–11.7 | 6.0 |
| Violet light | 18.1 / 16.4 | 9.2 / 8.3 | 7.3 / 6.5 | 7.0–7.7 | 6.2 |
| Neutral dark | 16.3 / 17.7 | 9.5 / 10.3 | 6.8 / 7.3 | 8.9–11.7 | 15.7 |
| Neutral light | 18.1 / 16.6 | 8.2 / 7.6 | 6.8 / 6.2 | 7.0–7.7 | 15.8 |

All text pairs clear 4.5:1; secondary text and status text target 7:1. `ink-3` is
documented as large/quiet text (placeholders, chevrons, keyboard hints).

---

## 3. Components

Import from **`@/components`** (barrel) in feature code. All variants are defined
with `cva`; features never pass colour classes to restyle. A `className` is for
layout only (width, margin, grid placement). If a new look is needed, request a
variant in the shared component rather than editing a feature copy.

### Button

```ts
<Button
  variant="primary" | "white" | "outline" | "ghost" | "danger" | "danger-fill"
  size="sm" | "md" | "lg" | "icon"
  loading?: boolean
  asChild?: boolean
/>
```

- **Do** put the one `primary` action trailing in a `PageHeader`.
- **Don't** use `danger-fill` outside a `ConfirmDialog`; use `danger` (outline) for
  entry points that open the confirmation.
- Every variant × size is shown in the `/__kit` Button matrix. Text contrast is
  at least 5.99:1 in all four palettes (Neutral pairs are ~15.7:1).

### Card / CardHeader

```ts
<Card padding="default" | "compact" | "none" tone="default" | "promo">
  <CardHeader title subtitle actions />
</Card>
```

- **Do** use `tone="promo"` only for the one Get set up / Remote access slot.
- **Don't** put blur or translucent glass on content cards.

### PageHeader

```ts
<PageHeader
  title subtitle
  back={{ to: "/agents", label: "Agents" }}
  leading={<IconTile … />}
  actions={<Button variant="primary">New Agent</Button>}
/>
```

- **Do** give each view exactly one prominent trailing action.
- **Don't** use an alert-style banner for page context; use the subtitle.

### StatusPill

```ts
<StatusPill tone="ok" | "warn" | "off" | "bad" dot>Online</StatusPill>
```

- **Do** always include a word that repeats the state.
- **Don't** rely on the dot/colour alone.

### Chip

```ts
<Chip appearance="solid" | "ghost" | "selected" size="sm" | "md" asChild onClick>
```

- **Do** use `selected` for filter state, `ghost` for “See all”.
- **Don't** use a Chip as a primary action.

### SegmentedControl

```ts
<SegmentedControl
  aria-label="Time range"
  options={[{ value, label, icon?, disabled? }]}
  value onValueChange
  size="sm" | "md"
  block
/>
```

Accessible `radiogroup`: arrow keys/Home/End move selection. 
- **Do** use for close alternatives (Can view / Can control, 24H/7D/30D).
- **Don't** use it for unrelated navigation; that is the top-bar pill nav.

### IconTile

```ts
<IconTile icon={Tv} tone="violet" | "cyan" | "pink" | "amber" | "neutral" | "ok" | "danger"
  size="sm" | "md" | "lg" label? />
```

- **Do** pair it with text identifying the device/agent.
- **Don't** use an icon alone as a status; pair with `StatusPill`.

### ListGroup / ListRow

```ts
<ListGroup label="Devices">
  <ListRow
    title subtitle
    leading={<IconTile … />}
    leadingControl={<Checkbox … />}   // sibling, never nested in the row target
    trailing={<StatusPill … />}        // passive meta
    actions={<Button … />}             // row actions, outside the target
    to="/devices/123" | onClick={…}
    chevron? selected? disabled? dense? separated?
    aria-expanded? aria-label?
  />
</ListGroup>
```

- **Do** keep rows scannable: name + one plain-language summary + status/usage.
- **Do** put a Checkbox in `leadingControl` and row actions in `actions`; the
  component renders them as siblings of the real link/button target, so no
  interactive element is nested inside another.
- **Don't** nest a second interactive control inside `trailing`; that slot is
  for passive text and pills only.
- `dense` tightens a checklist row inside a card; `separated={false}` removes
  the hairline for rows inside an expanded panel.

### Checkbox

```ts
<Checkbox checked={boolean | "indeterminate"} onCheckedChange aria-label? />
```

- **Do** use `"indeterminate"` for “some items in this group are selected”.
- **Don't** use a checkbox for an immediate destructive action.

### Switch

```ts
<Switch
  checked onCheckedChange
  label? description?          // label renders the full settings-row variant
  aria-label?                  // required for the bare control
  disabled? size="sm" | "default"
/>
```

- **Do** use `label` + `description` for a settings row (Remote access); use the
  bare form with `aria-label` in a compact list row (Tools) and keep a visible
  On/Off word next to it.
- **Don't** rely on the thumb position alone for a destructive state; phrase the
  consequence near the switch.
- The control uses Radix's `data-state` and semantic tokens; checked moves the
  thumb and fills the track with `--accent`.

### Tabs

```ts
<Tabs
  idBase="agent"                 // tabId()/tabPanelId() prefix
  aria-label="Agent sections"
  tabs={[{ value, label, icon?, disabled? }]}
  value onValueChange
/>
<TabPanel idBase="agent" value="access" active={tab === "access"}>…</TabPanel>
```

- **Do** use for related views of one object (agent Access / Activity / Key) and
  for client configuration choices in the connect panel.
- **Don't** use Tabs for top-level navigation; that is the pill nav.
- Underline style from the mockup. ARIA tabs pattern: one tab stop,
  ArrowLeft/Right/Up/Down and Home/End move selection and focus.

### Field / FieldGroup / Input / Textarea

```ts
<Field label hint error success optional trailing={…} {...inputProps} />
<FieldGroup label hint error optional>{control}</FieldGroup>
<Input size="md" | "sm" invalid />
<Textarea invalid />
<FileField
  label file onFileChange
  accept? chooseLabel? replaceLabel? emptyLabel? hint? error? disabled?
/>
```

- **Do** write errors as a fix, next to the field (“Run ofi-ofo setup-token for a new one.”).
- **Do** use `FileField` for every file picker (SSH private key, Requests upload,
  Advanced credential import); it shows the chosen file name and hint/error.
- **Don't** put validation only in a toast.

### CopyField / CodeBlock

```ts
<CopyField value displayValue? label? copyLabel? copyVariant? onCopied? />
<CodeBlock code label? language? copyLabel? />
copyText(value): Promise<boolean>
```

- **Do** confirm in place (“Copied”) with `aria-live`.
- **Do** use `copyVariant="primary"` for the one-time agent key.
- **Do** import `copyText` from `@/components` instead of writing a local
  clipboard helper (works with `navigator.clipboard` and the textarea fallback).
- **Don't** show a secret twice; one-time keys use a masked `CopyField`.

### Sheet

```ts
<Sheet
  open onOpenChange title description?
  steps? currentStep?
  leading="cancel" | "back" | "none" onBack?
  doneLabel? onDone? doneDisabled? doneLoading?
  leadingSlot? trailingSlot? footer? stickyFooter?
  size="sm" | "md" | "lg"
/>
<SheetActions>…</SheetActions>
```

Centered modal with `Cancel/Back · title · Done` header and thin step indicator.
The body always scrolls inside the panel.
- **Do** pass `stickyFooter` when `footer` holds the primary action (New Agent):
  the body scrolls and the button stays visible with any number of devices.
- **Do** wrap a form's submit button in `SheetActions` when the form itself owns
  the action (Add Device); it stays pinned at the bottom of the scrolling body.
- **Don't** stack a second sheet; drill in inline or navigate to a page.

### ConfirmDialog

```ts
<ConfirmDialog
  open onOpenChange title message
  confirmLabel cancelLabel? destructive? onConfirm loading? icon?
/>
```

- **Do** name the specific verb in `confirmLabel` (“Revoke”, “Remove Device”).
- **Don't** use it for common reversible actions; use `toastUndo` instead.

### Toasts — `toast`, `toastSuccess`, `toastError`, `toastInfo`, `toastUndo`

```ts
toastUndo("Access saved. The printer was removed.", { onUndo })
toastError("Couldn't add the device.", "Check the address and try again.")
```

- **Do** keep Undo and error toasts until dismissed (`duration: Infinity`).
- **Don't** toast validation that belongs beside a field.

### SaveBar

```ts
<SaveBar
  changes={3}
  message="Claude on laptop will no longer be able to print."
  onRevert onSave saving? saveLabel?
/>
```

- **Do** spell out the consequence before saving; hides at `changes = 0`.
- **Do** drop it into a normal page card: the bar is fixed above the viewport
  bottom, so it works without giving the card its own scroll area.
- **Don't** use a modal for unsaved changes; the sticky bar is the pattern.

### EmptyState

```ts
<EmptyState icon title description action secondaryAction tone compact? />
```

- **Do** always provide the next step.
- **Don't** leave a blank page with only “No data”.

### Skeletons

`Skeleton`, `SkeletonText`, `SkeletonCard`, `SkeletonList`, `SkeletonChart`,
`SkeletonPage`, `SkeletonStats`.

- **Do** preserve final layout dimensions and `aria-busy`.
- **Don't** show a spinner-only full page once the shell is ready.

### Popover

```ts
<Popover>
  <PopoverTrigger asChild><Button>…</Button></PopoverTrigger>
  <PopoverContent width="sm" | "md" | "lg">…</PopoverContent>
</Popover>
```

- **Do** use for the Requests bell and small filters.
- **Do** rely on the built-in `max-width: calc(100vw - 2rem)`; features do not
  clamp popover widths themselves.
- **Don't** put complex multi-step flows in a popover.

---

## 4. Charts (Bklit UI)

All charts are Bklit components installed via the shadcn registry
(`npx shadcn@latest add @bklit/area-chart|ring-chart|pie-chart|sparkline|line-chart|bar-chart`).
No other chart library and no hand-drawn SVG charts. Theme through chart tokens.

### ActivityAreaChart

```ts
<ActivityAreaChart
  data={[{ date: Date, calls: number, errors: number }]}
  summary?           // visible text summary; generated when omitted
  valueSuffix?       // default "/h"
  aspectRatio?       // default "1000 / 250"
  showErrors?        // dashed second series
  showTooltip?
  loading?
  ariaLabel?
/>
```

- **Do** provide the visible summary (“3,228 calls in this period · 93 errors”).
- **Don't** use it as decoration; it needs a time series and an accessible summary.
- Implementation: Bklit `AreaChart` + `Grid` + `XAxis` + `ChartTooltip`; calls are
  the ink series, errors a dashed danger series; a terminal badge labels the last
  point. The bottom margin reserves axis space so tick labels never overlap the
  zero-line/error series, and tick count adapts (3/4/5/6 across widths). A
  screen-reader table repeats every point.

### DeviceRing

```ts
<DeviceRing
  segments={[{ label: "Living room TV", value: 526, color? }]}
  total? centerLabel? trendLabel? trendDirection="up" | "down" | "flat"
  size? showLegend?
  ariaLabel?
/>
```

- **Do** label every segment with a legend chip and percent, plus the total in the center.
- **Don't** use it for a single value; use a big number or Sparkline.
- Implementation: Bklit `PieChart` in thin donut mode. Default diameter is 250 px,
  ring width ~14 px (inner radius ≈88% of outer), `cornerRadius` for rounded ends
  and a small `padAngle` between segments; `PieSlice` + `PieCenter` render the
  total, label and trend in the middle. The `ring-chart` component is also
  installed for multi-ring progress if a feature needs it.

### Sparkline

```ts
<Sparkline
  data={number[]}
  variant="area" | "line" | "bar"
  height? width? color? label
/>
```

- **Do** pass a meaningful `label` (“Calls over the last 24 hours”).
- **Don't** add axes or tooltips; device cards need a glanceable shape.

---

## 5. App shell and routing

- `app/routes.tsx` creates a **data router** (`createBrowserRouter` +
  `RouterProvider`) so `useBlocker` can guard unsaved edits on browser
  Back/Forward. Every screen is still a lazy route, and `AuthGate` wraps the
  route tree (it needs the router context for `useLocation`).
- The agent Access editor uses `useBlocker` (path changes only, so switching
  its tabs is not blocked) plus `beforeunload`, and shows the shared
  `ConfirmDialog`.
- `TopBar`: logo, glass pill nav (`Overview · Agents · Devices · Activity · Settings`),
  ⌘K search, Requests bell with badge slot, account menu (Setup guide / Settings /
  Account / Sign Out). Active nav fills with `ink` (white in dark, near-black in light).
  On narrow screens the pill nav is one horizontally scrollable row (no clipped
  items) and scrolls the selected item into view when the route changes.
- The bell defaults to a link with the pending-request count. A feature can replace it:

```tsx
const chrome = useAppChrome()
useEffect(() => chrome.setBell(<RequestsBell />), [])
useEffect(() => chrome.setBadge(pendingCount), [pendingCount])
```

- `AuthGate` calls `GET /api/setup` on boot:
  - `needsSetup` → `/setup`
  - `needsLogin` → `/signin`
  - otherwise render the app; if already authenticated while on `/signin` or `/setup`,
    restore the last dashboard route saved in `localStorage` (`ofo:last-route`).
- A 401 from any non-auth API marks `ofi-ofo:session-expired` in `sessionStorage`,
  remembers the current route, and sends the browser to `/signin`.
- Auth screens must invalidate the setup query after a successful `POST /api/setup`
  or `POST /api/login` so the gate re-evaluates:
  `queryClient.invalidateQueries({ queryKey: queryKeys.setup })`. The same applies
  after sign-out (`queryClient.clear()` is what the shell does).

### Route registration (feature agents)

Only edit `web/src/app/routes.tsx`, inside the marked block:

```tsx
{/* ROUTES: features register below */}
<Route path="/agents" element={<AgentsPage />} />
<Route path="/agents/:id" element={<AgentDetailPage />} />
```

Imports come from `@/features/<feature>/…`. Do not edit `app-shell.tsx`,
`top-bar.tsx`, providers, tokens or shared components. Query strings used by the
shell's command palette: `/agents?new=1` (open New Agent) and `/devices?add=1`
(open Add Device).

---

## 6. Data layer

From `@/lib`:

- `api` — `get/post/put/patch/delete`, same-origin cookies, JSON; `ApiError` has
  `status` and a human `message`. 401 handling is automatic.
- `queryClient`, `queryKeys` — shared React Query cache. Defaults: 20 s stale,
  5 min GC, one retry (`never` for 4xx), no mutation retries.
- `useSetupInfo()`, `useSessionInfo()`, `usePendingRequestsCount()` in `lib/queries`.
- `useEventStream()` — one shared `EventSource("/api/events")` with reference
  counting, backoff reconnect, `status`, typed `subscribe`, and cache invalidation
  for `audit`, `status`, `tunnel`, `requests`, `keys`, `hello`.
- `useEventSubscription(type, handler)` — component-scoped typed subscription.
- `useTheme()` / `setTheme()` — palette choice (see §1).
- `useToolTitles()`, `toolLabel(name, titles)`, `connectionLabel(via)` in
  `lib/tool-labels.ts` — plain-language tool names from `/api/tools` (shared
  cache with Settings) and “Remote” / “This network” for where a call came
  from. Every surface that lists Activity (Activity, device detail, agent
  detail) uses these; no raw `android_screenshot` or `cloud`/`local` in copy.
- Formatters: `relativeTime`, `formatNumber`, `formatBytes`, `formatPercent`,
  `percentChange`, `changeDirection`, `formatDate`, `formatTime`, `formatDuration`,
  `countLabel`, `pluralize`, `initials`.

---

## 7. Design lint

`npm --prefix web run lint:design` scans `web/src/features/**` and fails on:

- hex / `rgb()/rgba()/hsl()/hsla()/oklch()/oklab()/lab()/lch()/color()` literals,
- arbitrary Tailwind colour values (`bg-[#…]`, `text-[rgb(…)]`),
- inline `style={{ … }}` visual styling.

Use semantic utilities, chart CSS variables, or request a shared variant. The
script skips `node_modules`, dot directories and `dist`, and passes when
`src/features` does not exist yet.

---

## 8. Live kit

`/__kit` (development only) shows buttons, pills, chips, segmented controls, icon
tiles, fields, checkboxes, lists, copy/code, toasts, overlays, save bar, empty
states, skeletons and all three chart wrappers. The palette switcher previews all
four palettes without changing the saved theme.

Reference renders: `/tmp/opencode/kit/kit-{violet,neutral}-{dark,light}.png`,
`kit-sheet.png`, `kit-confirm.png`, `kit-toast.png`, and the shell renders
`shell-overview-dark.png`, `shell-agents-dark.png`, `built-csp-overview.png`.
