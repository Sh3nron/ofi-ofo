import { tools as adb } from "./adb.ts"
import { tools as homeAssistant } from "./homeassistant.ts"
import { tools as http } from "./http.ts"
import { tools as network } from "./network.ts"
import { tools as system } from "./system.ts"
import type { ToolDefinition } from "../types.ts"

export const allTools: ToolDefinition[] = [
  ...system,
  ...network,
  ...http,
  ...adb,
  ...homeAssistant,
]
