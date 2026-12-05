import { sha256 } from "../../crypto.ts"
import { parseHomeConfig } from "../../home/config.ts"
import type { HomeConfig } from "../../home/contract.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"

function revision(config: HomeConfig): string {
  return sha256(JSON.stringify(config))
}

function describeConfig(ctx: RouteContext) {
  const config = ctx.app.store.read("home")
  const keys = ctx.app.store.read("keys")
    .filter((key) => !key.revokedAt)
    .map(({ id, name, role }) => ({ id, name, role }))
  const android = ctx.app.ctx.devices.adbDevices()
    .filter((device) => device.serial)
    .map(({ id, name }) => ({ id, name }))
  const desktop = ctx.app.desktop.list().filter(({ paired }) => paired).map(({ id, name }) => ({ id, name }))
  return { config, revision: revision(config), keys, android, desktop }
}

function binding(target: HomeConfig["targets"][number]): string {
  switch (target.kind) {
    case "entity":
    case "scene":
    case "camera":
      return JSON.stringify([target.kind, target.entityId])
    case "android":
    case "remote_desktop":
      return JSON.stringify([target.kind, target.deviceId])
    case "media":
      return JSON.stringify([target.kind, target.display, target.playback, target.audio])
    case "speaker":
      return JSON.stringify([target.kind, target.ttsEntity, [...target.players].sort()])
    case "printer":
      return JSON.stringify([target.kind, target.url])
    case "nas":
    case "repo":
      return JSON.stringify([target.kind, target.root])
    case "workspace":
      return JSON.stringify([target.kind, target.root, target.photoDeviceId])
    case "desktop":
      return JSON.stringify([target.kind, target.windowId])
    case "browser":
      return JSON.stringify([target.kind, target.endpoint, target.tokenEnv, [...target.origins].sort()])
    case "photos":
      return JSON.stringify([target.kind, target.url, target.tokenEnv, target.albumId])
  }
}

export const homeRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/home",
    auth: "session",
    handler: (ctx) => json(describeConfig(ctx)),
  },
  {
    method: "PUT",
    path: "/api/home",
    auth: "session",
    handler(ctx) {
      const body = ctx.body as { config?: unknown; revision?: unknown } | null
      const current = describeConfig(ctx)
      if (typeof body?.revision !== "string" || body.revision !== current.revision) {
        return fail("Home configuration changed. Reload it before saving.", 409)
      }
      let config: HomeConfig
      try {
        config = parseHomeConfig(body.config)
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Invalid home configuration.")
      }
      const keyIds = new Set(current.keys.map(({ id }) => id))
      const oldBindings = new Map(current.config.targets.map((target) => [target.id, binding(target)]))
      const sharedIds = new Set(config.grants.flatMap((grant) => grant.targets))
      for (const target of config.targets) {
        const previous = oldBindings.get(target.id)
        if (previous && sharedIds.has(target.id) && previous !== binding(target)) {
          return fail(`Give ${target.id} a new ID to share it with different device settings.`)
        }
      }
      for (const grant of config.grants) {
        // Existing grants for revoked keys are inert. Allow saves until the
        // owner removes the obsolete reference from the document.
        if (!keyIds.has(grant.keyId) && !current.config.grants.some(
          (previous) => previous.keyId === grant.keyId && previous.tool === grant.tool &&
            grant.targets.every((id) => previous.targets.includes(id))
        )) return fail("A grant refers to a key that is missing or revoked.")
      }
      const deviceIds = new Set(current.android.map(({ id }) => id))
      const desktopIds = new Set(current.desktop.map(({ id }) => id))
      for (const target of config.targets) {
        if (target.kind === "android" && !deviceIds.has(target.deviceId) &&
          !current.config.targets.some((previous) =>
            previous.kind === "android" && previous.id === target.id && previous.deviceId === target.deviceId
          )) return fail(`Android target ${target.id} must refer to a paired device.`)
        if (target.kind === "workspace" && target.photoDeviceId !== undefined &&
          !deviceIds.has(target.photoDeviceId)) {
          return fail(`Workspace target ${target.id} photoDeviceId must refer to a paired Android device.`)
        }
        if (target.kind === "remote_desktop" && !desktopIds.has(target.deviceId) &&
          !current.config.targets.some((previous) =>
            previous.kind === "remote_desktop" && previous.id === target.id && previous.deviceId === target.deviceId
          )) return fail(`Desktop target ${target.id} must refer to a paired device.`)
      }

      ctx.app.store.mutate((state) => { state.home = config })
      ctx.app.homeEvents.refresh()
      return json(describeConfig(ctx))
    },
  },
]
