import { afterEach, describe, expect, it } from "vitest"
import { startTestGateway, type TestGateway } from "../http/routes/test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

/** The last-resort label the UI derives from a tool's snake_case name. */
function humanized(name: string): string {
  const text = name.replace(/[_:]+/g, " ").replace(/\s+/g, " ").trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/**
 * Tool titles are what people read in Activity, Settings > Tools and the
 * access editor. They must be plain English, not the tool name with
 * underscores swapped for spaces.
 */
describe("tool titles", () => {
  it("gives every registered tool a plain-language title", async () => {
    gateway = await startTestGateway()
    const tools = gateway.app.tools.tools
    expect(tools.length).toBeGreaterThan(0)

    for (const tool of tools) {
      expect(tool.title.trim(), tool.name).not.toBe("")
      expect(tool.title, tool.name).not.toContain("_")
      expect(tool.title.toLowerCase(), tool.name).not.toBe(
        humanized(tool.name).toLowerCase()
      )
      expect(tool.title.length, tool.name).toBeLessThanOrEqual(60)
    }
  })

  it("uses the wording people see in the proposal for common tools", async () => {
    gateway = await startTestGateway()
    const titles = new Map(
      gateway.app.tools.tools.map((tool) => [tool.name, tool.title])
    )
    expect(titles.get("android_screenshot")).toBe("Take a screenshot")
    expect(titles.get("nas_find_document")).toBe("Find a document on the NAS")
    expect(titles.get("adb_launch_app")).toBe("Open an app on the phone")
    expect(titles.get("printer_submit_job")).toBe("Print a document")
  })
})
