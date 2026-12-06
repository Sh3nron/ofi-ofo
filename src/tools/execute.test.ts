import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { App } from "../app.ts"
import type { HomeConfig, HomeToolContext } from "../home/contract.ts"
import { createWorkspaceService } from "../home/workspace.ts"
import type { Caller, GatewaySettings, ToolContext, ToolDefinition } from "../types.ts"
import { executeTool, workspacePrincipal } from "./execute.ts"
import { ToolRegistry } from "./registry.ts"

interface Seen {
  principal?: string
  hasWorkspace: boolean
  targetIds: string[]
  pickStatus?: string
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

function settings(): GatewaySettings {
  return {
    bind: "127.0.0.1",
    port: 0,
    tunnelEnabled: false,
    tunnelPort: 0,
    tunnelRoute: "ofi-ofo",
    publicUrl: "",
    tools: {},
    logLevel: "error",
    onboarding: { dismissed: false },
  }
}

interface Harness {
  app: App
  seen: Seen[]
  home: HomeConfig
}

async function makeHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "ofi-execute-workspace-"))
  const home: HomeConfig = {
    targets: [
      { id: "desk-files", name: "Desk Files", room: "Office", kind: "workspace" },
      { id: "vault-files", name: "Vault", room: "Office", kind: "workspace" },
    ],
    grants: [
      { keyId: "key-1", tool: "local_pick_file", targets: ["desk-files"] },
    ],
  }
  const workspace = createWorkspaceService({
    rootDir: path.join(dir, "workspace"),
    getTargets: () => home.targets,
  })
  cleanups.push(async () => {
    await workspace.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })

  const state = {
    settings: settings(),
    home,
    keys: [],
    sessions: [],
    devices: { adb: [], homeAssistant: null },
  }
  const seen: Seen[] = []
  const probe: ToolDefinition = {
    name: "local_pick_file",
    title: "Probe",
    description: "Records the scoped home context",
    effect: "read",
    tags: ["workspace"],
    inputSchema: { type: "object" },
    async run(ctx: ToolContext) {
      const homeCtx = ctx.home as HomeToolContext
      const record: Seen = {
        principal: homeCtx.principal,
        hasWorkspace: typeof homeCtx.workspace?.pick === "function",
        targetIds: homeCtx.targets.map((t) => t.id),
      }
      if (homeCtx.workspace && record.targetIds.includes("desk-files")) {
        const picked = await homeCtx.workspace.pick(
          "desk-files",
          "Probe pick."
        )
        record.pickStatus = "status" in picked ? picked.status : "approved"
      }
      seen.push(record)
      return record
    },
  }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    exec: async () => {
      throw new Error("exec must not be called")
    },
    fetch: async () => {
      throw new Error("fetch must not be called")
    },
    now: () => 1_700_000_000_000,
  } as unknown as ToolContext

  const app = {
    tools: new ToolRegistry([probe]),
    store: {
      read: (key: string) => state[key as keyof typeof state],
      mutate: (fn: (s: typeof state) => unknown) => fn(state),
    },
    audit: { append: () => {} },
    ctx,
    homeEvents: {
      recent: () => ({ events: [], connected: true, gapSince: null }),
    },
    workspace,
  } as unknown as App

  return { app, seen, home }
}

const KEY_CALLER: Caller = {
  kind: "key",
  keyId: "key-1",
  name: "Laptop",
  role: "operator",
  tools: "*",
  label: "Laptop",
}

describe("executeTool workspace wiring", () => {
  it("maps callers to stable workspace principals", () => {
    expect(workspacePrincipal(KEY_CALLER)).toBe("key:key-1")
    expect(
      workspacePrincipal({
        kind: "session",
        sessionId: "session-1",
        role: "admin",
        label: "dashboard",
      })
    ).toBe("session:session-1")
    expect(
      workspacePrincipal({ kind: "anonymous", label: "anonymous" })
    ).toBeNull()
  })

  it("attaches a scoped workspace and principal for a granted key", async () => {
    const h = await makeHarness()
    const outcome = await executeTool(h.app, {
      caller: KEY_CALLER,
      tool: "local_pick_file",
      arguments: { targetId: "desk-files", message: "Probe pick." },
      via: "cloud",
    })
    expect(outcome.ok).toBe(true)
    expect(h.seen).toEqual([
      {
        principal: "key:key-1",
        hasWorkspace: true,
        targetIds: ["desk-files"],
        pickStatus: "waiting",
      },
    ])
  })

  it("scopes a session caller to all workspace targets without a grant", async () => {
    const h = await makeHarness()
    const outcome = await executeTool(h.app, {
      caller: {
        kind: "session",
        sessionId: "session-1",
        role: "admin",
        label: "dashboard",
      },
      tool: "local_pick_file",
      arguments: { targetId: "desk-files", message: "Probe pick." },
      via: "local",
    })
    expect(outcome.ok).toBe(true)
    expect(h.seen[0]?.principal).toBe("session:session-1")
    expect(h.seen[0]?.targetIds).toEqual(["desk-files", "vault-files"])
    expect(h.seen[0]?.hasWorkspace).toBe(true)
  })

  it("allows a viewer key for the read-effect pick tool when granted", async () => {
    const h = await makeHarness()
    const outcome = await executeTool(h.app, {
      caller: { ...KEY_CALLER, role: "viewer" },
      tool: "local_pick_file",
      arguments: { targetId: "desk-files", message: "Probe pick." },
      via: "cloud",
    })
    expect(outcome.ok).toBe(true)
    expect(h.seen).toEqual([
      {
        principal: "key:key-1",
        hasWorkspace: true,
        targetIds: ["desk-files"],
        pickStatus: "waiting",
      },
    ])
  })
})
