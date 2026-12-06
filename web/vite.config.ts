import { fileURLToPath, URL } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const GATEWAY = `http://127.0.0.1:${process.env.OFO_GATEWAY_PORT ?? "7499"}`

// https://vite.dev/config/
export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    port: Number(process.env.OFO_VITE_PORT ?? 5173),
    strictPort: true,
    // Same-origin in development, like production. The dashboard cookie is
    // SameSite=Strict, which still works because the browser sees one origin.
    proxy: {
      "/api": {
        target: GATEWAY,
        changeOrigin: false,
        // SSE (/api/events) must stream instead of being buffered.
        configure(proxy) {
          proxy.on("proxyReq", (request) => {
            request.setHeader("accept-encoding", "identity")
          })
        },
      },
      "/mcp": { target: GATEWAY, changeOrigin: false },
      "/v1": { target: GATEWAY, changeOrigin: false },
    },
  },
  build: {
    // Production output is served by src/http/static.ts. Phase C removes the
    // old vanilla files; until then emptyOutDir stays false so this build does
    // not delete them.
    outDir: "../src/web",
    emptyOutDir: false,
    sourcemap: false,
  },
})
