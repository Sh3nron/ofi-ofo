import { expect, it } from "vitest"
import { execFile } from "./exec.ts"

it("caps subprocess output by bytes and still drains both streams", async () => {
  const result = await execFile(
    process.execPath,
    ["-e", 'process.stdout.write("é".repeat(50_000)); process.stderr.write("x".repeat(100_000))'],
    { maxBytes: 4096 }
  )

  expect(result.code).toBe(0)
  expect(result.timedOut).toBe(false)
  expect(result.stdout).toBe("é".repeat(2048))
  expect(result.stderr).toBe("x".repeat(4096))
})
