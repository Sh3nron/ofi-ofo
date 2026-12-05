/** Thrown by a tool's argument parser; the executor turns it into `invalid`. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ToolInputError"
  }
}

type Common = {
  required?: boolean
  description?: string
}

export function str(
  input: Record<string, unknown>,
  key: string,
  options: Common & {
    min?: number
    max?: number
    pattern?: RegExp
    values?: readonly string[]
    fallback?: string
  } = {}
): string {
  const value = input[key]
  if (value === undefined || value === null || value === "") {
    if (options.required === false || options.fallback !== undefined) {
      if (options.fallback !== undefined) return options.fallback
      return ""
    }
    throw new ToolInputError(`${key} is required`)
  }
  if (typeof value !== "string")
    throw new ToolInputError(`${key} must be a string`)
  const trimmed = value.trim()
  if (options.min !== undefined && trimmed.length < options.min) {
    throw new ToolInputError(
      `${key} must be at least ${options.min} characters`
    )
  }
  if (options.max !== undefined && trimmed.length > options.max) {
    throw new ToolInputError(`${key} must be at most ${options.max} characters`)
  }
  if (options.pattern && !options.pattern.test(trimmed)) {
    throw new ToolInputError(`${key} has an unexpected format`)
  }
  if (options.values && !options.values.includes(trimmed)) {
    throw new ToolInputError(
      `${key} must be one of: ${options.values.join(", ")}`
    )
  }
  return trimmed
}

export function num(
  input: Record<string, unknown>,
  key: string,
  options: Common & {
    min?: number
    max?: number
    integer?: boolean
    fallback?: number
  } = {}
): number {
  const value = input[key]
  if (value === undefined || value === null) {
    if (options.fallback !== undefined) return options.fallback
    if (options.required === false) return 0
    throw new ToolInputError(`${key} is required`)
  }
  const parsed = typeof value === "string" ? Number(value) : value
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) {
    throw new ToolInputError(`${key} must be a number`)
  }
  if (options.integer && !Number.isInteger(parsed)) {
    throw new ToolInputError(`${key} must be a whole number`)
  }
  if (options.min !== undefined && parsed < options.min) {
    throw new ToolInputError(`${key} must be at least ${options.min}`)
  }
  if (options.max !== undefined && parsed > options.max) {
    throw new ToolInputError(`${key} must be at most ${options.max}`)
  }
  return parsed
}

export function bool(
  input: Record<string, unknown>,
  key: string,
  options: Common & { fallback?: boolean } = {}
): boolean {
  const value = input[key]
  if (value === undefined || value === null) {
    if (options.fallback !== undefined) return options.fallback
    if (options.required === false) return false
    throw new ToolInputError(`${key} is required`)
  }
  if (typeof value !== "boolean")
    throw new ToolInputError(`${key} must be true or false`)
  return value
}

export function list(
  input: Record<string, unknown>,
  key: string,
  options: Common & { max?: number } = {}
): unknown[] {
  const value = input[key]
  if (value === undefined || value === null) {
    if (options.required === false) return []
    throw new ToolInputError(`${key} is required`)
  }
  if (!Array.isArray(value)) throw new ToolInputError(`${key} must be a list`)
  if (options.max !== undefined && value.length > options.max) {
    throw new ToolInputError(`${key} must have at most ${options.max} items`)
  }
  return value
}

export function record(
  input: Record<string, unknown>,
  key: string,
  options: Common & { maxKeys?: number } = {}
): Record<string, unknown> {
  const value = input[key]
  if (value === undefined || value === null) {
    if (options.required === false) return {}
    throw new ToolInputError(`${key} is required`)
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError(`${key} must be an object`)
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (options.maxKeys !== undefined && entries.length > options.maxKeys) {
    throw new ToolInputError(`${key} has too many entries`)
  }
  return value as Record<string, unknown>
}

export function assertObject(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ToolInputError("arguments must be an object")
  }
  return input as Record<string, unknown>
}

/** Adds `additionalProperties: false` and the required names a tool used. */
export function schema(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }
}

export function stringProperty(
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type: "string", description, ...extra }
}

export function numberProperty(
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type: "number", description, ...extra }
}

export function booleanProperty(
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type: "boolean", description, ...extra }
}

export function objectProperty(
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type: "object", description, ...extra }
}
