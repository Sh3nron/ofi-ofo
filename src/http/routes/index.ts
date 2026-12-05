import type { Route } from "../http.ts"
import { adminRoutes } from "./admin.ts"
import { authRoutes } from "./auth.ts"
import { deviceRoutes } from "./devices.ts"
import { keyRoutes } from "./keys.ts"
import { mcpRoutes } from "./mcp.ts"
import { setupRoutes } from "./setup.ts"
import { tunnelRoutes } from "./tunnel.ts"
import { v1Routes } from "./v1.ts"

export const routes: Route[] = [
  ...setupRoutes,
  ...authRoutes,
  ...keyRoutes,
  ...deviceRoutes,
  ...adminRoutes,
  ...tunnelRoutes,
  ...v1Routes,
  ...mcpRoutes,
]
