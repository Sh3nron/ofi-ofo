import * as React from "react"
import { Link } from "react-router"
import {
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  TriangleAlert,
} from "lucide-react"
import { Button, CodeBlock, SegmentedControl } from "@/components"
import { useEventSubscription } from "@/lib/events"
import { relativeTime } from "@/lib/format"
import { cn } from "@/lib/utils"
import { copyText } from "./clipboard"
import { useConnectInfo } from "./data"
import { maskToken } from "./model"

const APPS = [
  { id: "claude", label: "Claude Desktop" },
  { id: "cursor", label: "Cursor" },
  { id: "curl", label: "curl" },
  { id: "other", label: "Other MCP app" },
] as const

type AppId = (typeof APPS)[number]["id"]
type Source = "lan" | "internet"

function secondsAgo(at: number): string {
  const seconds = Math.max(1, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"} ago`
  return relativeTime(at)
}

function snippetFor(app: AppId, url: string, token: string | null): string {
  const authorization = token ? `Bearer ${token}` : "Bearer <your agent key>"
  if (app === "curl") {
    return [
      `curl -s '${url}' \\`,
      `  -H 'Authorization: ${authorization}' \\`,
      `  -H 'content-type: application/json' \\`,
      `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    ].join("\n")
  }
  if (app === "other") {
    return JSON.stringify(
      {
        name: "ofi-ofo",
        transport: "streamable-http",
        url,
        headers: { Authorization: authorization },
      },
      null,
      2
    )
  }
  return JSON.stringify(
    {
      mcpServers: {
        "ofi-ofo": {
          url,
          headers: { Authorization: authorization },
        },
      },
    },
    null,
    2
  )
}

function instructionFor(app: AppId): string {
  switch (app) {
    case "claude":
      return "Paste into Claude Desktop › Settings › Developer › Edit Config, then restart it."
    case "cursor":
      return "Paste into ~/.cursor/mcp.json, then restart Cursor."
    case "curl":
      return "Run this in a terminal to check that the key works."
    case "other":
      return "Any app that supports Streamable HTTP can use this URL and header."
  }
}

/* ── Connect snippets (also used on the detail page, without the secret) ── */

export function ConnectSnippets({ token }: { token: string | null }) {
  const connect = useConnectInfo()
  const baseId = React.useId()
  const [source, setSource] = React.useState<Source>("lan")
  const [app, setApp] = React.useState<AppId>("claude")
  const [copied, setCopied] = React.useState(false)
  const tabs = React.useRef<Array<HTMLButtonElement | null>>([])

  const lanUrl = connect.data?.lanMcpUrl ?? "http://your-gateway:7420/mcp"
  const publicUrl = connect.data?.publicMcpUrl ?? null
  const url = source === "internet" && publicUrl ? publicUrl : lanUrl
  const code = snippetFor(app, url, token)
  const instruction = instructionFor(app)

  async function copyAll() {
    if (await copyText(`${instruction}\n\n${code}`)) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    }
  }

  function onTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = APPS.findIndex((entry) => entry.id === app)
    let next = index
    if (event.key === "ArrowRight") next = (index + 1) % APPS.length
    else if (event.key === "ArrowLeft") next = (index - 1 + APPS.length) % APPS.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = APPS.length - 1
    else return
    event.preventDefault()
    const target = APPS[next]
    if (!target) return
    setApp(target.id)
    tabs.current[next]?.focus()
  }

  return (
    <div className="min-w-0">
      <div className="mb-1.5 text-small font-semibold text-ink-2">Connect from</div>
      <SegmentedControl<Source>
        aria-label="Connect from"
        options={[
          { value: "lan", label: "This network" },
          {
            value: "internet",
            label: "Internet",
            disabled: !publicUrl,
          },
        ]}
        value={source}
        onValueChange={setSource}
      />
      {!publicUrl ? (
        <p className="mt-1.5 text-caption text-ink-2">
          Internet needs Remote access.{" "}
          <Link
            to="/settings/remote-access"
            className="font-semibold text-brand-2 hover:underline"
          >
            Turn on Remote access
          </Link>
        </p>
      ) : null}

      <div
        role="tablist"
        aria-label="Client configuration"
        onKeyDown={onTabKeyDown}
        className="mt-4 flex gap-1 overflow-x-auto border-b border-line"
      >
        {APPS.map((entry, index) => {
          const selected = entry.id === app
          return (
            <button
              key={entry.id}
              ref={(node) => {
                tabs.current[index] = node
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${entry.id}`}
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${entry.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setApp(entry.id)}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-small font-semibold whitespace-nowrap transition-colors",
                selected
                  ? "border-brand text-ink"
                  : "border-transparent text-ink-2 hover:text-ink"
              )}
            >
              {entry.label}
            </button>
          )
        })}
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-${app}`}
        aria-labelledby={`${baseId}-tab-${app}`}
        className="mt-3 min-w-0"
      >
        <CodeBlock code={code} language="json" copyLabel="Copy configuration" />
        <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
          <p className="min-w-0 flex-1 text-caption text-ink-2">{instruction}</p>
          <Button variant="outline" size="sm" onClick={() => void copyAll()}>
            {copied ? (
              <Check className="size-3.5 text-ok-ink" aria-hidden />
            ) : (
              <Copy className="size-3.5" aria-hidden />
            )}
            <span aria-live="polite">{copied ? "Copied" : "Copy All"}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}

/* ── One-time secret + live first-call check ── */

export interface AgentReadyPanelProps {
  agentName: string
  keyId: string
  token: string
  onCopied?: () => void
}

/**
 * Step 3 of New Agent and the Replace Key result: the token is shown once,
 * with ready-to-paste configs and a check that turns green on the first call.
 */
export function AgentReadyPanel({
  agentName,
  keyId,
  token,
  onCopied,
}: AgentReadyPanelProps) {
  const [copied, setCopied] = React.useState(false)
  const [firstCall, setFirstCall] = React.useState<{
    tool: string
    at: number
  } | null>(null)

  useEventSubscription("audit", (event) => {
    if (event.keyId !== keyId) return
    setFirstCall((current) =>
      current ?? { tool: event.tool ?? "a tool", at: event.at ?? Date.now() }
    )
  })

  async function copyKey() {
    if (await copyText(token)) {
      setCopied(true)
      onCopied?.()
      window.setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div className="min-w-0">
      <div className="flex items-start gap-3 rounded-xl border border-warn/35 bg-warn-bg px-3.5 py-3 text-small text-warn-ink">
        <TriangleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
        <p>Copy this key now. You won't be able to see it again.</p>
      </div>

      <div className="mt-3 flex min-h-12 items-center gap-2 rounded-xl border border-line bg-surface-inset py-2 pr-2 pl-4">
        <span className="mono min-w-0 flex-1 truncate text-ink">
          {maskToken(token)}
        </span>
        <Button variant="primary" size="sm" onClick={() => void copyKey()}>
          {copied ? (
            <Check className="size-4" aria-hidden />
          ) : (
            <Copy className="size-4" aria-hidden />
          )}
          <span aria-live="polite">{copied ? "Copied" : "Copy Key"}</span>
        </Button>
      </div>

      <div className="mt-4">
        <ConnectSnippets token={token} />
      </div>

      <div
        aria-live="polite"
        className={cn(
          "mt-4 flex items-start gap-3 rounded-xl border px-3.5 py-3",
          firstCall ? "border-ok/35 bg-ok-bg" : "border-line bg-surface-2"
        )}
      >
        {firstCall ? (
          <CheckCircle2 className="mt-0.5 size-5 flex-none text-ok-ink" aria-hidden />
        ) : (
          <Loader2
            className="mt-0.5 size-5 flex-none animate-spin text-brand-2"
            aria-hidden
          />
        )}
        <div className="min-w-0">
          {firstCall ? (
            <p className="text-small text-ink">
              <span className="font-semibold">Connected</span> · {agentName}{" "}
              called{" "}
              <span className="mono text-ink">{firstCall.tool}</span>{" "}
              {secondsAgo(firstCall.at)}.
            </p>
          ) : (
            <>
              <p className="font-semibold text-ink">
                Waiting for the first request…
              </p>
              <p className="text-small text-ink-2">
                Restart the app, then ask it to use one of your devices.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
