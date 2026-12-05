import { sha256 } from "../../crypto.ts"
import { parseSshConfig, sshLoginBinding, SSH_MODES } from "../../ssh/config.ts"
import { SshCredentialError } from "../../ssh/credentials.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"

function readConfig(ctx: RouteContext) {
  const config = ctx.app.store.read("ssh")
  const keys = ctx.app.store.read("keys")
    .filter((key) => !key.revokedAt)
    .map(({ id, name, role, tools }) => ({ id, name, role, tools }))
  return { config, revision: sha256(JSON.stringify(config)), keys }
}

function describe(ctx: RouteContext) {
  const current = readConfig(ctx)
  const credentials = current.config.logins.map(({ id: targetId }) => ({
    targetId, present: ctx.app.sshCredentials.has(targetId),
  }))
  return json({ ...current, credentials })
}

function credentialFailure(error: unknown) {
  return error instanceof SshCredentialError
    ? fail(error.message)
    : fail("The gateway could not access the SSH credential vault.", 500)
}

function credentialRoute(method: "PUT" | "DELETE"): Route {
  return {
    method,
    path: "/api/ssh/logins/:id/credential",
    auth: "session",
    handler(ctx) {
      const body = ctx.body as { revision?: unknown; privateKey?: unknown } | null
      const current = readConfig(ctx)
      if (body?.revision !== current.revision) return fail("SSH configuration changed. Reload it first.", 409)
      const targetId = ctx.params.id
      if (!current.config.logins.some(({ id }) => id === targetId)) return fail("SSH login not found.", 404)
      try {
        if (method === "PUT") ctx.app.sshCredentials.import(targetId, body?.privateKey)
        else ctx.app.sshCredentials.revoke(targetId)
        return describe(ctx)
      } catch (error) {
        return credentialFailure(error)
      }
    },
  }
}

export const sshRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/ssh",
    auth: "session",
    handler(ctx) {
      try {
        return describe(ctx)
      } catch (error) {
        return credentialFailure(error)
      }
    },
  },
  {
    method: "PUT",
    path: "/api/ssh",
    auth: "session",
    handler(ctx) {
      const body = ctx.body as { revision?: unknown; config?: unknown } | null
      const current = readConfig(ctx)
      if (body?.revision !== current.revision) return fail("SSH configuration changed. Reload it first.", 409)
      let config: ReturnType<typeof parseSshConfig>
      try {
        config = parseSshConfig(body?.config)
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Invalid SSH configuration.")
      }
      try {
        for (const previous of current.config.logins) {
          const login = config.logins.find(({ id }) => id === previous.id)
          if ((!login || sshLoginBinding(config, login) !== sshLoginBinding(current.config, previous)) &&
              ctx.app.sshCredentials.has(previous.id)) {
            return fail(`Remove the credential for ${previous.id} before changing or removing this login.`)
          }
        }
      } catch (error) {
        return credentialFailure(error)
      }

      for (const grant of config.grants) {
        const previous = current.config.grants.find(({ keyId, targetId }) =>
          grant.keyId === keyId && grant.targetId === targetId)
        const key = current.keys.find(({ id }) => id === grant.keyId)
        const login = config.logins.find(({ id }) => id === grant.targetId)!
        const oldLogin = current.config.logins.find(({ id }) => id === grant.targetId)
        for (const mode of SSH_MODES) {
          for (const id of grant[mode]) {
            if (previous?.[mode].includes(id) && oldLogin) {
              const argv = login.actions.find((action) => action.id === id)?.argv
              const oldArgv = oldLogin.actions.find((action) => action.id === id)?.argv
              if (sshLoginBinding(config, login) !== sshLoginBinding(current.config, oldLogin) ||
                  JSON.stringify(argv) !== JSON.stringify(oldArgv)) {
                return fail("Remove existing grants before changing a shared SSH action or login.")
              }
            } else if (!key || (key.role === "viewer" && mode !== "read") ||
                (key.tools !== "*" && !key.tools.includes(`ssh_${mode}`))) {
              return fail("New SSH grants require an active key with the matching role and tool permission.")
            }
          }
        }
      }
      ctx.app.store.mutate((state) => { state.ssh = config })
      try {
        return describe(ctx)
      } catch (error) {
        return credentialFailure(error)
      }
    },
  },
  credentialRoute("PUT"),
  credentialRoute("DELETE"),
]
