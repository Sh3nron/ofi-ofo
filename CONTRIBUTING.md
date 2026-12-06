# Contributing to OFI OFO

[Docs index](docs/README.md) · [Code of Conduct](CODE_OF_CONDUCT.md) ·
[Security](SECURITY.md)

## Set up a development checkout

Use Node 26 (`nvm use`), Node 24, or Node 22.18 or later in the 22.x line. Install dependencies with `npm ci` so the checkout uses the committed lockfile. Update `package-lock.json` alongside any dependency changes.

For a local instance that does not use your regular gateway state or contact OpenTunnel:

```sh
export OFIOFO_DATA_DIR="$(mktemp -d)"
export OFIOFO_TUNNEL=0
npm run dev -- serve --bind 127.0.0.1
```

The dashboard is at <http://127.0.0.1:7420/>. If a gateway is already running, set `OFIOFO_PORT` and `OFIOFO_TUNNEL_PORT` to unused ports before starting the development instance.

## Find the right entry point

| Path | Responsibility |
| --- | --- |
| [`bin/ofi-ofo.mjs`](bin/ofi-ofo.mjs), [`src/main.ts`](src/main.ts) | CLI and process lifecycle |
| [`src/app.ts`](src/app.ts), [`src/store.ts`](src/store.ts) | Gateway wiring and persistent state |
| [`src/http/`](src/http/), [`src/mcp/`](src/mcp/) | HTTP routing, dashboard events, and MCP dispatch |
| [`src/tools/execute.ts`](src/tools/execute.ts), [`src/tools/registry.ts`](src/tools/registry.ts) | Shared MCP and REST tool execution and visibility |
| [`src/devices.ts`](src/devices.ts), [`src/exec.ts`](src/exec.ts) | Device access, ADB scan cache, and bounded subprocess execution |
| [`src/home/`](src/home/) | Named home targets, scoped adapters, and per-tool implementations |
| [`src/audit.ts`](src/audit.ts) | Bounded audit history and on-disk rotation |
| [`web/`](web/) | React dashboard sources (Vite, Tailwind, shadcn/ui) |
| [`src/web/`](src/web/) | Built dashboard output, committed and served by the gateway |
| [`install/`](install/) | Docker and Proxmox installers |

Runtime imports use explicit `.ts` extensions and `import type` for type-only imports. Node executes these files directly, so use TypeScript syntax that Node can erase. Tests live beside the code they cover, with end-to-end HTTP/MCP coverage in [`src/integration.test.ts`](src/integration.test.ts).

Read individual sections with `store.read("settings")` (or another state key).
Use `snapshot()` when a response needs a consistent view of several sections.
Keep tool permissions and call recording in the shared execution path so a
transport change doesn't change what a key can see or do.

## Develop the dashboard

The dashboard is a React 19 + TypeScript app in [`web/`](web/), built with Vite
and Tailwind CSS 4. Its build output is committed to [`src/web/`](src/web/)
because systemd and Docker installs run from source with
`npm ci --omit=dev` and no build step. Never edit files in `src/web/` by hand.

```sh
npm run web:install   # npm ci --prefix web
npm run web:dev       # Vite dev server with HMR
```

The dev server proxies `/api`, `/mcp` and `/v1` to a gateway. Run one against a
throwaway data directory, on ports that do not collide with your real gateway:

```sh
export OFIOFO_DATA_DIR="$(mktemp -d)"
export OFIOFO_TUNNEL=0
OFIOFO_BIND=127.0.0.1 OFIOFO_PORT=7499 node src/main.ts serve
OFO_GATEWAY_PORT=7499 OFO_VITE_PORT=5173 npm run web:dev
```

Open the Vite URL (default <http://127.0.0.1:5173/>). The session cookie is
`SameSite=Strict`, which still works through the proxy because the browser sees
one origin. Print the first-run token with
`OFIOFO_DATA_DIR="$OFIOFO_DATA_DIR" node src/main.ts setup-token`.

Dashboard code follows one design system:

- Colors, spacing, type, radii, shadows and motion come from semantic CSS
  tokens in `web/src/styles/` (`--surface`, `--ink`, `--accent`, `--chart-1…6`).
  Themes swap primitives; feature code must not use raw hex/rgb/hsl values,
  arbitrary Tailwind color values, or inline visual styles.
- Reusable components live in `web/src/components/` (shadcn primitives in
  `components/ui/`, chart wrappers in `components/charts/`). Add a variant to a
  shared component instead of overriding it in a feature.
- `npm run web:check` runs the TypeScript check and
  `npm --prefix web run lint:design`, which fails on raw colors or inline
  visual styles in `web/src/features/`.

Before committing a UI change, rebuild and commit the output:

```sh
npm run web:build       # writes src/web (hashed assets, index.html, theme-init.js, favicon)
npm run check:web-build # builds into a temp dir and compares it with src/web
```

`check:web-build` fails with `src/web is stale: run npm run web:build` when the
committed build does not match the sources. Vite output is deterministic, so a
fresh checkout reproduces it byte for byte. `npm run check` stays server-only
and works without web dependencies; use `npm run check:all` to run the root
checks, the web check and the stale-build check together.

## Before opening a pull request

- Run `npm run check`. Use `npm test -- src/path/to/file.test.ts` to iterate on one test file. If you changed the dashboard, run `npm run check:all` (or at least `npm run web:check` and `npm run check:web-build`) and commit the rebuilt `src/web/`.
- If you change an installer, run `shellcheck install/*.sh .github/scripts/smoke-systemd.sh`. CI checks Bash syntax and runs ShellCheck.
- If you change deployment files, run `docker compose config --quiet` and smoke-test the image on a Linux Docker host. Use a fresh Compose project or volume to avoid changing an existing installation.
- Include a short description of the behavior change and how you verified it. Remove setup tokens, bearer keys, device addresses, and other sensitive data from logs and screenshots.

CI runs on pull requests, pushes to `main`, and manual dispatches. It checks the advertised Node release lines, runs the gateway CLI and the browser companion entry points, and tests the browser and Python desktop companions using fixtures. A separate dashboard job installs `web/` dependencies from its lockfile, typechecks and design-lints the sources, builds into a temp directory and fails if the committed `src/web/` differs (then builds in place to prove the documented command works). CI also checks Docker Compose and the systemd guest installer. Both deployment checks bind the dashboard to loopback and disable OpenTunnel.

The systemd smoke test installs and reinstalls on a disposable GitHub-hosted Ubuntu 24.04 VM. On pushes to `main` and manual runs, it downloads the raw installer and source archive at the workflow commit. Pull requests and forks use the installer and a Git archive from the checked-out commit instead. To reproduce that path on a **fresh, disposable Debian or Ubuntu systemd VM**, from the checkout run:

```sh
archive="$(mktemp)"
git archive --format=tar.gz --prefix=ofi-ofo/ -o "$archive" HEAD
bash .github/scripts/smoke-systemd.sh install/proxmox-install.sh "$(git rev-parse HEAD)" "$archive"
rm -f "$archive"
```

For the guest installer itself, `OFIOFO_ARCHIVE` is an opt-in absolute path to a trusted local gzip tar archive with a single top-level source directory. As with the GitHub path, the installer runs as root and installs dependencies from that source; use an archive you trust. With `OFIOFO_ARCHIVE` unset it uses the GitHub archive URL for `OFIOFO_REF` (default `main`). The smoke test supplies its own environment file, so it does not exercise default config generation, OpenTunnel registration, Proxmox provisioning, Debian package differences, or real workstation/browser access.

`Release gate` is the stable aggregate CI status: its dependencies must all succeed. Requiring that status for merges is a separate GitHub branch protection or ruleset setting.

## Reporting security issues

Do not open a public issue for a vulnerability. Use
[private vulnerability reporting](https://github.com/Sh3nron/ofi-ofo/security/advisories/new)
as described in [SECURITY.md](SECURITY.md).
