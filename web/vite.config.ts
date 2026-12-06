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
    // Production output is served by src/http/static.ts and committed, because
    // installers and Docker run from source with `npm ci --omit=dev` and no
    // build step. emptyOutDir clears stale hashed assets on every build;
    // src/web contains build output only, so nothing else can be removed.
    // OFO_WEB_OUT_DIR lets `npm run check:web-build` build into a temp dir.
    outDir: process.env.OFO_WEB_OUT_DIR ?? "../src/web",
    emptyOutDir: true,
    sourcemap: false,
    // Rolldown (Vite 8) manual vendor chunks. Lazy routes already split the
    // screens; these groups keep the shared vendor code in cacheable chunks
    // instead of one >500 kB entry chunk.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "router-query",
              test: /node_modules[\\/](react-router|@tanstack|@remix-run)[\\/]/,
            },
            {
              name: "charts",
              test: /node_modules[\\/](d3-[^\\/]+|@visx|motion|framer-motion|@number-flow)[\\/]/,
            },
            {
              name: "ui",
              test: /node_modules[\\/](radix-ui|@radix-ui|sonner|cmdk|lucide-react|class-variance-authority|clsx|tailwind-merge)[\\/]/,
            },
          ],
        },
      },
    },
  },
})
