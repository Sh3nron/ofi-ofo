import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "./index.css"
import { AppProviders } from "./app/providers"
import { AppRoutes } from "./app/routes"

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root element")

// The data router in app/routes.tsx owns the auth gate (it needs the router
// context), so main only mounts providers and the router.
createRoot(root).render(
  <StrictMode>
    <AppProviders>
      <AppRoutes />
    </AppProviders>
  </StrictMode>
)
