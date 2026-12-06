import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "./index.css"
import { AppProviders } from "./app/providers"
import { AuthGate } from "./app/auth-gate"
import { AppRoutes } from "./app/routes"

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root element")

createRoot(root).render(
  <StrictMode>
    <AppProviders>
      <AuthGate>
        <AppRoutes />
      </AuthGate>
    </AppProviders>
  </StrictMode>
)
