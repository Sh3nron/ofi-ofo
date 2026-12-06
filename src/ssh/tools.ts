import { ToolInputError } from "../tools/validate.ts"
import type { AgentKey, Caller, ToolDefinition } from "../types.ts"
import { isSshId, type SshConfig, type SshMode } from "./config.ts"
import { SshConnection, SshToolError } from "./connection.ts"
import type { SshCredentials } from "./credentials.ts"

const inputs = {
  type: "object",
  required: ["targetId", "actionId"],
  additionalProperties: false,
}

const descriptions = {
  read: {
    title: "Read from a computer",
    description: "Run an owner-vetted read action on a private SSH login.",
  },
  run: {
    title: "Run an approved command",
    description: "Run an owner-approved non-sudo action on a private SSH login.",
  },
  sudo: {
    title: "Run an administrator command",
    description: "Run an explicitly approved passwordless sudo action on a private SSH login.",
  },
}

export function createSshTools(
  credentials: SshCredentials,
  config: () => SshConfig,
  agentKey: (id: string) => AgentKey | undefined,
): ToolDefinition[] {
  const connection = new SshConnection(credentials)

  function permitted(config: SshConfig, caller: Caller, tool: string, mode: SshMode) {
    const key = caller.kind === "key" ? agentKey(caller.keyId) : undefined
    if (caller.kind !== "session" && (
      !key || key.revokedAt || (key.role === "viewer" && mode !== "read") ||
      (key.tools !== "*" && !key.tools.includes(tool))
    )) return []
    return config.logins.flatMap((login) => {
      const grant = key && config.grants.find(({ keyId, targetId }) => keyId === key.id && targetId === login.id)
      const actions = login.actions.filter(({ id, mode: configuredMode }) =>
        configuredMode === mode && (!key || grant?.[mode].includes(id)))
      try {
        return actions.length && credentials.has(login.id) ? [{ login, actions }] : []
      } catch {
        return []
      }
    })
  }

  return (["read", "run", "sudo"] as const).map((mode): ToolDefinition => {
    const name = `ssh_${mode}`
    return {
      name,
      ...descriptions[mode],
      effect: mode === "read" ? "read" : "write",
      tags: ["ssh"],
      inputSchema: { ...inputs, properties: { targetId: { type: "string" }, actionId: { type: "string" } } },
      scopedInputSchema(caller) {
        const choices = permitted(config(), caller, name, mode)
        if (choices.length === 0) return null
        return {
          ...inputs,
          properties: { targetId: { type: "string" }, actionId: { type: "string" } },
          oneOf: choices.map(({ login, actions }) => ({
            properties: { targetId: { const: login.id }, actionId: { enum: actions.map(({ id }) => id) } },
          })),
        }
      },
      async run(ctx, args) {
        const { targetId, actionId } = args
        if (Object.keys(args).length !== 2 || !isSshId(targetId) || !isSshId(actionId)) {
          throw new ToolInputError("SSH actions accept only a targetId and actionId.")
        }
        const current = config()
        const target = ctx.caller && permitted(current, ctx.caller, name, mode)
          .find(({ login }) => login.id === targetId)
        const action = target && target.actions.find(({ id }) => id === actionId)
        const server = target && current.servers.find(({ id }) => id === target.login.serverId)
        if (!target || !action || !server) throw new SshToolError("denied", "This SSH action is not shared.")
        const stdout = await connection.run(server, target.login, action)
        return { targetId, actionId, stdout }
      },
    }
  })
}
