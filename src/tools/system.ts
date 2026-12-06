import { arch, hostname, platform, release, uptime } from "node:os"
import { VERSION } from "../store.ts"
import type { ToolDefinition } from "../types.ts"
import { schema } from "./validate.ts"

export const tools: ToolDefinition[] = [
  {
    name: "system_info",
    title: "Check the gateway",
    description:
      "Report the gateway host's hostname, operating system platform and " +
      "release, CPU architecture, uptime and Node version. Use it to " +
      "confirm which machine is running the gateway, or when diagnosing " +
      "reachability and compatibility problems. It is read-only: it does " +
      "not list environment variables, secrets, files, processes or " +
      "network interfaces, and it changes nothing.",
    effect: "read",
    tags: ["system"],
    inputSchema: schema({}),
    async run(_ctx, _input) {
      return {
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        release: release(),
        uptimeSeconds: Math.round(uptime()),
        node: process.versions.node,
        gatewayVersion: VERSION,
      }
    },
  },
]
