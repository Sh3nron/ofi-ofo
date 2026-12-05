# `browser_control` and `browser_read_shared_tab`

Drive tabs in the workstation user's real Chrome-family browser through the
official upstream [Anomaly/OpenCode browse](https://github.com/anomalyco/browse)
extension + relay, mediated by a small OFI OFO workstation companion. A cloud
client reaches the gateway over the tunneled MCP listener with an operator
key; the gateway resolves a `browser` target grant; the companion on the
workstation (loopback HTTP, or TLS when bound off-host) speaks to upstream
`browse mcp`; upstream talks to its relay and the browser extension in the
user's real Chrome profile.

- `browser_read_shared_tab` (read effect) lists shared tabs, snapshots one,
  and can return one screenshot. A `viewer` key can use only this tool.
- `browser_control` (write effect) opens/navigates managed tabs and performs
  bounded ref actions plus user handoff and close.

Nothing here installs browse, starts a relay, or touches a browser by itself.
Installation, pairing and relay startup are operator steps (below). The
companion only spawns `browse mcp` locally and refuses to auto-start a relay
(`OPENCODE_BROWSER_AUTOSTART=false`).

## What works, what does not (parity)

Upstream's Rust relay exposes 26 plain MCP tools when
`OPENCODE_BROWSER_TOOLS=plain` is set (verified against the installed
`browse` 0.3.1 binary with an isolated `HOME`/port and `tools/list` only —
no relay, browser or pairing was started). This feature uses ten of them
through the companion, with the gateway/companion contract in between:

| OFI OFO action | Upstream plain tool | Companion sends |
| --- | --- | --- |
| `list` | `tabs` (`action:"list"`) | — |
| `snapshot` | `snapshot` | `tab`, `timeout:10000` |
| `screenshot` | `screenshot` | `tab`, `format:"jpeg"`, `quality:60` |
| `open` | `navigate` (no `tab`) | `url`, `allowedOrigins`, `group:"ofi-ofo"`, `keepOpen:true`, `waitUntil:"domcontentloaded"`, `timeout:30000` |
| `navigate` | `navigate` | `tab`, `url`, `waitUntil`, `timeout` |
| `click` / `hover` | `click` / `hover` | `tab`, `ref`, `timeout:10000` |
| `fill` | `fill` | `tab`, `ref`, `value`, `timeout:10000` |
| `select` | `select` | `tab`, `ref`, `values:<value>`, `timeout:10000` |
| `press` | `press` | `tab`, `key`, optional `ref`, `timeout:10000` |
| `scroll` | `scroll` | `tab`, optional `ref`, optional `deltaY`, `timeout:10000` |
| `handoff` | `handoff` | `tab`, `message`, `timeoutSeconds:90` |
| `close` | `tabs` (`action:"close"`) | `tab` |

Deliberately **not** exposed or called, even though upstream supports them:
`execute` and `eval` (no raw code/JavaScript from callers, ever), `network`
and `console` capture, `recording`, `settings`, `upload`, `dialog`,
`wait_for`, `drag`, `type` (key-by-key typing; `fill`/`press` cover the
bounded cases), `pdf`, `emulate`, `webmcp`, `demonstrate`,
`screenshot_diff`, selector/x-y/`force` targeting (refs only), navigate
back/forward/reload, and tab group/idle cleanup. Also never: cookies, raw
CDP, downloads, browser-internal (`chrome://`, extension, Web Store),
`file:`, `data:` or `about:` URLs as targets.

Honest gaps versus upstream:

- **One action per call.** Upstream agents keep dependent steps in one
  `execute`; here every mutation ends the snapshot generation, so callers
  re-snapshot between steps. Transient UI that needs type-then-immediately-
  click in one breath may need a snapshot in between (usually fine).
- **`type` is missing.** Search boxes that only react to real keystrokes
  can use `fill`, or `press` for keys; per-character typing with delays is
  not offered.
- **Handoff waits at most 90 s** (upstream default is 600 s) so it fits the
  gateway's per-tool deadline. Complex logins may need a second handoff.
- **Screenshots are viewport JPEGs** scaled to the gateway's 160 KiB image
  limit; large monitors may exceed it and fail as `too_large`. No labels,
  clips, element or full-page captures.
- **Fill protection is label-based.** The companion refuses to fill when the
  snapshot line for the ref looks like a password, one-time-code or payment
  field. Accessible labels can lie or be missing, so this is a guardrail,
  not a guarantee — check snapshot labels before filling anything sensitive.
- **Snapshot scoping is upstream's.** Snapshots auto-scope to `<main>`/open
  dialogs and note what was left out; iframe content is included with refs,
  but leases bind to the top-level origin only.
- **Chrome extension path.** The design targets the extension driver
  (lent-tab semantics come from `tabs` list `lent:true`). Upstream's Firefox
  WebDriver BiDi driver (beta) speaks the same plain tools, but lent-tab and
  grouping behaviour there is upstream's and was not exercised here.

## Install and configure upstream browse (manual, no auto-install)

OFI OFO does not need OpenCode on the workstation. `browse install` can run
with `--agent none` so it only installs the binary, extension pairing and
relay — no agent MCP entries are written. Current stable upstream is
`@opencode/browse` 0.3.1 (`npx @opencode/browse install`, or the install
script from the upstream README).

1. Install browse on the workstation and add its browser extension to the
   Chrome profile you will dedicate to this (the Chrome Web Store build the
   installer opens, then pair: `browse pair`, or the one-time code from
   `browse install --remote` if the browser is on another computer).
2. **Use a dedicated relay for OFI OFO.** The extension pairs with one
   relay, so point a separate Chrome profile (recommended) or the whole
   profile at an OFI-only relay instead of sharing your everyday agent
   relay:
   - `OPENCODE_BROWSER_HOME=<some-ofi-owned-dir>` — isolated browse state.
   - `OPENCODE_BROWSER_PORT=<pinned-port>` — e.g. `20001`. Pinning avoids
     registry fallback surprises.
   - Pair the extension with *that* relay (its pairing token lives under
     the dedicated home).
   - If you load the extension unpacked from a folder outside browse's own
     cache (as in the smoke test below), the relay rejects its origin until
     you allowlist it: set
     `OPENCODE_BROWSER_EXTENSION_ORIGINS=chrome-extension://<extension-id>`
     in the dedicated relay's environment (the id is shown by
     `chrome://extensions` or the extension service-worker URL). The store
     build needs no such entry.
3. Start the dedicated relay yourself, with the plain surface forced:

   ```sh
   OPENCODE_BROWSER_HOME=~/.config/ofi-browse \
   OPENCODE_BROWSER_PORT=20001 \
   OPENCODE_BROWSER_TOOLS=plain \
   browse serve
   ```

   Leave it running. The companion sets `OPENCODE_BROWSER_TOOLS=plain` for
   its own `browse mcp` subprocess as well; without `plain`, a
   non-OpenCode client name would otherwise be offered only
   `execute`/`status`/`tabs` by the relay.
4. Lend tabs by clicking the browse toolbar button on a tab in that
   profile. That is the only way a pre-existing user tab becomes operable;
   the companion never adopts tabs the user has not lent, and taking a tab
   back (toolbar button again) revokes it immediately.

Upstream protections stay on: the companion strips every
`OPENCODE_BROWSER_ALLOW_*` security switch from the subprocess environment,
never sets `keepVisible`, and keeps the extension's own settings (window,
grouping, idle close, human input) under the operator's control in the
extension options page. Managed tabs are opened in the background (upstream
default) and are never raised to the foreground by this feature. The
companion also disables upstream update checks in its subprocess
(`OPENCODE_BROWSER_UPDATE_CHECK=0`); update browse deliberately, then
restart the dedicated relay.

## Run the companion

The companion is `companion/browser.mjs` (Node ≥ 22, no dependencies):

```sh
OFIOFO_BROWSER_TOKEN='<32+ random chars>' \
OPENCODE_BROWSER_HOME=~/.config/ofi-browse \
OPENCODE_BROWSER_PORT=20001 \
node companion/browser.mjs
# listens on http://127.0.0.1:7431 by default
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `OFIOFO_BROWSER_TOKEN` | *(required)* | Shared bearer token; the gateway resolves its name from the browser target's `tokenEnv` (fallback `OFIOFO_COMPANION_BROWSER_TOKEN`). |
| `OFIOFO_BROWSER_HOST` / `--host` | `127.0.0.1` | Bind address. Loopback only unless TLS is configured. |
| `OFIOFO_BROWSER_PORT` / `--port` | `7431` | Companion listen port. |
| `OFIOFO_BROWSER_TLS_CERT` / `OFIOFO_BROWSER_TLS_KEY` (`--tls-cert/-key`) | — | Required together for any non-loopback bind; the companion refuses to start off-host without them. |
| `OFIOFO_BROWSE_BIN` / `--browse-bin` | `browse` | Upstream executable (PATH lookup, no shell). |
| `OFIOFO_BROWSE_MCP_ARGS_JSON` / `--browse-arg` | `["mcp"]` | Args for the upstream executable. |
| `OFIOFO_BROWSE_RELAY_PORT` / `--browse-relay-port` | `OPENCODE_BROWSER_PORT` | Relay port passed to the `browse mcp` subprocess environment. |
| `OFIOFO_BROWSE_TIMEOUT_MS` | `35000` | Upstream call timeout for ordinary actions. |
| `OPENCODE_BROWSER_HOME` | inherited | Dedicated browse state (see above). |

`GET /healthz` returns `{ok:true}` for operator checks. Everything else is
`POST /v1/browser` with the bearer token; requests carrying a browser
`Origin` header are refused, which blocks web-page/DNS-rebinding calls to a
loopback bind.

## Configure the gateway target

```json
{
  "targets": [
    {
      "id": "workstation_chrome",
      "name": "Workstation Chrome",
      "room": "Office",
      "kind": "browser",
      "endpoint": "http://127.0.0.1:7431",
      "tokenEnv": "OFIOFO_BROWSER_TOKEN",
      "origins": ["https://example.com", "https://app.example.com"]
    }
  ],
  "grants": [
    { "keyId": "key_viewer", "tool": "home_list_devices", "targets": ["workstation_chrome"] },
    { "keyId": "key_viewer", "tool": "browser_read_shared_tab", "targets": ["workstation_chrome"] },
    { "keyId": "key_operator", "tool": "home_list_devices", "targets": ["workstation_chrome"] },
    { "keyId": "key_operator", "tool": "browser_read_shared_tab", "targets": ["workstation_chrome"] },
    { "keyId": "key_operator", "tool": "browser_control", "targets": ["workstation_chrome"] }
  ]
}
```

Notes:

- Off-host endpoints must be HTTPS (the config validator already enforces
  this); loopback may be HTTP.
- `tokenEnv` names the gateway environment variable holding the companion
  token. As shipped, the config validator only accepts
  `OFIOFO_COMPANION_*` names — use `OFIOFO_COMPANION_BROWSER_TOKEN` on the
  gateway (the companion accepts that name too) until the validator is
  widened to also accept `OFIOFO_BROWSER_TOKEN`.
- The gateway binary must be given that variable (same value as the
  companion's token). It is never returned by any tool.
- A `viewer` key can only ever call the read tool (gateway policy blocks
  write effects for viewers regardless of grants); an `operator` key still
  needs the explicit `browser_control` grant above.
- Wiring (integrator, shared files this feature does not own): import
  `tools` from `src/home/browser.ts` in `src/tools/index.ts`, and set
  `home.principal` from the caller in `src/tools/execute.ts` so leases are
  per-key. Until `principal` is wired, the gateway sends a shared
  `ofi-gateway` principal — grants still gate access, but lease exclusivity
  is then gateway-wide rather than per-key.

## Tool contracts

### `browser_read_shared_tab`

Inputs: `targetId` (required), `action` (`list` default, `snapshot`,
`screenshot`), `handle` (required for snapshot/screenshot, from `list` or an
`open` result).

- `list` returns `{targetId, action:"list", tabs:[{handle, kind, origin,
  url, title, leased}]}`. `kind` is `lent` (user-shared) or `managed`
  (created by `browser_control open`; only the creating principal sees its
  own). URLs are origin+path only — query and fragment are stripped.
- `snapshot` returns `{..., handle, origin, url, title, snapshotId,
  snapshot}` where `snapshot` is upstream's bounded outline with refs like
  `[ref=e12]`. Pass each ref back with its `snapshotId`.
- `screenshot` returns `{..., handle, origin, image}` with `image` in the
  usual bounded PNG/JPEG envelope (≤160 KiB).

### `browser_control`

Inputs: `targetId`, `action`, plus per-action fields; anything else is
rejected. `handle` is required for everything except `open`; `ref` +
`snapshotId` come from the latest snapshot for that handle.

| Action | Required | Optional / notes |
| --- | --- | --- |
| `open` | `url` | New managed background tab on an allowlisted origin. |
| `navigate` | `handle`, `url` | Moves a managed/lent tab; may start from a disallowed page to recover, destination must be allowlisted. |
| `click`, `hover` | `handle`, `ref`, `snapshotId` | `snapshotId` is mandatory with any `ref` (also `fill`/`select`, and `press`/`scroll` when they carry a `ref`); there is no implicit-latest fallback — `press`/`scroll` without a `ref` need no snapshot. |
| `fill` | `handle`, `ref`, `value` | Password/OTP/payment-looking fields refused. |
| `select` | `handle`, `ref`, `value` | Option value or label. |
| `press` | `handle`, `key` | `ref` optional (focuses first); keys like `Enter`, `Tab`, `Control+A`. |
| `scroll` | `handle` + (`ref` or `deltaY`) | `deltaY` −10000…10000. |
| `handoff` | `handle`, `message` | Waits ≤90 s for the workstation user (login, 2FA, payment confirmation, CAPTCHA). The lease stays with the caller; page state may change — re-snapshot after. |
| `close` | `handle` | Managed tab closes; lent tab is released back to the user (stays open in Chrome). |

Successful mutations return `{status:"accepted", targetId, action, handle,
origin, url, title, snapshotId}` (plus `handoff:"completed"` for handoffs,
`closed:true` for close). After any mutation the snapshot generation
advances: take a fresh snapshot before the next ref action.

## Lease, origin and failure semantics

- **Grants first.** The gateway only resolves targets granted to the caller
  for that tool; unknown, ungranted or wrong-kind targets fail as
  `unavailable` without contacting the companion.
- **Tabs.** Only user-lent tabs and companion-created managed tabs exist
  as handles. Handles are opaque companion-issued ids; upstream tab ids are
  never exposed to callers and never accepted from them.
- **Mutually exclusive leases.** A managed tab belongs to its creating
  principal. A lent tab is leased to the first principal that mutates it;
  other principals can still read (snapshot/screenshot) a lent tab but
  mutations fail as `unavailable` until the holder closes/releases it or
  the user takes the tab back. The user can always reclaim any tab with the
  toolbar button; the next call then fails closed as stale.
- **Origin binding.** Handles are bound to the tab's current origin. The
  gateway checks requested URLs against the target allowlist before
  sending; the companion rechecks the tab's origin before and after every
  action, and passes the same allowlist to upstream `navigate` for managed
  tabs (upstream refuses/blank-pages disallowed top-level navigations).
  Cross-origin redirects to a non-allowlisted origin fail closed
  (`unsupported`) and never widen scope; a redirect between two
  allowlisted origins rebinds the lease to the new origin and invalidates
  refs, so the next step needs a fresh snapshot. `navigate` to an
  allowlisted URL is the one action allowed to start from a disallowed
  page (recovery).
- **Stale refs fail closed.** `snapshotId` is required on every ref action.
  A `snapshotId` that is not the handle's latest generation, a ref absent
  from the latest snapshot, a page that moved, or an upstream stale-ref
  error all abort before/without acting. Public results are also bounded
  by encoded size: snapshot text is truncated (largest fitting prefix) so
  the whole JSON result stays ≤224 KiB even under worst-case escaping,
  comfortably below the gateway's 256 KiB result limit.
- **Close during handoff.** A handoff holds the tab's lease while waiting
  for the user (≤90 s). Other actions fail fast instead of queueing behind
  it, but `close` bypasses the wait and closes/releases upstream directly
  (upstream ends the handoff as closed/cancelled).
- **No automatic retries of mutations.** Each mutating action is one
  upstream call. Timeouts and transport failures on mutations are reported
  as ambiguous ("may or may not have happened; do not retry automatically")
  — re-snapshot to see the actual state before deciding. Read calls
  (list/snapshot/screenshot, and upstream's own pre-execution reconnect in
  its `execute` handler — not used here) may restart a dead `browse mcp`
  child once.
- **No sensitive automation.** There is no support for auto-filling login,
  OTP, passkey or payment flows: fill refuses such-looking fields, and
  `handoff` exists precisely so the human does those steps. Never widen a
  target's `origins` because a page asked.

Error codes surfaced to MCP callers: `invalid` (bad input, nothing sent),
`unsupported` (origin outside allowlist, refused sensitive fill),
`unavailable` (no grant/target, companion auth refused, stale handle/ref,
lease held by another principal), `offline` (companion/upstream
unreachable), `timeout`, `too_large` (oversized screenshot/response).

## Verification

Automated tests (`src/home/browser.test.ts`) cover the gateway contract
with a fake companion fetch (scope, schema, token/principal transmission,
error mapping, bounds) and a loopback integration test: the real gateway
tools talk HTTP to the real companion process, which spawns a fake
plain-tools `browse mcp` (NDJSON JSON-RPC, file-backed state). It exercises
lent-tab listing with unrelated/internal tabs hidden, viewer reads, lease
exclusivity, password-fill refusal, stale snapshot/ref rejection,
exactly-once mutation on upstream error, managed open/act/close,
wrong-origin open (rejected pre-dispatch), redirect-out-of-scope on open
and after click (fail closed, tab cleaned or recoverable), handoff
continued/timeout, screenshot, user revoke, wrong token (401), and
browser-`Origin` request refusal (403) — plus an assertion that the
companion never calls upstream `execute`/`eval`/network/settings/etc.

Protocol shapes were verified against upstream source at
`anomalyco/browse@2930b949c2df0fee12ee99cbdb4c8d3552cf8c4f` (Rust relay
plain tools in `rust/crates/browse-page/src/schemas.rs`,
`browse-relay/src/tools.rs` (`tabs`/`handoff`/`status`),
`browse-core` `TabOptions`/`TabInfo`; surface selection in
`browse-relay/src/surface.rs`) and against the installed `browse` 0.3.1
binary's `tools/list` in an isolated home with a pinned unused port and
relay autostart disabled. Only fake/isolated acceptance was run — no real
browser profile was started or modified.

Also verified live in a disposable smoke run (2026-12-05): the published
`browse-extension-0.3.1.zip` release package loaded unpacked into a
Playwright persistent-context Chromium (headless=new, disposable profile —
no user profile touched), a dedicated relay on pinned port 19997 with
isolated `OPENCODE_BROWSER_HOME` (the extension origin allowlisted via
`OPENCODE_BROWSER_EXTENSION_ORIGINS`, as above), pairing by `browse pair`
code redeemed on the extension welcome page, then through the real
companion: `open` of a local fixture tab, `snapshot` refs, ref `click`
("Clicked OK" visible), `fill` + ref `press` Enter ("Submitted: hello
browse" visible), `screenshot`, `handoff` completed by a simulated user
click on the in-page Continue card, and `close`. The smoke also caught two
things since fixed: why unpacked-extension origins need the allowlist, and
that `close` must bypass a waiting handoff (covered by a fake-upstream
test). Not verified live: toolbar lend/reclaim of a pre-existing user tab
(the published extension exposes `__opencodeBrowserTest.toolbarClick` only
in `OPENCODE_BROWSER_TEST_HOOKS` builds, and browser-toolbar clicks are
not reachable via CDP/Playwright page APIs — revoke logic is covered by
the fake-upstream tests), Firefox/BiDi, and the integrator wiring noted
under gateway configuration.
