import type { App } from "../../app.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

function onboardingView(app: Pick<App, "store">) {
  const state = app.store.snapshot()
  const keys = app.store.read("keys")
  return {
    dismissed: state.settings.onboarding.dismissed,
    steps: {
      deviceAdded:
        state.devices.adb.length > 0 ||
        Boolean(state.devices.homeAssistant) ||
        state.home.targets.length > 0 ||
        state.ssh.servers.length > 0 ||
        state.ssh.logins.length > 0 ||
        state.desktopDevices.length > 0,
      agentCreated: keys.some((key) => !key.revokedAt),
      agentConnected: keys.some((key) => Boolean(key.lastUsedAt)),
    },
  }
}

export const onboardingRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/onboarding",
    auth: "session",
    handler(ctx) {
      return json(onboardingView(ctx.app))
    },
  },
  {
    method: "PUT",
    path: "/api/onboarding",
    auth: "session",
    handler(ctx) {
      const body = bodyRecord(ctx.body)
      if (typeof body.dismissed !== "boolean") {
        return fail("dismissed must be a boolean.", 400)
      }
      ctx.app.store.mutate((state) => {
        state.settings.onboarding = { dismissed: body.dismissed as boolean }
      })
      return json(onboardingView(ctx.app))
    },
  },
]
