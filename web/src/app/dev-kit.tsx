import * as React from "react"
import {
  Bot,
  Database,
  HardDrive,
  KeyRound,
  MonitorSmartphone,
  Plus,
  Printer,
  ShieldCheck,
  Tv,
  Wifi,
} from "lucide-react"
import { formatNumber } from "@/lib/format"
import { useTheme, type ColorScheme, type ThemeName } from "@/lib/theme"
import {
  ActivityAreaChart,
  Button,
  Card,
  CardHeader,
  Checkbox,
  Chip,
  CodeBlock,
  ConfirmDialog,
  CopyField,
  DeviceRing,
  EmptyState,
  Field,
  FieldGroup,
  FileField,
  IconTile,
  ListGroup,
  ListRow,
  PageHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaveBar,
  SegmentedControl,
  Sheet,
  SkeletonCard,
  SkeletonChart,
  SkeletonList,
  SkeletonStats,
  Sparkline,
  StatusPill,
  Switch,
  TabPanel,
  Tabs,
  Textarea,
  toast,
  toastError,
  toastInfo,
  toastSuccess,
  toastUndo,
  type ActivityPoint,
} from "@/components"

const BUTTON_VARIANTS = [
  "primary",
  "white",
  "outline",
  "ghost",
  "danger",
  "danger-fill",
] as const
const BUTTON_SIZES = ["sm", "md", "lg"] as const

type Palette = `${ThemeName}-${ColorScheme}`

const PALETTES: Array<{ value: Palette; label: string; theme: ThemeName; scheme: ColorScheme }> = [
  { value: "violet-dark", label: "Violet dark", theme: "violet", scheme: "dark" },
  { value: "violet-light", label: "Violet light", theme: "violet", scheme: "light" },
  { value: "neutral-dark", label: "Neutral dark", theme: "neutral", scheme: "dark" },
  { value: "neutral-light", label: "Neutral light", theme: "neutral", scheme: "light" },
]

function makeActivity(): ActivityPoint[] {
  const points: ActivityPoint[] = []
  const now = new Date()
  now.setMinutes(0, 0, 0)
  for (let index = 47; index >= 0; index -= 1) {
    const wave = Math.sin(index / 5) * 16 + Math.cos(index / 3) * 8
    points.push({
      date: new Date(now.getTime() - index * 30 * 60_000),
      calls: Math.max(12, Math.round(58 + wave + (index % 7) * 2)),
      errors: Math.max(0, Math.round(2 + Math.cos(index / 4) * 2)),
    })
  }
  return points
}

const ACTIVITY = makeActivity()
const SPARK = [12, 18, 14, 22, 26, 21, 28, 34, 30, 38, 42, 37, 46]

export default function DevKit() {
  const { theme, scheme, options } = useTheme()
  const [palette, setPalette] = React.useState<Palette>(
    `${theme}-${scheme}` as Palette
  )
  const [segment, setSegment] = React.useState("24H")
  const [perm, setPerm] = React.useState("control")
  const [checks, setChecks] = React.useState<Record<string, boolean | "indeterminate">>({
    tv: true,
    home: "indeterminate",
    nas: false,
  })
  const [sheetOpen, setSheetOpen] = React.useState(false)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [kitTab, setKitTab] = React.useState<"access" | "activity">("access")
  const [kitSwitch, setKitSwitch] = React.useState(true)
  const [kitFile, setKitFile] = React.useState<File | null>(null)

  const selected = PALETTES.find((entry) => entry.value === palette) ?? PALETTES[0]!

  React.useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = selected.theme
    root.dataset.scheme = selected.scheme
    root.dataset.forcedScheme = "1"
    return () => {
      delete root.dataset.forcedScheme
      root.dataset.theme = theme
      root.dataset.scheme = scheme
    }
  }, [selected, theme, scheme])

  return (
    <div className="app-frame">
      <div className="app-shell">
        <PageHeader
          title="Design system kit"
          subtitle="Every shared component, token and chart — in all four palettes."
          actions={
            <SegmentedControl
              aria-label="Preview palette"
              options={PALETTES.map((entry) => ({ value: entry.value, label: entry.label }))}
              value={palette}
              onValueChange={(value) => setPalette(value as Palette)}
            />
          }
        />

        <div className="mb-5 flex flex-wrap items-center gap-2 text-caption text-ink-2">
          <Chip appearance="solid">
            <span className="size-2 rounded-full bg-brand" aria-hidden />
            {selected.label}
          </Chip>
          <span>
            Theme choice: {options.map((entry) => entry.label).join(" / ")} · light/dark follows the OS
          </span>
        </div>

        <div className="grid items-start gap-5 xl:grid-cols-2">
          <Card>
            <CardHeader title="Buttons" subtitle="One prominent button per view, trailing side" />
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button variant="primary">Create Agent</Button>
              <Button variant="white">White</Button>
              <Button variant="outline">Outline</Button>
              <Button variant="ghost">Ghost</Button>
              <Button variant="danger">Revoke Key…</Button>
              <Button variant="danger-fill">Revoke</Button>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <Button size="sm" variant="primary">Small</Button>
              <Button loading variant="primary">Saving…</Button>
              <Button size="icon" variant="outline" aria-label="Add">
                <Plus className="size-4" aria-hidden />
              </Button>
              <Button disabled>Disabled</Button>
            </div>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader
              title="Button matrix"
              subtitle="Every variant × size — readable labels in all four palettes"
            />
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[620px] border-collapse text-left">
                <thead>
                  <tr className="text-caption text-ink-2">
                    <th scope="col" className="pb-2 pr-4 font-medium">Variant</th>
                    <th scope="col" className="pb-2 pr-4 font-medium">Small</th>
                    <th scope="col" className="pb-2 pr-4 font-medium">Medium</th>
                    <th scope="col" className="pb-2 font-medium">Large</th>
                  </tr>
                </thead>
                <tbody>
                  {BUTTON_VARIANTS.map((variant) => (
                    <tr key={variant} className="border-t border-line">
                      <th scope="row" className="py-2.5 pr-4 font-mono text-caption font-normal text-ink-2">
                        {variant}
                      </th>
                      {BUTTON_SIZES.map((size) => (
                        <td key={size} className="py-2.5 pr-4">
                          <Button variant={variant} size={size}>
                            {variant === "primary" ? "Create Agent" : "Button"}
                          </Button>
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr className="border-t border-line">
                    <th scope="row" className="py-2.5 pr-4 font-mono text-caption font-normal text-ink-2">
                      icon
                    </th>
                    <td colSpan={3} className="py-2.5">
                      <div className="flex flex-wrap gap-2.5">
                        {BUTTON_VARIANTS.map((variant) => (
                          <Button
                            key={variant}
                            variant={variant}
                            size="icon"
                            aria-label={`${variant} icon button`}
                          >
                            <Plus className="size-4" aria-hidden />
                          </Button>
                        ))}
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </Card>

          <Card>
            <CardHeader title="Status, chips and segments" subtitle="Status is never color alone" />
            <div className="mt-4 flex flex-wrap gap-2">
              <StatusPill tone="ok">Online</StatusPill>
              <StatusPill tone="warn">Needs attention</StatusPill>
              <StatusPill tone="off">Offline</StatusPill>
              <StatusPill tone="bad">Error</StatusPill>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Chip>All types</Chip>
              <Chip appearance="ghost">See all</Chip>
              <Chip appearance="selected">Selected</Chip>
              <Chip size="sm">Small chip</Chip>
            </div>
            <div className="mt-4 flex flex-wrap gap-3">
              <SegmentedControl
                aria-label="Time range"
                options={[
                  { value: "24H", label: "24H" },
                  { value: "7D", label: "7D" },
                  { value: "30D", label: "30D" },
                  { value: "all", label: "All" },
                ]}
                value={segment}
                onValueChange={setSegment}
              />
              <SegmentedControl
                aria-label="Permission"
                block
                className="w-full max-w-sm"
                options={[
                  { value: "view", label: "Can view" },
                  { value: "control", label: "Can control" },
                ]}
                value={perm}
                onValueChange={setPerm}
              />
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Tabs, switches and files"
              subtitle="Underline tabs, settings-row switch, shared file picker"
            />
            <div className="mt-4">
              <Tabs
                idBase="kit"
                aria-label="Kit sections"
                tabs={[
                  { value: "access", label: "Access" },
                  { value: "activity", label: "Activity" },
                ]}
                value={kitTab}
                onValueChange={setKitTab}
              />
              <TabPanel
                idBase="kit"
                value={kitTab}
                active
                className="mt-3 text-small text-ink-2"
              >
                {kitTab === "access"
                  ? "Pick the devices this agent can reach."
                  : "Calls appear here as they happen."}
              </TabPanel>
            </div>
            <div className="mt-4 space-y-4">
              <Switch
                checked={kitSwitch}
                onCheckedChange={setKitSwitch}
                label="Remote access"
                description="Only the MCP endpoint is published."
              />
              <Switch
                checked={!kitSwitch}
                onCheckedChange={(next) => setKitSwitch(!next)}
                aria-label="Compact switch"
                size="sm"
              />
              <FileField
                label="Private key"
                file={kitFile}
                onFileChange={setKitFile}
                hint="The chosen file name appears here."
              />
            </div>
          </Card>

          <Card>
            <CardHeader title="Icon tiles" subtitle="Device and agent identity" />
            <div className="mt-4 flex flex-wrap gap-2.5">
              <IconTile icon={Tv} tone="violet" />
              <IconTile icon={MonitorSmartphone} tone="cyan" />
              <IconTile icon={HardDrive} tone="pink" />
              <IconTile icon={Printer} tone="amber" />
              <IconTile icon={Database} tone="neutral" />
              <IconTile icon={ShieldCheck} tone="ok" />
              <IconTile icon={Wifi} tone="danger" />
              <IconTile icon={Bot} tone="violet" size="sm" />
              <IconTile icon={KeyRound} tone="cyan" size="lg" />
            </div>
          </Card>

          <Card>
            <CardHeader title="Fields" subtitle="Label, hint, inline fix and live validation" />
            <div className="mt-4 grid gap-4">
              <Field label="Name" placeholder="Claude on laptop" hint="Pick something you'll recognize in Activity." />
              <Field
                label="Setup code"
                defaultValue="not-a-real-code"
                error="That code has expired. Run ofi-ofo setup-token for a new one."
              />
              <Field label="Password" type="password" defaultValue="correcthorse42" success="10 or more characters" />
              <FieldGroup label="What can it do?" hint="Can control also lets it press buttons and run allowed actions.">
                <SegmentedControl
                  aria-label="What can it do?"
                  block
                  options={[
                    { value: "view", label: "Can view" },
                    { value: "control", label: "Can control" },
                  ]}
                  value={perm}
                  onValueChange={setPerm}
                />
              </FieldGroup>
              <Textarea placeholder="Optional note" aria-label="Optional note" />
            </div>
          </Card>

          <Card>
            <CardHeader title="Selection" subtitle="Checkbox, mixed state, disclosure rows" />
            <div className="mt-4 flex flex-wrap items-center gap-5">
              <label className="flex items-center gap-2.5 text-sm">
                <Checkbox
                  checked={checks.tv ?? false}
                  onCheckedChange={(value) => setChecks((current) => ({ ...current, tv: value }))}
                />
                Checked
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <Checkbox
                  checked={checks.home ?? false}
                  onCheckedChange={(value) => setChecks((current) => ({ ...current, home: value }))}
                />
                Mixed
              </label>
              <label className="flex items-center gap-2.5 text-sm">
                <Checkbox
                  checked={checks.nas ?? false}
                  onCheckedChange={(value) => setChecks((current) => ({ ...current, nas: value }))}
                />
                Unchecked
              </label>
            </div>
            <ListGroup className="mt-4" label="Devices">
              <ListRow
                leading={<IconTile icon={Tv} tone="violet" size="sm" />}
                title="Living room TV"
                subtitle="Android · 6 apps allowed"
                trailing={<StatusPill tone="ok">Online</StatusPill>}
                onClick={() => toastInfo("Row pressed")}
              />
              <ListRow
                leading={<IconTile icon={Printer} tone="amber" size="sm" />}
                title="Office printer"
                subtitle="Printer"
                trailing={<StatusPill tone="warn">Paper low</StatusPill>}
                onClick={() => toastInfo("Row pressed")}
              />
              <ListRow
                leading={<IconTile icon={HardDrive} tone="pink" size="sm" />}
                title="NAS"
                subtitle="Files"
                trailing={<StatusPill tone="off">Offline</StatusPill>}
              />
            </ListGroup>
          </Card>

          <Card>
            <CardHeader title="Copy and code" subtitle="Secrets and connection snippets" />
            <div className="mt-4 grid gap-3">
              <CopyField value="ofi-ofo setup-token" label="Copy setup command" />
              <CodeBlock
                label="Claude Desktop config"
                code={`{
  "mcpServers": {
    "ofi-ofo": {
      "url": "http://10.0.0.4:7300/mcp",
      "headers": { "Authorization": "Bearer ofo_k7f3a9…" }
    }
  }
}`}
              />
            </div>
          </Card>

          <Card>
            <CardHeader title="Toasts" subtitle="Undo and errors stay until dismissed" />
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button variant="outline" onClick={() => toastSuccess("Access saved.")}>
                Success
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  toastUndo("Access saved. The printer was removed.", {
                    onUndo: () => toastInfo("Change undone"),
                  })
                }
              >
                Undo toast
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  toastError("Couldn't add the device.", "Check the address and try again.")
                }
              >
                Error toast
              </Button>
              <Button
                variant="outline"
                onClick={() => toast("Something happened", { description: "Neutral toast" })}
              >
                Info toast
              </Button>
            </div>
          </Card>

          <Card>
            <CardHeader title="Overlays" subtitle="One sheet at a time; alerts only for destructive verbs" />
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button variant="primary" onClick={() => setSheetOpen(true)}>
                Open Sheet
              </Button>
              <Button variant="danger" onClick={() => setConfirmOpen(true)}>
                Revoke Key…
              </Button>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline">Open Popover</Button>
                </PopoverTrigger>
                <PopoverContent width="md">
                  <div className="font-semibold text-ink">Requests</div>
                  <p className="text-sm text-ink-2">
                    Living room TV wants to read a file. Approve or deny inline.
                  </p>
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="outline">Deny</Button>
                    <Button size="sm" variant="primary">Allow Once</Button>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
            <div className="mt-5">
              <SaveBar
                changes={saved ? 0 : 1}
                message="Claude on laptop will no longer be able to print."
                onRevert={() => setSaved(false)}
                onSave={() => {
                  setSaved(true)
                  toastSuccess("Access saved. Claude on laptop can no longer print.")
                }}
              />
            </div>
          </Card>

          <Card>
            <CardHeader title="Empty states" subtitle="Always carry the next step" />
            <EmptyState
              compact
              icon={Bot}
              title="No agents yet"
              description="Agents use a key to reach your devices."
              action={
                <Button size="sm" variant="primary">
                  New Agent
                </Button>
              }
            />
          </Card>

          <Card>
            <CardHeader title="Skeletons" subtitle="Loading without layout shift" />
            <div className="mt-4 grid gap-3">
              <SkeletonStats />
              <SkeletonCard chart />
            </div>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader title="Loading lists" subtitle="Rows keep their height while data arrives" />
            <div className="mt-4 grid gap-3 lg:grid-cols-2">
              <SkeletonList rows={3} />
              <SkeletonChart />
            </div>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader
              title="Agent activity"
              subtitle="Bklit area chart · calls + dashed errors · value badge on the last point"
            />
            <div className="mt-5">
              <ActivityAreaChart data={ACTIVITY} />
            </div>
          </Card>

          <Card>
            <CardHeader title="Activity by device" subtitle="Bklit donut · labeled legend chips" />
            <div className="mt-6">
              <DeviceRing
                segments={[
                  { label: "Living room TV", value: 526 },
                  { label: "Home Assistant", value: 359 },
                  { label: "NAS", value: 282 },
                  { label: "Other", value: 117 },
                ]}
                centerLabel="calls today"
                trendLabel="12% vs yesterday"
                trendDirection="up"
              />
            </div>
          </Card>

          <Card>
            <CardHeader title="Sparklines" subtitle="Device and agent cards" />
            <div className="mt-4 grid gap-5">
              <div>
                <div className="mb-1 flex items-baseline gap-2">
                  <span className="num text-title font-bold text-ink">142</span>
                  <span className="text-caption text-ink-2">calls today</span>
                </div>
                <Sparkline data={SPARK} label="Calls over the last 24 hours" color="var(--ok)" />
              </div>
              <div>
                <div className="mb-1 flex items-baseline gap-2">
                  <span className="num text-title font-bold text-ink">96</span>
                  <span className="text-caption text-ink-2">calls today</span>
                </div>
                <Sparkline data={SPARK} variant="line" label="Calls over the last 24 hours" />
              </div>
              <div>
                <div className="mb-1 flex items-baseline gap-2">
                  <span className="num text-title font-bold text-ink">31</span>
                  <span className="text-caption text-ink-2">calls today</span>
                </div>
                <Sparkline
                  data={SPARK}
                  variant="bar"
                  height={56}
                  color="var(--chart-3)"
                  label="Calls over the last 24 hours"
                />
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="Numbers and type" subtitle="Tabular figures, no thin weights" />
            <div className="mt-4 grid grid-cols-2 gap-4">
              <div>
                <div className="text-caption text-ink-2">Large title</div>
                <div className="text-large-title font-bold tracking-title">28 / 700</div>
              </div>
              <div>
                <div className="text-caption text-ink-2">Number</div>
                <div className="num text-number font-bold">{formatNumber(1284)}</div>
              </div>
              <div>
                <div className="text-caption text-ink-2">Title</div>
                <div className="text-title font-[650]">20 / 650</div>
              </div>
              <div>
                <div className="text-caption text-ink-2">Body / caption</div>
                <div className="text-body">15 / 450</div>
                <div className="text-caption text-ink-2">12.5 / 500</div>
              </div>
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-1" aria-hidden /> chart-1
              </Chip>
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-2" aria-hidden /> chart-2
              </Chip>
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-3" aria-hidden /> chart-3
              </Chip>
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-4" aria-hidden /> chart-4
              </Chip>
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-5" aria-hidden /> chart-5
              </Chip>
              <Chip size="sm">
                <span className="size-2 rounded-full bg-chart-6" aria-hidden /> chart-6
              </Chip>
            </div>
          </Card>
        </div>

        <Sheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title="Access"
          description="An agent can use only the devices you tick."
          steps={3}
          currentStep={2}
          leading="back"
          onBack={() => setSheetOpen(false)}
          doneLabel="Done"
          onDone={() => setSheetOpen(false)}
          footer={
            <Button variant="primary" className="w-full" onClick={() => setSheetOpen(false)}>
              Create Agent
            </Button>
          }
        >
          <div className="grid gap-4">
            <Field label="Agent name" defaultValue="Claude on laptop" />
            <ListGroup label="Devices">
              <ListRow
                leading={<IconTile icon={Tv} tone="violet" size="sm" />}
                title="Living room TV"
                subtitle="Android · 6 apps allowed"
                onClick={() => toastInfo("Drill into device")}
              />
              <ListRow
                leading={<IconTile icon={Printer} tone="amber" size="sm" />}
                title="Office printer"
                subtitle="Printer"
                onClick={() => toastInfo("Drill into device")}
              />
            </ListGroup>
            <div className="rounded-xl border border-brand/35 bg-brand-soft p-3.5 text-sm">
              <span className="font-semibold text-ink">Claude on laptop</span> can
              control 2 devices: open 6 apps on the TV and print.
            </div>
          </div>
        </Sheet>

        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Revoke “Claude on laptop”?"
          message="Apps using this key stop working immediately. You can restore it later from Revoked."
          confirmLabel="Revoke"
          onConfirm={() => {
            setConfirmOpen(false)
            toastSuccess("Key revoked.", "Restore it from Revoked if this was a mistake.")
          }}
          icon={<IconTile icon={KeyRound} tone="danger" size="lg" />}
        />

      </div>
    </div>
  )
}
