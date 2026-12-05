import { describe, expect, it } from "vitest"
import { parseAdbDevices, parseBattery, parseWakefulness } from "./adb.ts"

describe("parseAdbDevices", () => {
  it("parses device, offline and unauthorized lines with models", () => {
    const text = [
      "List of devices attached",
      "192.168.1.50:5555   device product:husky model:Pixel_8 device:husky transport_id:1",
      "emulator-5554          offline transport_id:2",
      "192.168.1.51:5555    unauthorized transport_id:3",
      "",
    ].join("\n")
    expect(parseAdbDevices(text)).toEqual([
      {
        serial: "192.168.1.50:5555",
        state: "device",
        model: "Pixel_8",
      },
      { serial: "emulator-5554", state: "offline" },
      { serial: "192.168.1.51:5555", state: "unauthorized" },
    ])
  })

  it("skips daemon lines and handles CRLF", () => {
    const text =
      "* daemon not running; starting now at tcp:5037\r\n" +
      "List of devices attached\r\n" +
      "192.168.1.50:5555\tdevice model:Pixel_7\r\n"
    expect(parseAdbDevices(text)).toEqual([
      {
        serial: "192.168.1.50:5555",
        state: "device",
        model: "Pixel_7",
      },
    ])
  })

  it("returns an empty list when there are no devices", () => {
    expect(parseAdbDevices("List of devices attached\n")).toEqual([])
    expect(parseAdbDevices("")).toEqual([])
  })
})

describe("parseBattery", () => {
  it("parses level, AC power and a charging status", () => {
    const text = [
      "  level: 87",
      "  AC powered: true",
      "  USB powered: false",
      "  status: 2",
    ].join("\n")
    expect(parseBattery(text)).toEqual({
      level: 87,
      acPowered: true,
      charging: true,
    })
  })

  it("treats status 5 as charging and status 3 as not charging", () => {
    expect(parseBattery("level: 50\nstatus: 5")).toEqual({
      level: 50,
      charging: true,
    })
    expect(parseBattery("level: 100\nAC powered: false\nstatus: 3")).toEqual({
      level: 100,
      acPowered: false,
      charging: false,
    })
  })

  it("returns an empty object when nothing is present", () => {
    expect(parseBattery("")).toEqual({})
    expect(parseBattery("no battery here")).toEqual({})
  })
})

describe("parseWakefulness", () => {
  it("reads mWakefulness", () => {
    expect(parseWakefulness("  mWakefulness=Awake")).toBe("awake")
    expect(parseWakefulness("  mWakefulness=Asleep")).toBe("asleep")
    expect(parseWakefulness("  mWakefulness=Dreaming")).toBe("asleep")
  })

  it("falls back to Display Power state", () => {
    expect(parseWakefulness("Display Power: state=ON")).toBe("awake")
    expect(parseWakefulness("Display Power: state=OFF")).toBe("asleep")
  })

  it("returns unknown when neither signal is present", () => {
    expect(parseWakefulness("")).toBe("unknown")
    expect(parseWakefulness("something else entirely")).toBe("unknown")
  })
})
