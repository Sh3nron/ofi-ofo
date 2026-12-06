# OFI OFO dashboard — UX redesign and onboarding proposal

Status: proposal, nothing implemented yet.
Scope: the web dashboard after the software is installed (first open → setup → sign-in → daily use).
Sources: Apple Human Interface Guidelines, fetched 2026-12-06 from developer.apple.com (Onboarding, Launching,
Managing accounts, Privacy, Entering data, Feedback, Alerts, Sheets, Modality, Materials, Color, Dark Mode,
Typography, Layout, Sidebars, Toolbars, Lists and tables, Text fields, Buttons, Search fields, Writing,
Accessibility, Loading, Settings, Charts, Popovers, Segmented controls, Toggles). Visual inspiration: the
"Quickit" crypto dashboard reference image.

---

## 1. The core idea

Today a person has to understand **five permission layers** (global tool switch, key tool list, key role,
home target grants, SSH grants) spread over **three screens**, two of them raw JSON. That is the real UX
problem; the visuals are secondary.

The redesign collapses all of that into one mental model:

> **An agent gets a key. You choose which devices it can use, and whether it can only look or also act.**

Everything else (tool names, target IDs, SSH grant arrays, roles) is derived from that choice by the UI.
The raw JSON editors stay available under *Settings › Advanced* for power users.

New vocabulary (HIG Writing: "choose words that are easily understood… avoiding jargon"):

| Today | New |
|---|---|
| Agent key / API key | **Agent** (each agent has one key) |
| Role: viewer / operator | **Can view** / **Can control** |
| Tools allowlist + home grants + SSH grants | **Access** |
| Targets, ADB devices, HA, desktops, SSH servers | **Devices** |
| Workspace requests | **Requests** |
| Audit | **Activity** |
| Tunnel / OpenTunnel | **Remote access** |
| Bind address `0.0.0.0` | "Who can open this dashboard: *This computer only* / *Any device on my network*" |

---

## 2. Visual direction (Quickit, filtered through the HIG)

What we keep from the reference: deep violet ambient background, large rounded cards, a floating pill
nav with a filled selected item, pill-shaped filter chips, big confident numbers, a ring chart, an
area chart with a segmented time range, and a promo card slot.

What the HIG makes us change:

- **Glass only on the control layer.** HIG Materials: "Don't use Liquid Glass in the content layer… use
  it for controls and navigation." So the top nav, search field, account button, and sheets get the
  translucent blurred material; content cards use a near-opaque surface (a "thick" standard material:
  `surface @ 92%` + subtle border), not see-through glass. `prefers-reduced-transparency` → fully opaque.
- **No thin type.** Quickit sets prices in a light weight. HIG Typography: "avoid Ultralight, Thin, and
  Light font weights." Big numbers use 600–700 with tabular figures.
- **Contrast.** HIG Dark Mode: minimum 4.5:1, "strive for 7:1, especially in small text." Quickit's grey
  captions on violet fail this; secondary text is raised to ~`#B9B5CC` on `#17142A`.
- **Color never carries meaning alone.** HIG Color/Charts: status uses an icon + word + color
  (● Online, ▲ Warning, ✕ Offline); ring segments carry text labels, like Quickit's "Bitcoin 33%" chips.
- **One accent.** Today: teal logo, blue accent, purple background. New: a single violet accent
  (`#8E7CFF` dark / `#5B45E0` light), brand mark recolored to match. Green/amber/red only for status.
- **Respect the system appearance.** HIG Dark Mode: "Avoid offering an app-specific appearance setting."
  Dark is the designed hero look; light mode stays, follows the OS, same layout with a lavender ambient.
- **System font.** CSP forbids webfonts anyway; `-apple-system, "SF Pro", system-ui` matches the HIG.
- **One prominent button per view**, on the trailing side (HIG Toolbars: "Only specify one primary action,
  and put it on the trailing side").

### Tokens (dark)

```
--bg            #0E0B1A   ambient radial: #3A2160 (top-left), #1D2A5A (bottom-right), #5A2A6E (edge glow)
--surface       #17142A @ 92%      card, radius 24
--surface-2     #201C38            inset rows, chips
--surface-3     #2A2547            hover / pressed
--glass         rgba(28,24,48,.62) + blur(24px) saturate(140%)   nav, search, sheets
--line          rgba(255,255,255,.08)
--ink           #F4F2FA   --ink-2 #B9B5CC   --ink-3 #8D88A6 (large text only)
--accent        #8E7CFF   --on-accent #0E0B1A
--ok #4CD07D  --warn #F2B544  --danger #FF6B6B
radius: card 24, inner tile 18, control 999 (pills), input 12, sheet 28
type:   Large title 28/700 · Title 20/650 · Headline 15/650 · Body 15/450 · Caption 12.5/500 · Numbers tabular-nums
```

---

## 3. Information architecture

Top nav pill (5 items, HIG Tab bars: "use single words", keep them always visible):

**Overview · Agents · Devices · Activity · Settings**

Trailing toolbar: **Search** (⌘K, searches agents, devices, tools and commands) · **Requests bell**
(badge count) · **Account** menu.

Moves:

- Home grants + SSH grants → inside each **Agent › Access** (and mirrored as **Device › Agents with access**).
- Remote desktops, SSH servers → **Devices** (they are devices).
- Workspace requests → **Requests** (bell popover + full list), live via SSE, not buried in Settings.
- Global tool switches → **Settings › Tools** (rarely changed, HIG Settings: "Put general, infrequently
  changed settings in your custom settings area").
- Tunnel → **Settings › Remote access**, with a status card on Overview.
- Settings becomes panes: **General · Remote access · Tools · Account · Advanced**.

---

## 4. The flows

### 4.1 First time the page is opened (unclaimed gateway)

HIG Launching: "Launch instantly… Downplay the launch experience." No splash, no carousel.
HIG Entering data: "Get information from the system whenever possible."

```
┌──────────────────────────────────────────────┐
│            [logo]  OFI OFO                    │
│   Set up your gateway                         │
│   Create the owner account. It's the only     │
│   account that can open this dashboard.       │
│                                               │
│   ✓ This computer is verified   (loopback)    │
│     — or —                                    │
│   Setup code  [______________]  [Paste]       │
│   Find it in the gateway's log, or run:       │
│   ┌ ofi-ofo setup-token ─────────── [Copy] ┐  │
│                                               │
│   Username   [admin_________]                 │
│   Password   [••••••••••••] [show]            │
│   ✓ 10+ characters                            │
│                                               │
│                  [ Create Account ]           │
└──────────────────────────────────────────────┘
```

- On the gateway machine the token is fetched and **hidden** (one less field); on the LAN the field shows
  with the exact command to get the code and a Paste button (HIG: "let people provide data by… pasting").
- Live validation under each field, no "confirm password" field (show/hide toggle instead).
  "Create Account" is disabled until valid (HIG Entering data).
- Errors inline next to the field, written as a fix: "That code has expired. Run `ofi-ofo setup-token`
  for a new one." (HIG Writing: "be clear about what someone can do to fix it").

### 4.2 Right after setup — onboarding

HIG Onboarding: "fast, fun, and optional", "Teach through interactivity", "Consider… context-specific
tips instead of a single onboarding flow", "Postpone nonessential setup".

So: **no tutorial**. The person lands on Overview, and the Quickit "Become a Pro Trader" card slot
becomes the **Get set up** card. Each step *does the real task* in place:

```
┌ Get set up ─────────────── 1 of 3 ┐
│ ● Add a device          [Add…]    │   opens Add Device sheet
│ ○ Create an agent       [Create…] │   opens New Agent sheet
│ ○ Connect your agent              │   waits for first real call
│                                    │
│ [ Add a Device ]                   │   one prominent button = next step
│  Skip for now                      │
└────────────────────────────────────┘
```

- Progress persists server-side; steps tick themselves when the underlying thing happens (a device
  appears, a key is created, the first `/mcp` call from that key shows up on the SSE `audit` stream).
- Finishing shows a one-line confirmation in the card ("You're all set. Your agent made its first call
  2 s ago."), then the slot turns into the **Remote access** card.
- Skip hides it permanently; **Account › Setup guide** brings it back (HIG: "don't present it again…
  make sure it's easy for people to find").
- Empty states elsewhere carry the same next step (HIG Writing: "Provide clear next steps on any blank
  screens"): Agents empty → "No agents yet. Agents use a key to reach your devices. [New Agent]".
- Remote access (exposing the gateway to the internet) is the one real "permission". Per HIG Privacy
  ("request permission only when your app clearly needs access"), it is **not** in onboarding; it is asked
  when someone first turns Remote access on, with a plain explanation of what becomes public.

### 4.3 Signing in (returning user)

HIG Managing accounts: "Always identify the authentication method you offer"; HIG Launching: "Restore
the previous state".

- Button reads **Sign In with Password** (and **Sign In with Passkey** if we add WebAuthn later, which
  the HIG recommends over passwords).
- Session expired → inline note above the form ("You were signed out after 7 days. Sign in to continue."),
  not an alert.
- After sign-in, return to the **last screen and filters** (stored in `localStorage`), not always Overview.
- Pending items are a **badge on the bell**, never an alert at launch (HIG Alerts: "Avoid showing an alert
  when your app starts").
- Rate limit message says when they can try again ("Too many attempts. Try again in 40 seconds.").

### 4.4 Adding a key — "New Agent"

One sheet, three short steps, single path, no nested sheets (HIG Sheets: "Display only one sheet at a
time"; Modality: "keep modal tasks simple, short… provide a single path").
**Safe defaults**: Can view, no devices (today it's Operator + All tools).

```
Step 1 · Name                       Step 2 · Access                        Step 3 · Connect
┌──────────────────────────┐  ┌──────────────────────────────────┐  ┌──────────────────────────────────┐
│ Cancel   New Agent  Next │  │ Back      Access         Create  │  │            Agent Ready      Done │
│                          │  │ What can it do?                  │  │ Copy this key now. You won't see │
│ Name [Claude on laptop ] │  │ (Can view)(Can control)          │  │ it again.                        │
│                          │  │                                  │  │ ofo_k7f…●●●●●●●●●●     [Copy]    │
│ Suggestions:             │  │ Devices          [All] [None]    │  │                                  │
│ Claude · ChatGPT · Home  │  │ ☑ Living room TV   Android  ▸    │  │ Connect from  (This network)(Internet)
│ Assistant · Script       │  │ ☑ Office printer   Printer       │  │ [Claude Desktop][Cursor][curl][Other]
│                          │  │ ☐ NAS              Files    ▸    │  │ { "mcpServers": { "ofi-ofo": {   │
│                          │  │ ☐ dev-box          SSH      ▸    │  │   "url": "http://10.0.0.4:7300/mcp",
│                          │  │                                  │  │   "headers": {"Authorization":…} │
│                          │  │ ▸ Fine-tune tools (advanced)     │  │ }}}                   [Copy all] │
│                          │  │                                  │  │                                  │
│                          │  │ Summary: Can view 2 devices,     │  │ ◌ Waiting for the first request… │
│                          │  │ 9 tools.                         │  │   → ● Connected · 2 s ago        │
└──────────────────────────┘  └──────────────────────────────────┘  └──────────────────────────────────┘
```

- **Step 2 is the permission model.** Can view / Can control is a segmented control (HIG: noun labels,
  closely related choices). Devices are a grouped list with checkboxes; `▸` drills into a device for
  per-item choices (which apps on an Android device, which SSH actions, which HA entities), shown inline
  rather than as a second sheet.
  The UI writes the key's `role`, its `tools` list, the home `grants`, and the SSH `grants` in one save.
- The 55-tool checklist moves under **Fine-tune tools (advanced)**, grouped by device type, with plain
  descriptions instead of `homeassistant_call_service`.
- A live **summary sentence** reflects the choices, so nobody has to understand tools.
- **Step 3** combines the one-time token with a ready-to-paste config that already includes the URL and
  auth header, a segmented control between LAN and public URL (public disabled with "Turn on Remote
  access" link if off), and a live **connection test** that turns green on the first call.
- Dismissing step 3 before copying asks once: "Close without copying the key? You'll need to create a new
  one." [Cancel] [Close] (HIG Modality: "help people avoid data loss by getting confirmation"). Esc works;
  it no longer just shows a warning toast and refuses to close.

### 4.5 Managing things

**Agents list** — rows, not a table (HIG Lists: succinct rows, scannable):

```
Agents                                        [Search] [ New Agent ]
(Active 3)(Revoked 1)
┌───────────────────────────────────────────────────────────────┐
│ ◉ Claude on laptop   Can control · 4 devices   Used 2 min ago ›│
│ ◉ Home Assistant     Can view · 1 device       Used yesterday ›│
│ ◉ Nightly script     Can control · NAS         Never used    ›│
└───────────────────────────────────────────────────────────────┘
```

**Agent detail** (full page, not a modal — HIG Sheets: "For complex or prolonged user flows, consider
alternatives to sheets"):

- Header: name (inline rename), status, created, last used, key prefix `ofo_k7f…`.
- **Access** — the same editor as step 2. Changes show a sticky bar "3 changes · [Revert] [Save Changes]".
  Before save, consequences are spelled out inline ("Claude on laptop will no longer be able to print.").
- **Activity** — this agent's calls (the Activity screen pre-filtered), with a small area chart.
- **Key** — Connect instructions again (without the secret), **Replace Key…** (rotate), **Revoke Key…**.

**Destructive vs. reversible** (HIG Alerts: "Avoid displaying alerts for common, undoable actions"; use one
for "an uncommon destructive action that they can't undo"):

| Action | Treatment |
|---|---|
| Revoke key | Alert: "Revoke 'Claude on laptop'? Apps using this key stop working immediately." [Cancel] [Revoke] |
| Restore revoked key | No alert. Toast with **Undo**. |
| Delete revoked key permanently | Alert, destructive. (New: hard delete, so revoked keys don't pile up.) |
| Remove device | Alert that names affected agents: "2 agents lose access." |
| Turn a tool off globally | No alert; toast with Undo; inline note listing agents affected. |
| Stop Remote access | Alert: "Stop Remote access? Agents using the public URL will disconnect." |
| Change dashboard address/port | Alert with the new address to bookmark, since it can lock you out. |

**Devices** — the Quickit "Top Trading Assets" cards become device cards: icon, name, type, status pill,
a 24-h activity sparkline, and "Used by 2 agents". One **Add Device** button opens a sheet that starts
with *what* you're adding (Android · Home Assistant · Printer · NAS · Computer (SSH) · Remote desktop · Wake-on-LAN),
then one short form per type. Android hides "add vs. pair": the sheet asks "Is wireless debugging pairing
showing a code?" and shows only the relevant fields; network scan results appear at the top as suggestions.
Device detail has **Agents with access** (reverse of the agent editor) and per-device options such as the
Android app allowlist as a searchable checklist of installed apps instead of a textarea.

**Requests** — bell popover listing pending workspace file requests with Approve/Deny inline, live via
SSE, plus a full list page. A requests count also appears on Overview.

**Activity** — filters apply immediately as chips (Agent, Device, Result, Time range), no "Apply" button
(HIG Search: "start search immediately"); date range uses the existing `since` API; Export CSV; infinite
scroll beyond 500.

**Settings** panes:
- **General** — gateway name, who can open the dashboard (radio, plain words), log detail.
- **Remote access** — one switch (replaces checkbox + Start/Stop/Restart duplication), status, public URL,
  Restart in a More menu.
- **Tools** — global switches grouped by device type, with "used by N agents".
- **Account** — change password (states that other sessions sign out), active sessions with
  **Sign Out Other Sessions**, Setup guide.
- **Advanced** — the raw Home and SSH JSON editors, SSH credential import, for power users.

### 4.6 Overview (the Quickit layout, mapped)

```
┌ [logo] OFI OFO  (Overview)(Agents)(Devices)(Activity)(Settings)   [⌕ Search…  ⌘K]  🔔2  (◐) ┐
│ ┌ Devices ─────────── (All types ▾)(24H ▾)(See all →) ┐ ┌ Activity by device ───────────→ ┐ │
│ │ [TV ● Online  ⌇⌇⌇  142 calls]  [Printer ● …] [NAS ▲] │ │   Other 9%   ◯ 1,284 calls  TV 41%│ │
│ └──────────────────────────────────────────────────────┘ │   NAS 22%      today ▲12%  HA 28% │ │
│ ┌ Get set up / Remote access ┐ ┌ Agent activity ─── (Calls ▾) (24H)(7D)(30D)(All) ─────────┐ │
│ │ (setup checklist or        │ │ area chart of calls over time, errors as a second series   │ │
│ │  tunnel status + URL)      │ │                                                            │ │
│ └────────────────────────────┘ └────────────────────────────────────────────────────────────┘ │
│ [Claude on laptop · 2 min ago] [Home Assistant · 1 d] [Nightly script · never] [See all agents →]│
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

Charts follow HIG Charts: a summary title ("1,284 calls today, 12% more than yesterday"), labeled
segments, accessible text equivalents, and no interaction needed to read the key number.

---

## 5. Accessibility and motion

- Every control reachable by keyboard; visible focus ring in the accent color; ⌘K search, ⌘, settings.
- Status by icon + text + color; charts have text summaries and a table fallback.
- `prefers-reduced-motion`: crossfades instead of slides; `prefers-contrast: more`: opaque surfaces,
  solid borders, `--ink-3` disabled.
- Errors next to fields, not only in toasts; toasts never auto-dismiss when they hold an Undo or an error
  (HIG Accessibility: "Minimize use of time-boxed interface elements").

---

## 6. Backend changes this needs

| Change | Why |
|---|---|
| `PUT /api/agents/:id/access` (or a client-side compose of `PATCH /api/keys`, `PUT /api/home`, `PUT /api/ssh` with revisions) | One save for the unified access model. A server endpoint is safer (atomic). |
| Hard delete for revoked keys | Revoked keys currently stay forever. |
| `keyId` on SSE `audit` events (if not already) | Live "first request" check in New Agent and the setup card. |
| Onboarding state in settings (`onboarding: {dismissed, steps}`) | Persist the setup card. |
| Sessions list + sign out others | Account pane. |
| Calls-per-bucket aggregate for charts | Overview and agent charts without pulling 500 rows. |
| Installed-app list for Android allowlist | Checklist instead of a textarea. |
| (Later) WebAuthn passkeys | HIG recommends passkeys over passwords. |

Frontend stays vanilla HTML/JS/CSS (no build step, CSP-safe).

---

## 7. Suggested delivery order

1. Tokens, shell, nav, Overview restyle (visual pass, no behavior change).
2. Setup screen + Get set up card + empty states.
3. New Agent sheet with the unified Access editor + connection test (biggest UX win).
4. Agent detail, revoke/restore/delete, Undo toasts.
5. Devices restructure + Add Device sheet + Requests bell.
6. Settings panes, Activity filters, Advanced JSON move.
