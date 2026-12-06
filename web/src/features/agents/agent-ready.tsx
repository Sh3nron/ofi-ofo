import * as React from "react"
import { Link } from "react-router"
import {
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  TriangleAlert,
} from "lucide-react"
import {
  Button,
  CodeBlock,
  CopyField,
  SegmentedControl,
  Tabs,
  TabPanel,
  copyText,
} from "@/components"
import { useEventSubscription } from "@/lib/events"
import { relativeTime } from "@/lib/format"
import { useToolTitles } from "@/lib/tool-labels"
import { cn } from "@/lib/utils"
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

      <Tabs
        idBase={baseId}
        aria-label="Client configuration"
        className="mt-4"
        tabs={APPS.map((entry) => ({ value: entry.id, label: entry.label }))}
        value={app}
        onValueChange={setApp}
      />

      <TabPanel
        idBase={baseId}
        value={app}
        active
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
      </TabPanel>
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
  const titles = useToolTitles()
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

  return (
    <div className="min-w-0">
      <div className="flex items-start gap-3 rounded-xl border border-warn/35 bg-warn-bg px-3.5 py-3 text-small text-warn-ink">
        <TriangleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
        <p>Copy this key now. You won't be able to see it again.</p>
      </div>

      <div className="mt-3">
        <CopyField
          value={token}
          displayValue={maskToken(token)}
          label="Copy agent key"
          copyLabel="Copy Key"
          copyVariant="primary"
          onCopied={() => {
            onCopied?.()
          }}
        />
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
              <span className="text-ink">{titles.label(firstCall.tool)}</span>{" "}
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
