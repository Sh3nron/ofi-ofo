#!/usr/bin/env node
import("../src/main.ts").catch((error) => {
  process.stderr.write(`ofi-ofo: ${error?.stack ?? error}\n`)
  process.exit(1)
})
