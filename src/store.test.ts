import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { defaultState, JsonStore } from "./store.ts"

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it("loads old state without relay or monitoring fields and preserves the active data", () => {
  dir = mkdtempSync(join(tmpdir(), "ofi-ofo-store-"))
  const state = defaultState()
  const session = { id: "session", hash: "hash", createdAt: 1, expiresAt: Date.now() + 60_000 }
  writeFileSync(join(dir, "gateway.json"), JSON.stringify({
    ...state,
    gateway: { token: "old relay token" },
    settings: { ...state.settings, auditInputs: true, tools: { system_info: false } },
    sessions: [{ ...session, lastSeenAt: 2 }],
  }))

  const store = new JsonStore(dir)
  expect(store.snapshot()).not.toHaveProperty("gateway")
  expect(store.read("settings")).not.toHaveProperty("auditInputs")
  expect(store.read("settings").tools).toEqual({ system_info: false })
  expect(store.read("sessions")).toEqual([session])
  expect(store.read("setupToken")).toEqual(state.setupToken)
})

it("does not publish in-memory changes when persisting them fails", () => {
  dir = mkdtempSync(join(tmpdir(), "ofi-ofo-store-"))
  const store = new JsonStore(dir)
  const oldPort = store.read("settings").port
  mkdirSync(`${store.path}.${process.pid}.tmp`)

  expect(() => store.mutate((state) => {
    state.settings.port = oldPort + 1
  })).toThrow()
  expect(store.read("settings").port).toBe(oldPort)
  expect(JSON.parse(readFileSync(store.path, "utf8")).settings.port).toBe(oldPort)
})
