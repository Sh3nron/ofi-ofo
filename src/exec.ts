import { spawn } from "node:child_process"
import type { ExecResult } from "./types.ts"

type ExecOptions = { timeoutMs?: number; input?: string | Uint8Array; maxBytes?: number }

/** Run a binary without a shell. Drain both streams even after the capture limit. */
export async function execFile(
  command: string,
  args: string[],
  options: ExecOptions = {}
): Promise<ExecResult> {
  const { stdout, ...result } = await execFileBytes(command, args, options)
  return { ...result, stdout: stdout.toString("utf8") }
}

export function execFileBytes(
  command: string,
  args: string[],
  options: ExecOptions = {}
): Promise<Omit<ExecResult, "stdout"> & { stdout: Buffer }> {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 500), 120_000)
  const maxBytes = Math.min(
    Math.max(options.maxBytes ?? 1024 * 1024, 4096),
    8 * 1024 * 1024
  )

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })
    } catch (error) {
      resolve({
        code: 127,
        stdout: Buffer.alloc(0),
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      })
      return
    }

    const capture = (stream: NodeJS.ReadableStream | null) => {
      const chunks: Buffer[] = []
      let bytes = 0
      stream?.on("data", (chunk: Buffer) => {
        if (bytes >= maxBytes) return
        const captured = chunk.subarray(0, maxBytes - bytes)
        chunks.push(captured)
        bytes += captured.length
      })
      return () => Buffer.concat(chunks, bytes)
    }
    const stdout = capture(child.stdout)
    const stderr = capture(child.stderr)
    let timedOut = false
    let spawnError: Error | undefined
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref()

    child.once("error", (error) => {
      spawnError = error
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({
        code: spawnError ? 127 : code ?? (timedOut ? 124 : 1),
        stdout: stdout(),
        stderr: spawnError?.message ?? stderr().toString("utf8"),
        timedOut,
      })
    })
    // A child can exit before reading stdin. Its exit status is reported above.
    child.stdin?.on("error", () => {})
    child.stdin?.end(options.input)
  })
}
