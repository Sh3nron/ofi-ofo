import { afterEach, describe, expect, it } from "vitest"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

describe("onboarding", () => {
  it("derives steps from real state and persists dismissal", async () => {
    gateway = await startTestGateway()
    const gw = gateway
    const initial = await gw.call("/api/onboarding")
    expect(initial.status).toBe(200)
    expect(initial.json).toEqual({
      dismissed: false,
      steps: { deviceAdded: false, agentCreated: false, agentConnected: false },
    })

    const created = await gw.call("/api/keys", {
      body: { name: "Script", role: "viewer", tools: [] },
    })
    expect((await gw.call("/api/onboarding")).json.steps).toMatchObject({
      agentCreated: true,
      agentConnected: false,
    })

    gw.store.mutate((state) => {
      state.devices.adb.push({
        id: "dev_1",
        name: "Phone",
        host: "192.168.1.2",
        port: 5555,
        allowPackages: [],
        createdAt: 1,
      })
    })
    await gw.call("/v1/status", { token: created.json.token })
    const done = await gw.call("/api/onboarding")
    expect(done.json.steps).toEqual({
      deviceAdded: true,
      agentCreated: true,
      agentConnected: true,
    })

    const dismissed = await gw.call("/api/onboarding", {
      method: "PUT",
      body: { dismissed: true },
    })
    expect(dismissed.status).toBe(200)
    expect(dismissed.json.dismissed).toBe(true)
    expect((await gw.call("/api/onboarding")).json.dismissed).toBe(true)
    expect(gw.store.read("settings").onboarding).toEqual({ dismissed: true })

    const invalid = await gw.call("/api/onboarding", {
      method: "PUT",
      body: { dismissed: "yes" },
    })
    expect(invalid.status).toBe(400)
  })
})
