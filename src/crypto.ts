import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"

const scryptAsync = promisify(scrypt) as (
  secret: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number }
) => Promise<Buffer>

/** URL-safe secret, e.g. an API key or device token body. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url")
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`
}

/** Fast, non-secret hash for lookups (session ids, enrollment codes). */
export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/**
 * scrypt hash in a self-describing string, so parameters can change later
 * without breaking existing secrets: `scrypt$16384$8$1$<salt>$<hash>`.
 */
export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16)
  const key = (await scryptAsync(secret, salt, 32, {
    N: 16_384,
    r: 8,
    p: 1,
  })) as Buffer
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${key.toString("base64url")}`
}

export async function verifySecret(
  secret: string,
  stored: string
): Promise<boolean> {
  const parts = stored.split("$")
  if (parts.length !== 6 || parts[0] !== "scrypt") return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r)) return false
  if (!Number.isSafeInteger(p)) return false
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(parts[4], "base64url")
    expected = Buffer.from(parts[5], "base64url")
  } catch {
    return false
  }
  if (salt.length === 0 || expected.length === 0) return false
  const actual = (await scryptAsync(secret, salt, expected.length, {
    N,
    r,
    p,
    maxmem: 128 * N * r * 2,
  })) as Buffer
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function expectedToken(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

/** Constant-time string comparison for short tokens. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
