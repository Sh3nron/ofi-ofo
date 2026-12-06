import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { parseCliArgs } from "./cli-args.ts"

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function cli(...args: string[]) {
  dir ??= mkdtempSync(join(tmpdir(), "ofi-ofo-cli-"))
  return spawnSync(process.execPath, ["bin/ofi-ofo.mjs", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, OFIOFO_DATA_DIR: dir, OFIOFO_TUNNEL: "0" },
    encoding: "utf8",
    timeout: 20_000,
  })
}

it("treats a leading flag as the default serve command", () => {
  expect(parseCliArgs([])).toEqual({ command: "serve", rest: [] })
  expect(parseCliArgs(["--bind", "127.0.0.1"])).toEqual({
    command: "serve",
    rest: ["--bind", "127.0.0.1"],
  })
  expect(parseCliArgs(["--port", "7420"])).toEqual({
    command: "serve",
    rest: ["--port", "7420"],
  })
  expect(parseCliArgs(["serve", "--bind", "127.0.0.1"])).toEqual({
    command: "serve",
    rest: ["--bind", "127.0.0.1"],
  })
  expect(parseCliArgs(["--help"])).toEqual({ command: "--help", rest: [] })
  expect(parseCliArgs(["status"])).toEqual({ command: "status", rest: [] })
})

it("starts the gateway for a leading --bind/--port", async () => {
  dir = mkdtempSync(join(tmpdir(), "ofi-ofo-cli-"))
  const freePort = () => new Promise<number>((resolve) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const value = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(value))
    })
  })
  const port = await freePort()
  const tunnelPort = await freePort()
  const child = spawn(
    process.execPath,
    ["bin/ofi-ofo.mjs", "--bind", "127.0.0.1", "--port", String(port)],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OFIOFO_DATA_DIR: dir,
        OFIOFO_TUNNEL: "0",
        OFIOFO_TUNNEL_PORT: String(tunnelPort),
      },
      stdio: "ignore",
    }
  )
  try {
    let healthy = false
    for (let attempt = 0; attempt < 100 && !healthy; attempt += 1) {
      try {
        healthy = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    expect(healthy).toBe(true)
  } finally {
    const exited = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code))
    )
    child.kill("SIGTERM")
    expect(await exited).toBe(0)
  }
})

it("prints help including every documented environment variable", () => {
  const result = cli("--help")
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("OFIOFO_DATA_DIR")
  expect(result.stdout).toContain("OFIOFO_PUBLIC_URL")
  expect(result.stdout).toContain("key create <name>")
})

it("prints help instead of serving when --help follows a flag", () => {
  const result = cli("--bind", "127.0.0.1", "--help")
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("Usage:")
  expect(result.stdout).not.toContain("dashboard on")
})

it("rejects an unknown command with a clear error and exit 1", () => {
  const result = cli("nonsense")
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('unknown command "nonsense"')
  expect(result.stdout).toContain("Usage:")
})

it("rejects an invalid --role instead of silently granting operator", () => {
  const result = cli("key", "create", "bad", "--role", "superuser", "--tools", "system_info")
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("--role must be operator or viewer")
  expect(cli("key", "list").stdout).toBe("")
})

it("rejects an empty or unknown --tools list", () => {
  let result = cli("key", "create", "empty", "--tools", "")
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("--tools needs at least one tool name")

  result = cli("key", "create", "typo", "--tools", "sys_info")
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("Unknown tool(s): sys_info")
  expect(cli("key", "list").stdout).toBe("")
})

it("creates and lists a scoped key", () => {
  const result = cli("key", "create", "viewer", "--role", "viewer", "--tools", "system_info,ssh_read")
  expect(result.status).toBe(0)
  expect(result.stdout).toMatch(/Token \(shown once\):\nofo_key_[^.]+\./)
  const listed = cli("key", "list")
  expect(listed.stdout).toContain("viewer  active  system_info,ssh_read")
})
