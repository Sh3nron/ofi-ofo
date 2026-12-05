# `home_get_events`

Recent Home Assistant state-change events for explicitly opted-in entity
targets, collected locally by this gateway. This tool is isolated behaviour:
it never talks to Home Assistant when it answers; it reads history the local
event store has already observed, persisted, and source-checked.

## What it returns

Each event is only:

```json
{
  "targetId": "kitchen-light",
  "at": 1767264000000,
  "from": "off",
  "to": "on"
}
```

plus, at the top level, `connected`, `gapSince`, and `observedSince` (see
*Completeness* below). State strings are bounded (at most 100 characters).
Attributes, entity ids, the Home Assistant URL/token, and whole websocket
payloads are never stored, logged, or returned. The store's `recent()`
returns this as the exported `HomeEventHistoryWithCoverage` type
(`HomeEventHistory & { observedSince: number | null }`), which is
structurally compatible with the shared `HomeEventHistory` contract type;
the tool passes `observedSince` through defensively (absent ⇒ `null`).

## Inputs

All inputs are optional.

| Input | Meaning |
| --- | --- |
| `room` | Exact room name, case-insensitive. Narrows to eligible targets in that room. |
| `targetId` | One eligible target id. Must be an entity target with `events: true` **and** in the caller's scoped targets; anything else is reported as unavailable, without revealing which check failed. |
| `since` | Epoch milliseconds; events at or after this time. Default: 24 hours ago. |
| `limit` | Maximum events. Default 50, maximum 100 (larger values are clamped). Events are returned oldest→newest among the most recent `limit`. |

If `room` and `targetId` are both given, the target must also be in that
room, otherwise it is unavailable.

## Eligibility and source binding

Only targets shaped like `{ kind: "entity", entityId, events: true }` are
collected or readable through this tool, and only when the target is in the
caller's scoped context for `home_get_events`.

History records stay bound to their **original source**, not merely to a
reusable `targetId`. Internally (never in tool output) each record carries a
source identifier: a SHA-256 hash of the Home Assistant pairing identity
(normalised websocket URL plus the pairing's `createdAt` epoch) and the
entity id. It is persisted with the record so the binding survives restart.

`recent()` recomputes the current directory/pairing on every call and only
returns a record when its source still matches the source now bound to that
`targetId`. Consequently:

- **Target removed or `events` turned off:** its records stop being
  readable immediately.
- **Target id remapped to a different entity:** old records are not readable
  through the new grant, even though the id is unchanged.
- **Home Assistant re-paired** (different URL, or delete + re-add creating a
  new pairing epoch): old records are not readable through the new pairing.
- **Token-only rotation** for the same pairing (same URL and `createdAt`):
  the source is unchanged, so history remains readable and the collector
  reconnects with the new token.
- **Rename only** (name/room changed, same id, entity, and pairing): the
  source is unchanged and history remains readable.
- **Pairing temporarily missing:** reads fail closed (no events) but records
  are not destroyed; restoring the same pairing makes them readable again.

`refresh()` (below) additionally **prunes** mismatched records from memory
and disk whenever a pairing is present, so a removed/remapped/re-paired
record cannot resurrect later. If no pairing is configured there is no
authoritative source to prune against, so records are only filtered, not
deleted. Persisted files without a source binding (older format) are
discarded on load for the same reason.

## Collector lifecycle

`createHomeEventStore({ path, homeAssistant, targets, now, socketFactory? })`
loads persisted history only — constructing it does no network activity.
Call `refresh()` to (re)evaluate configuration, and `stop()` at shutdown.
A later `refresh()` restarts a stopped store.

`refresh()` is safe to call after every Home config write and every Home
Assistant pairing write (and once at startup with the authoritative
directory), and repeatedly:

- It re-reads `homeAssistant()` and `targets()` fresh.
- With no pairing, or no eligible (`events: true` entity) target, it closes
  any socket, cancels any pending reconnect, and stays idle — **no network
  activity at all**.
- With an unchanged pairing/directory on a live or connecting socket, it is
  a no-op. With a pending reconnect for the same configuration, it keeps
  waiting out the backoff.
- With a changed pairing or directory, it invalidates the old socket
  (generation check + cancel timer) **before** closing it, prunes records
  whose source no longer matches, and connects afresh. A reconnect scheduled
  for an obsolete connection is never retried: the timer is cancelled, and
  the timer callback re-reads the current pairing/directory before doing
  anything (and does nothing after `stop()`).
- It never throws for bad configuration, throwing getters, or a failing
  socket factory.

For example, wiring code should call `store.refresh()` after mutations such
as saving/deleting the Home Assistant pairing
(`PUT`/`DELETE /api/devices/homeassistant`) and after Home target/grant
config changes, and pass the store into the tool context as
`home.events = (ids, since, limit) => store.recent(ids, since, limit)` with
`home_get_events`'s `tool` registered. Re-pairing with a token-only rotation
reconnects promptly; re-pairing a different instance also prunes the old
instance's records at that point.

## Collection protocol

- One websocket to the configured HA instance at `/api/websocket`
  (`http:`→`ws:`, `https:`→`wss:`; a path prefix in the configured URL is
  preserved). No REST calls and no polling.
- On open (or on `auth_required`) it sends
  `{ "type": "auth", "access_token": <token> }` using the locally configured
  long-lived token. The token is only ever in this in-memory auth message —
  never in the URL, file, logs, or tool output.
- On `auth_ok` it sends
  `{ "type": "subscribe_events", "event_type": "state_changed" }`.
  `connected` becomes true only after a successful subscription `result`.
  Server `ping`s are answered with `pong`.
- Each attempt has an **8s handshake deadline** (`HOME_EVENT_HANDSHAKE_TIMEOUT_MS`)
  from `connect()` until that subscription acknowledgement — covering a
  socket that never opens, never authenticates, or never acknowledges. On
  expiry the attempt is failed, the socket closed, and the usual backoff
  retry applies, so a silent websocket cannot stall collection indefinitely.
  The deadline is cleared on subscription success, on failure, on `stop()`,
  and whenever `refresh()` disconnects or replaces the connection (a
  replacement attempt arms a fresh deadline; an unchanged-configuration
  `refresh()` no-op leaves the in-flight attempt's deadline running).
- Only `state_changed` events for currently eligible entity ids are
  processed. Everything else — other message types, other event types,
  events before subscription, unconfigured/disabled entities, malformed or
  oversized (>128 KiB) messages, and states longer than 100 characters — is
  ignored. Attribute-only changes (same previous/next state) are ignored.
- An entity appearing records `from: "unknown"` (or the last known state);
  an entity being removed records `to: "unavailable"`.
- Reconnect uses exponential backoff starting at 1s, doubling per failure,
  capped at 30s, reset by a successful subscription. Each attempt re-reads
  the current pairing and directory, so retries always use current
  configuration and never an obsolete snapshot.
- Nothing is logged by this module — in particular no payloads, attributes,
  URLs, or tokens.

## Connection coverage and completeness

The collector does not backfill. It only records changes observed while
subscribed, so history before the collector connected (or while Home
Assistant/the gateway was down) is simply absent. Two fields keep that
absence from being misread as "nothing happened":

- **`observedSince`** — the start of the *current uninterrupted
  subscription*: set to the subscription-acknowledgement time when a
  subscription succeeds, and cleared to `null` on any disconnect (failure,
  intentional disconnect, or `stop()`), including while still
  connecting/authenticating/subscribing. It is not persisted, so after a
  restart coverage only begins at the next acknowledgement.
- **`gapSince`** — the most recent disconnection (or service start). It is
  **preserved across a successful reconnect**, never erased when collection
  resumes; the next disconnect replaces it with that newer moment. At
  service start it is the start time, or the persisted last gap after a
  restart.

Use **`complete`** to distinguish a covered query from a partial one. It
requires the queried window to start at or after `observedSince`, all
requested targets to be tracked, and the response to fit the age, event
count, and result limits. If false, an empty result means "none observed",
not proof that nothing changed. For example, after
a disconnect at `T1` and a reconnect acknowledged at `T2`, results show
`connected: true, gapSince: T1, observedSince: T2`; the `T1`–`T2` window
remains known-unobserved even though collection has resumed.

## Retention and persistence

- At most **1000** events, spanning at most **7 days**; older/excess records
  are dropped on insert, on load, and by the effective `since` in reads.
  A tool query reaching further back simply sees the retained window.
- Records persist as JSON (`version: 2`) at the configured `path`: bounded
  `{ targetId, at, from, to, source }` objects and coverage metadata. Writes
  are atomic (private temporary file and rename).
  An empty `path` disables persistence (in-memory only).
- Corrupt, oversized, malformed, out-of-retention, or unbound records are
  discarded on load without throwing; persistence failures never break
  in-memory collection.
- Assume a single collector/process owns the file.

## Testing

Tests use an injected fake socket (`socketFactory`) only — no real Home
Assistant or home devices are contacted. They cover the auth/subscribe
handshake and its 8s deadline, recording/filtering rules, persistence and
restart, retention and count bounds, disconnect gaps preserved across
reconnects with `observedSince` coverage tracking, capped backoff,
`refresh()`/`stop()` obsolete-connection safety, and the source-binding
cases above (entity remap, target removal/re-add, HA re-pairing, token
rotation, temporary missing pairing, rename).
