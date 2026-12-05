import type { Route } from "../http.ts"
import { adminRoutes } from "./admin.ts"
import { desktopRoutes } from "../../desktop/routes.ts"
import { authRoutes } from "./auth.ts"
import { deviceRoutes } from "./devices.ts"
import { homeRoutes } from "./home.ts"
import { keyRoutes } from "./keys.ts"
import { mcpRoutes } from "./mcp.ts"
import { setupRoutes } from "./setup.ts"
import { sshRoutes } from "./ssh.ts"
import { tunnelRoutes } from "./tunnel.ts"
import { v1Routes } from "./v1.ts"
import { workspaceRoutes } from "./workspace.ts"

export const routes: Route[] = [
  ...setupRoutes,
  ...authRoutes,
  ...keyRoutes,
  ...deviceRoutes,
  ...desktopRoutes,
  ...homeRoutes,
  ...sshRoutes,
  ...adminRoutes,
  ...workspaceRoutes,
  ...tunnelRoutes,
  ...v1Routes,
  ...mcpRoutes,
]
