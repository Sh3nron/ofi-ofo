import { fail, json, type Route } from "../http/http.ts"
import { DESKTOP_KEY_ID, DESKTOP_LEASE_ID, exact } from "./contract.ts"

export const desktopRoutes: Route[] = [
  {
    method: "GET", path: "/api/desktop/devices", auth: "session",
    handler: ({ app }) => json({ devices: app.desktop.list() }),
  },
  {
    method: "POST", path: "/api/desktop/pair", auth: "session",
    handler(ctx) {
      const { body } = ctx
      if (!exact(body, ["name"]) || typeof body.name !== "string" || !body.name.trim() ||
        body.name.length > 60 || /[\x00-\x1f\x7f]/.test(body.name)) {
        return fail("Give the workstation a name of 1 to 60 characters.")
      }
      const pair = ctx.app.desktop.issue(body.name.trim())
      return pair ? json(pair, 201) : fail("The desktop device limit has been reached.", 409)
    },
  },
  {
    method: "DELETE", path: "/api/desktop/devices/:id", auth: "session",
    handler: ({ app, params }) => app.desktop.revoke(params.id)
      ? json({ ok: true }) : fail("Desktop device not found.", 404),
  },
  {
    method: "POST", path: "/api/desktop/devices/:id/release", auth: "session",
    handler({ app, params }) {
      app.desktop.release(params.id)
      return json({ ok: true })
    },
  },
  {
    method: "POST", path: "/api/desktop/v1/enroll", auth: "desktop-pair",
    handler({ app, body, desktopDeviceId }) {
      if (!exact(body, [])) return fail("Expected an empty JSON object.")
      const binding = app.desktop.enroll(desktopDeviceId!)
      return binding ? json(binding, 201) : fail("Pairing code expired or already used.", 401)
    },
  },
  {
    method: "POST", path: "/api/desktop/v1/start", auth: "desktop-device",
    handler({ app, body, desktopDeviceId }) {
      if (!exact(body, ["keyId", "mode"]) || typeof body.keyId !== "string" || !DESKTOP_KEY_ID.test(body.keyId) ||
        (body.mode !== "view" && body.mode !== "control")) return fail("Invalid desktop share settings.")
      const leaseId = app.desktop.start(desktopDeviceId!, body.keyId, body.mode)
      return leaseId ? json({ leaseId }) : fail(
        body.mode === "view"
          ? "This key needs a snapshot or read-controls grant for this workstation."
          : "Control shares require a snapshot grant for this workstation.",
        403,
      )
    },
  },
  {
    method: "POST", path: "/api/desktop/v1/poll", auth: "desktop-device",
    handler({ app, body, desktopDeviceId }) {
      if (!exact(body, ["leaseId"]) || typeof body.leaseId !== "string" || !DESKTOP_LEASE_ID.test(body.leaseId)) {
        return fail("Invalid desktop share identifier.")
      }
      const work = app.desktop.poll(desktopDeviceId!, body.leaseId)
      return work ? json(work) : fail("Desktop share is no longer active.", 409)
    },
  },
  {
    method: "POST", path: "/api/desktop/v1/result", auth: "desktop-device",
    handler({ app, body, desktopDeviceId }) {
      if (!exact(body, ["leaseId", "id", "result"]) ||
        typeof body.leaseId !== "string" || !DESKTOP_LEASE_ID.test(body.leaseId) ||
        typeof body.id !== "string" || !DESKTOP_LEASE_ID.test(body.id)) return fail("Invalid desktop action identifier.")
      return app.desktop.report(desktopDeviceId!, body.leaseId, body.id, body.result)
        ? json({ ok: true }) : fail("Desktop action is no longer pending.", 409)
    },
  },
  {
    method: "POST", path: "/api/desktop/v1/release", auth: "desktop-device",
    handler({ app, body, desktopDeviceId }) {
      if (!exact(body, ["leaseId"]) || typeof body.leaseId !== "string" || !DESKTOP_LEASE_ID.test(body.leaseId)) {
        return fail("Invalid desktop share identifier.")
      }
      app.desktop.release(desktopDeviceId!, body.leaseId)
      return json({ ok: true })
    },
  },
]
