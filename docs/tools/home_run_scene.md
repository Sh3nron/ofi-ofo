# home_run_scene

Run a configured Home Assistant scene or script.

This is a write tool. Running a scene changes real devices and automations in the home, so only call it for a target the user has asked for (or approved the exact target for).

## Input

Only one argument is accepted:

| Argument   | Type   | Required | Description                                                                 |
| ---------- | ------ | -------- | --------------------------------------------------------------------------- |
| `targetId` | string | yes      | Id of a configured `scene` target, as listed by `home_list_devices`.        |

The schema is closed (`additionalProperties: false`) and the runtime check is closed too: any other argument — including `service`, `domain`, `data`, or an entity id — is rejected before anything is called. Callers cannot choose an arbitrary Home Assistant service, domain, entity, or service data.

## Service mapping

The target's configured entity id decides the fixed Home Assistant call:

| Configured entity id | Domain   | Service   | Service data              |
| -------------------- | -------- | --------- | ------------------------- |
| `scene.<name>`       | `scene`  | `turn_on` | `{ "entity_id": "scene.<name>" }`  |
| `script.<name>`      | `script` | `turn_on` | `{ "entity_id": "script.<name>" }` |

A scene target configured with any other entity id (for example `light.*`) is rejected and no service is called. The service call is made once; there are no automatic retries.

## Result

A successful call means Home Assistant accepted the `turn_on` request. It does **not** prove that every device in the scene reached its final state, so the result reports acceptance rather than completion:

```json
{
  "status": "accepted",
  "accepted": true,
  "targetId": "evening",
  "name": "Evening"
}
```

## Errors

Failures are reported as errors, never as a successful acceptance:

- missing or extra arguments: invalid input, no service call;
- unknown target id, a target not scoped to this caller, or a target of a different kind: `unavailable`;
- home tools not configured: `unavailable`;
- a configured entity id that is neither `scene.*` nor `script.*`: `invalid`, no service call;
- Home Assistant adapter failures (for example `offline` or `timeout`) are passed through unchanged, with no retry.

If a call fails, the scene may or may not have partially run in Home Assistant; check the entity state before trying again.
