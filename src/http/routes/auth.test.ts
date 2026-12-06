import { describe, expect, it } from "vitest"
import { isValidPassword, isValidUsername } from "./auth.ts"
import { parseKeyTools, publicKey } from "./keys.ts"
import { isLoopbackAddress } from "./setup.ts"

describe("isValidUsername", () => {
  it("accepts usernames in the allowed shape", () => {
    expect(isValidUsername("al-ia_1.2")).toBe(true)
  })

  it("rejects short, long and spaced usernames", () => {
    expect(isValidUsername("a")).toBe(false)
    expect(isValidUsername("a".repeat(41))).toBe(false)
    expect(isValidUsername("two words")).toBe(false)
    expect(isValidUsername(42)).toBe(false)
  })
})

describe("isValidPassword", () => {
  it("accepts passwords from 10 to 200 characters", () => {
    expect(isValidPassword("1234567890")).toBe(true)
    expect(isValidPassword("x".repeat(200))).toBe(true)
  })

  it("rejects passwords outside that range", () => {
    expect(isValidPassword("short")).toBe(false)
    expect(isValidPassword("x".repeat(201))).toBe(false)
    expect(isValidPassword(undefined)).toBe(false)
  })
})

describe("isLoopbackAddress", () => {
  it("recognises the loopback spellings", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("::1")).toBe(true)
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("192.168.1.5")).toBe(false)
  })
})

describe("parseKeyTools", () => {
  const known = ["system_info", "network_probe"]

  it('accepts "*", known lists and the empty list', () => {
    expect(parseKeyTools("*", known)).toBe("*")
    expect(parseKeyTools(["system_info"], known)).toEqual(["system_info"])
    expect(parseKeyTools([], known)).toEqual([])
  })

  it("rejects unknown or duplicate tools and non-arrays", () => {
    expect(parseKeyTools(["nope"], known)).toBeNull()
    expect(parseKeyTools([42], known)).toBeNull()
    expect(parseKeyTools(["system_info", "system_info"], known)).toBeNull()
  })
})

describe("publicKey", () => {
  it("never exposes the hash or the prefix", () => {
    const key = publicKey({
      id: "key_1",
      name: "Desktop assistant",
      prefix: "ofo_key_1",
      hash: "scrypt$secret",
      role: "operator",
      tools: "*",
      createdAt: 123,
    })
    expect(key).toEqual({
      id: "key_1",
      name: "Desktop assistant",
      role: "operator",
      tools: "*",
      createdAt: 123,
    })
    expect(key).not.toHaveProperty("hash")
    expect(key).not.toHaveProperty("prefix")
  })
})
