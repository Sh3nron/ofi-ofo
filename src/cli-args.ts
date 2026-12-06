/**
 * Parse the CLI's leading command. A leading flag means the default `serve`
 * command, so `ofi-ofo --bind 127.0.0.1` (and `npm start -- --bind ...`)
 * starts the gateway instead of treating the flag as a command name.
 */
export function parseCliArgs(argv: readonly string[]): {
  command: string
  rest: string[]
} {
  const [first, ...tail] = argv
  if (first === undefined) return { command: "serve", rest: [] }
  if (first === "help" || first === "--help" || first === "-h") {
    return { command: first, rest: tail }
  }
  if (first.startsWith("-")) return { command: "serve", rest: [...argv] }
  return { command: first, rest: tail }
}
