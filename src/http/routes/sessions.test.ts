import { afterEach, describe, expect, it } from "vitest"
import { createSession, SESSION_COOKIE } from "../../auth.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

describe("dashboard sessions", () => {
  it("lists sessions without secrets and signs out the others", async () => {
    gateway = await startTestGateway()
    const gw = gateway
    const second = createSession(gw.store)
    const secondCookie = `${SESSION_COOKIE}=${second.cookie}`

    const mine = await gw.call("/api/sessions")
    expect(mine.status).toBe(200)
    expect(Array.isArray(mine.json)).toBe(true)
    expect(mine.json).toHaveLength(2)
    expect(mine.json.filter((session: { current: boolean }) => session.current)).toHaveLength(1)
    expect(JSON.stringify(mine.json)).not.toContain(gw.cookie.split("=")[1])
    expect(JSON.stringify(mine.json)).not.toContain(second.cookie)
    for (const session of mine.json) {
      expect(session).toMatchObject({
        id: expect.stringMatching(/^session_/),
        createdAt: expect.any(Number),
        current: expect.any(Boolean),
      })
    }

    const theirs = await gw.call("/api/sessions", { cookie: secondCookie })
    expect(theirs.json.find((session: { current: boolean }) => session.current).id).toBe(
      second.session.id
    )
    expect((await gw.call("/api/sessions", { cookie: secondCookie })).status).toBe(200)

    const out = await gw.call("/api/sessions/others", { method: "DELETE" })
    expect(out.status).toBe(200)
    expect(out.json).toEqual({ ok: true, signedOut: 1 })
    expect((await gw.call("/api/sessions", { cookie: secondCookie })).status).toBe(401)
    expect((await gw.call("/api/sessions")).status).toBe(200)
    expect((await gw.call("/api/sessions")).json).toHaveLength(1)
  })
})
