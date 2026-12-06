/*
 * OFI OFO dashboard.
 * Vanilla ES module, no dependencies. All server/user data is inserted with
 * textContent or DOM node building only.
 */

/* ── DOM helpers ──────────────────────────────────────────────────── */

const $ = (selector, root) => (root || document).querySelector(selector)
const $$ = (selector, root) => [
  ...(root || document).querySelectorAll(selector),
]

function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  const attributes = attrs || {}
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue
    if (key === "class") el.className = value
    else if (key === "text") el.textContent = value
    else if (key === "dataset") Object.assign(el.dataset, value)
    else if (
      key === "value" ||
      key === "checked" ||
      key === "disabled" ||
      key === "hidden"
    ) {
      el[key] = value
    } else {
      el.setAttribute(key, value === true ? "" : String(value))
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    el.append(child.nodeType ? child : document.createTextNode(String(child)))
  }
  return el
}

function setLoading(screen, loading) {
  const loadingEl = $("#" + screen + "-loading")
  const bodyEl = $("#" + screen + "-body")
  if (loadingEl) loadingEl.hidden = !loading
  if (bodyEl) bodyEl.hidden = loading
}

function fmtTime(ts) {
  if (!ts) return "Never"
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function fmtFull(ts) {
  return ts ? new Date(ts).toISOString() : ""
}

/* ── Toasts ───────────────────────────────────────────────────────── */

function toast(message, kind) {
  const region = $("#toasts")
  if (!region) return
  const text = h("span", { class: "toast-text", text: String(message) })
  const dismiss = h("button", {
    class: "toast-dismiss",
    type: "button",
    "aria-label": "Dismiss",
    text: "×",
  })
  const box = h(
    "div",
    { class: "toast" + (kind ? " toast-" + kind : ""), role: "status" },
    text,
    dismiss
  )
  dismiss.addEventListener("click", () => box.remove())
  region.append(box)
  window.setTimeout(() => box.remove(), kind === "error" ? 9000 : 5000)
}

function toastError(error) {
  toast(error instanceof Error ? error.message : String(error), "error")
}

/* ── Confirm dialog ───────────────────────────────────────────────── */

let confirmCleanup = null

function confirmAction(options) {
  const dialog = $("#confirm-dialog")
  $("#confirm-title").textContent = options.title || "Confirm"
  $("#confirm-message").textContent = options.message || ""
  const ok = $("#confirm-ok")
  ok.textContent = options.confirmLabel || "Confirm"
  ok.className = "btn " + (options.danger ? "btn-danger" : "btn-primary")
  return new Promise((resolve) => {
    const finish = (value) => {
      if (confirmCleanup) confirmCleanup()
      confirmCleanup = null
      resolve(value)
      if (dialog.open) dialog.close(value ? "yes" : "no")
    }
    const onOk = () => finish(true)
    const onCancel = () => finish(false)
    const onClose = () => {
      if (confirmCleanup) confirmCleanup()
      confirmCleanup = null
      resolve(dialog.returnValue === "yes")
    }
    $("#confirm-ok").addEventListener("click", onOk)
    $("#confirm-cancel").addEventListener("click", onCancel)
    dialog.addEventListener("close", onClose, { once: true })
    confirmCleanup = () => {
      $("#confirm-ok").removeEventListener("click", onOk)
      $("#confirm-cancel").removeEventListener("click", onCancel)
    }
    if (!dialog.open) dialog.showModal()
    $("#confirm-cancel").focus()
  })
}

/* ── Copy helper ──────────────────────────────────────────────────── */

async function copyText(text, label) {
  const value = String(text || "")
  if (!value) return
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value)
    } else {
      throw new Error("Clipboard API unavailable")
    }
  } catch {
    const area = h("textarea", {
      class: "sr-only",
      value,
      "aria-hidden": "true",
      tabindex: "-1",
    })
    document.body.append(area)
    area.select()
    try {
      document.execCommand("copy")
    } catch {
      area.remove()
      toast("Copy failed — select the text and copy it manually.", "error")
      return
    }
    area.remove()
  }
  toast(label || "Copied to clipboard.")
}

function bindCopy(buttonId, getText, label) {
  const button = $("#" + buttonId)
  if (!button) return
  button.addEventListener("click", () => {
    void copyText(getText(), label)
  })
}

function trapDialogFocus(dialog) {
  if (!dialog) return
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return
    const focusable = $$(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      dialog
    ).filter((el) => el.offsetParent !== null)
    if (!focusable.length) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  })
}

/* ── API helper ───────────────────────────────────────────────────── */

const state = {
  username: null,
  overview: null,
  overviewPromise: null,
  tunnelStatus: null,
  mcpUrl: null,
  lanMcpUrl: null,
  publicUrl: "",
  tunnelBusy: false,
  tools: [],
  keys: [],
  devices: null,
  deviceStatus: new Map(),
  auditFilters: null,
  auditEntries: [],
  auditPage: 1,
  settingsInitial: null,
  homeRevision: null,
  sshAccess: null,
  sshBusy: false,
  workspaceRequests: [],
  editingKeyId: null,
  events: null,
  unauthorizedHandled: false,
}

function handleUnauthorized() {
  if (state.unauthorizedHandled) return
  state.unauthorizedHandled = true
  if (state.events) {
    try {
      state.events.close()
    } catch {
      /* already closing */
    }
  }
  try {
    sessionStorage.setItem("ofi-ofo:session-expired", "1")
  } catch {
    /* storage may be unavailable */
  }
  window.location.reload()
}

async function api(path, options) {
  const opts = options || {}
  const method = opts.method || "GET"
  let response
  try {
    response = await fetch(path, {
      method,
      headers: opts.body ? { "content-type": "application/json" } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
    })
  } catch {
    throw new Error("Network error. Is the gateway reachable at this address?")
  }
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (!response.ok) {
    const message =
      (data && typeof data.error === "string" && data.error) ||
      "Request failed (" + response.status + ")."
    const error = new Error(message)
    error.status = response.status
    if (
      response.status === 401 &&
      !path.startsWith("/api/login") &&
      !path.startsWith("/api/setup") &&
      !path.startsWith("/api/password") &&
      !path.startsWith("/api/session")
    ) {
      handleUnauthorized()
    }
    throw error
  }
  return data || {}
}

/* ── Tunnel state ─────────────────────────────────────────────────── */

function deriveMcpUrl(data) {
  if (!data) return null
  if (typeof data.mcpUrl === "string" && data.mcpUrl) return data.mcpUrl
  const status = data.tunnel || data.status || data
  if (status && typeof status.mcpUrl === "string" && status.mcpUrl) {
    return status.mcpUrl
  }
  if (
    status &&
    status.state === "online" &&
    typeof status.url === "string" &&
    status.url
  ) {
    return status.url.replace(/\/+$/, "") + "/mcp"
  }
  const publicUrl =
    (data.settings && data.settings.publicUrl) ||
    (status && status.publicUrl) ||
    ""
  if (typeof publicUrl === "string" && /^https?:\/\//.test(publicUrl)) {
    return publicUrl.replace(/\/+$/, "") + "/mcp"
  }
  return null
}

function normalizeTunnelStatus(data) {
  if (!data) return null
  const status = data.tunnel || data.status || data
  if (!status || typeof status !== "object") return null
  if (!status.state) return null
  return status
}

function setTunnelFrom(data) {
  const status = normalizeTunnelStatus(data)
  if (status) state.tunnelStatus = status
  const settings = data && data.settings ? data.settings : null
  if (settings && settings.publicUrl !== undefined) {
    state.publicUrl = settings.publicUrl || ""
  }
  const url =
    deriveMcpUrl(data) ||
    (state.publicUrl
      ? state.publicUrl.replace(/\/+$/, "") + "/mcp"
      : null)
  if (url) state.mcpUrl = url
  else if (status && status.state !== "online") state.mcpUrl = null
  updateTunnelUI()
}

function tunnelBadgeInfo(status) {
  if (!status) return { label: "Tunnel unknown", cls: "badge-muted" }
  switch (status.state) {
    case "online":
      return { label: "Tunnel online", cls: "badge-online" }
    case "starting":
      return { label: "Tunnel starting", cls: "badge-warn" }
    case "error":
      return { label: "Tunnel error", cls: "badge-error" }
    case "disabled":
      return { label: "Tunnel off", cls: "badge-muted" }
    case "offline":
      return { label: "Tunnel offline", cls: "badge-warn" }
    default:
      return { label: "Tunnel " + status.state, cls: "badge-muted" }
  }
}

function tunnelDetailText(status) {
  if (!status) return "Tunnel status is unavailable."
  const parts = []
  if (status.route) parts.push("Route: " + status.route)
  if (status.hostname) parts.push("Host: " + status.hostname)
  if (status.since) parts.push("Since " + fmtTime(status.since))
  if (status.lastError) parts.push("Last error: " + status.lastError)
  if (status.state === "disabled") {
    parts.push(
      "The tunnel is off. Starting it publishes a key-authenticated MCP URL without opening a port; the dashboard stays private."
    )
  }
  return parts.join(" · ")
}

function setBadge(el, status) {
  if (!el) return
  const info = tunnelBadgeInfo(status)
  el.className = "badge " + info.cls
  el.textContent = info.label
}

function updateTunnelUI() {
  const status = state.tunnelStatus
  const url = state.mcpUrl
  setBadge($("#tunnel-badge"), status)
  setBadge($("#topbar-tunnel-badge"), status)
  setBadge($("#settings-tunnel-badge"), status)

  const detail = tunnelDetailText(status)
  const detailEl = $("#tunnel-detail")
  if (detailEl) detailEl.textContent = detail
  const settingsDetailEl = $("#settings-tunnel-detail")
  if (settingsDetailEl) {
    settingsDetailEl.textContent =
      detail +
      (url &&
      status &&
      status.state !== "online" &&
      state.publicUrl
        ? " The URL below comes from the Public URL setting; the tunnel itself is off."
        : "")
  }

  const row = $("#tunnel-url-row")
  const urlEl = $("#tunnel-url")
  if (row && urlEl) {
    row.hidden = !url
    urlEl.textContent = url || ""
  }
  const settingsRow = $("#settings-tunnel-url-row")
  const settingsUrlEl = $("#settings-tunnel-url")
  if (settingsRow && settingsUrlEl) {
    settingsRow.hidden = !url
    settingsUrlEl.textContent = url || ""
  }

  const connectUrl = $("#connect-mcp-url")
  const lanUrl = state.lanMcpUrl || window.location.origin + "/mcp"
  if (connectUrl) {
    connectUrl.textContent = url || lanUrl
  }
  const copyBtn = $("#copy-connect-url")
  if (copyBtn) copyBtn.disabled = false
  const copyTunnelBtn = $("#copy-tunnel-url")
  if (copyTunnelBtn) copyTunnelBtn.disabled = !url
  const copySettingsBtn = $("#copy-settings-tunnel-url")
  if (copySettingsBtn) copySettingsBtn.disabled = !url

  const note = $("#connect-note")
  if (note) {
    const tunnelOnline = status && status.state === "online"
    note.textContent = url
      ? tunnelOnline
        ? "Your agent reaches this gateway at the URL above, through the tunnel."
        : "Your agent reaches this gateway at the public URL configured in Settings. The tunnel is off, so this depends on your own reverse proxy."
      : "The URL above works for any device on this LAN. Turn on OpenTunnel in Settings to connect from outside your network."
  }

  const stateName = status && status.state
  const busy = state.tunnelBusy
  const startBtn = $("#tunnel-start-btn")
  if (startBtn) {
    startBtn.disabled =
      busy || stateName === "online" || stateName === "starting"
  }
  const stopBtn = $("#tunnel-stop-btn")
  if (stopBtn) {
    stopBtn.disabled = busy || !status || stateName === "disabled"
  }
  const restartBtn = $("#tunnel-restart-btn")
  if (restartBtn) {
    restartBtn.disabled = busy || !status || stateName === "disabled"
  }
}

/* ── Overview ─────────────────────────────────────────────────────── */

function loadOverview() {
  if (state.overviewPromise) return state.overviewPromise
  state.overviewPromise = api("/api/overview")
    .then((data) => {
      state.overview = data
      setTunnelFrom(data)
      return data
    })
    .finally(() => {
      state.overviewPromise = null
    })
  return state.overviewPromise
}

function auditResultCell(entry) {
  return entry.ok
    ? h("span", { class: "ok-text", text: "OK" })
    : h("span", { class: "fail-text", text: "Failed" })
}

const OVERVIEW_RECENT = 4

function renderRecent() {
  const body = $("#recent-body")
  if (!body) return
  body.replaceChildren()
  const entries = (state.overview && state.overview.recent) || []
  $("#recent-empty").hidden = entries.length > 0
  for (const entry of entries.slice(0, OVERVIEW_RECENT)) {
    body.append(
      h(
        "tr",
        {},
        h("td", {
          class: "num",
          title: fmtFull(entry.at),
          text: fmtTime(entry.at),
        }),
        h("td", { class: "mono", text: entry.tool || "—" }),
        h("td", { text: entry.caller || "—" }),
        h("td", {}, auditResultCell(entry))
      )
    )
  }
}

async function renderOverview() {
  setLoading("overview", true)
  try {
    const data = await loadOverview()
    const counts = data.counts || {}
    const keys = counts.keys !== undefined ? counts.keys : counts.agentKeys
    const devices =
      counts.devices !== undefined
        ? counts.devices
        : counts.adbDevices !== undefined
          ? counts.adbDevices
          : undefined
    const tools = counts.tools !== undefined ? counts.tools : undefined
    const totalTools =
      counts.totalTools !== undefined ? counts.totalTools : undefined
    $("#stat-keys").textContent = keys !== undefined ? String(keys) : "—"
    $("#stat-devices").textContent =
      devices !== undefined ? String(devices) : "—"
    $("#stat-tools").textContent = tools !== undefined ? String(tools) : "—"
    const toolsTotal = $("#stat-tools-total")
    if (toolsTotal) {
      toolsTotal.textContent =
        totalTools !== undefined ? "of " + totalTools + " built-in tools" : ""
      toolsTotal.hidden = totalTools === undefined
    }

    const meta = []
    if (data.version) meta.push("Version " + data.version)
    if (data.startedAt) meta.push("Started " + fmtTime(data.startedAt))
    $("#overview-meta").textContent = meta.join(" · ")

    renderRecent()
    updateTunnelUI()
    setLoading("overview", false)
  } catch (error) {
    setLoading("overview", false)
    toastError(error)
  }
}

/* ── Tools (shared) ───────────────────────────────────────────────── */

async function loadTools() {
  const data = await api("/api/tools")
  state.tools = Array.isArray(data.tools) ? data.tools : []
  return state.tools
}

function effectBadge(effect) {
  const isWrite = effect === "write"
  return h("span", {
    class: "badge " + (isWrite ? "badge-warn" : "badge-accent"),
    text: isWrite ? "write" : "read",
  })
}

function buildToolCheckboxes(container, selected) {
  container.replaceChildren()
  const allSelected = selected === "*"
  for (const tool of state.tools) {
    const id = "tool-" + container.id + "-" + tool.name
    const input = h("input", {
      type: "checkbox",
      id,
      value: tool.name,
      checked:
        allSelected || (selected instanceof Set && selected.has(tool.name)),
      class: "js-tool-check",
    })
    container.append(
      h(
        "label",
        { class: "check-row", for: id },
        input,
        toolNameNode(tool.name),
        effectBadge(tool.effect)
      )
    )
  }
}

function collectToolSelection(allCheckbox, container) {
  if (allCheckbox && allCheckbox.checked) return "*"
  const picked = $$(".js-tool-check", container)
    .filter((input) => input.checked)
    .map((input) => input.value)
  return picked
}

function syncToolCheckboxesDisabled(allCheckbox, container) {
  const disabled = !!(allCheckbox && allCheckbox.checked)
  for (const input of $$(".js-tool-check", container)) {
    input.disabled = disabled
  }
}

function toolNameNode(name) {
  const span = h("span", { class: "mono" })
  const parts = String(name).split("_")
  parts.forEach((part, index) => {
    if (index > 0) span.append(h("wbr"))
    span.append(document.createTextNode(part + (index < parts.length - 1 ? "_" : "")))
  })
  return span
}

function updateToolsPicker(allCheckbox, wrap, summary) {
  const all = Boolean(allCheckbox && allCheckbox.checked)
  const selected = wrap ? $$(".js-tool-check", wrap).filter((i) => i.checked).length : 0
  if (wrap) wrap.hidden = all
  if (summary) {
    summary.textContent = all
      ? "All " + state.tools.length + " tools are allowed."
      : selected === 0
        ? "No tools selected yet."
        : selected + (selected === 1 ? " tool selected." : " tools selected.")
  }
  syncToolCheckboxesDisabled(allCheckbox, wrap)
}

/* ── Agents ───────────────────────────────────────────────────────── */

function toolsLabel(tools) {
  if (tools === "*") return "All tools"
  if (Array.isArray(tools))
    return tools.length + (tools.length === 1 ? " tool" : " tools")
  return "—"
}

async function loadKeys() {
  const data = await api("/api/keys")
  state.keys = Array.isArray(data.keys) ? data.keys : []
  renderKeys()
}

function renderKeys() {
  const body = $("#keys-body")
  if (!body) return
  body.replaceChildren()
  $("#keys-empty").hidden = state.keys.length > 0
  for (const key of state.keys) {
    const revoked = Boolean(key.revokedAt)
    const editBtn = h("button", {
      class: "btn btn-small",
      type: "button",
      text: "Edit",
    })
    editBtn.addEventListener("click", () => openEditKey(key))

    let secondBtn
    if (revoked) {
      secondBtn = h("button", {
        class: "btn btn-small",
        type: "button",
        text: "Restore",
      })
      secondBtn.addEventListener("click", async () => {
        secondBtn.disabled = true
        try {
          await api("/api/keys/" + encodeURIComponent(key.id), {
            method: "PATCH",
            body: { revoked: false },
          })
          toast("Key “" + key.name + "” restored.")
          await loadKeys()
        } catch (error) {
          secondBtn.disabled = false
          toastError(error)
        }
      })
    } else {
      secondBtn = h("button", {
        class: "btn btn-small btn-danger-ghost",
        type: "button",
        text: "Revoke",
      })
      secondBtn.addEventListener("click", async () => {
        const confirmed = await confirmAction({
          title: "Revoke key",
          message:
            "Revoke “" +
            key.name +
            "”? Anything using this key will stop working immediately.",
          confirmLabel: "Revoke key",
          danger: true,
        })
        if (!confirmed) return
        secondBtn.disabled = true
        try {
          await api("/api/keys/" + encodeURIComponent(key.id), {
            method: "DELETE",
          })
          toast("Key “" + key.name + "” revoked.")
          await loadKeys()
        } catch (error) {
          secondBtn.disabled = false
          toastError(error)
        }
      })
    }

    const toolsText = toolsLabel(key.tools)
    const toolsTitle =
      Array.isArray(key.tools) && key.tools.length
        ? key.tools.join(", ")
        : toolsText

    body.append(
      h(
        "tr",
        { class: revoked ? "row-muted" : "" },
        h("td", { text: key.name || "—" }),
        h(
          "td",
          {},
          h("span", { class: "badge badge-muted", text: key.role || "—" })
        ),
        h("td", { title: toolsTitle, text: toolsText }),
        h("td", {
          class: "num",
          title: fmtFull(key.lastUsedAt),
          text: key.lastUsedAt ? fmtTime(key.lastUsedAt) : "Never",
        }),
        h(
          "td",
          {},
          revoked
            ? h("span", { class: "badge badge-error", text: "Revoked" })
            : h("span", { class: "badge badge-online", text: "Active" })
        ),
        h("td", { class: "row-actions" }, editBtn, secondBtn)
      )
    )
  }
}

async function renderAgents() {
  setLoading("agents", true)
  try {
    await Promise.all([loadTools(), loadKeys()])
    buildToolCheckboxes(
      $("#key-tools-list"),
      state.tools.length ? new Set(state.tools.map((t) => t.name)) : new Set()
    )
    updateToolsPicker(
      $("#key-all-tools"),
      $("#key-tools-wrap"),
      $("#key-tools-summary")
    )
    setLoading("agents", false)
  } catch (error) {
    setLoading("agents", false)
    toastError(error)
  }
}

function openTokenDialog(key, token) {
  $("#token-value").textContent = token
  $("#token-key-name").textContent = key && key.name ? "Key: " + key.name : ""
  const dialog = $("#token-dialog")
  if (!dialog.open) dialog.showModal()
  $("#copy-token-btn").focus()
}

function openEditKey(key) {
  state.editingKeyId = key.id
  $("#edit-key-name").value = key.name || ""
  $("#edit-key-role").value = key.role || "operator"
  const selected =
    key.tools === "*" ? "*" : new Set(Array.isArray(key.tools) ? key.tools : [])
  buildToolCheckboxes($("#edit-key-tools"), selected)
  $("#edit-key-all").checked = key.tools === "*"
  updateToolsPicker(
    $("#edit-key-all"),
    $("#edit-key-tools-wrap"),
    $("#edit-key-tools-summary")
  )
  const dialog = $("#key-dialog")
  if (!dialog.open) dialog.showModal()
  $("#edit-key-name").focus()
}

/* ── Devices ──────────────────────────────────────────────────────── */

function deviceStatusBadge(device) {
  const known = state.deviceStatus.get(device.id)
  const span = h("span", {})
  if (known) {
    span.className = "badge " + (known.online ? "badge-online" : "badge-muted")
    span.textContent = known.online ? "Online" : "Offline"
    if (known.detail) span.title = known.detail
  } else {
    span.className = "badge badge-muted"
    span.textContent = "Unknown"
  }
  span.dataset.deviceStatus = device.id
  return span
}

function updateDeviceStatusBadges() {
  for (const [id, known] of state.deviceStatus.entries()) {
    const badge = document.querySelector(
      '[data-device-status="' + String(id).replace(/"/g, "") + '"]'
    )
    if (!badge) continue
    badge.className = "badge " + (known.online ? "badge-online" : "badge-muted")
    badge.textContent = known.online ? "Online" : "Offline"
    if (known.detail) badge.title = known.detail
  }
}

function buildDeviceCard(device) {
  const packages = Array.isArray(device.allowPackages)
    ? device.allowPackages
    : []
  const allowId =
    "allow-" + String(device.id || "device").replace(/[^a-zA-Z0-9_-]/g, "")
  const textarea = h("textarea", {
    id: allowId,
    rows: "4",
    spellcheck: "false",
  })
  textarea.value = packages.join("\n")

  const saveBtn = h("button", {
    class: "btn btn-small btn-primary",
    type: "button",
    text: "Save allowlist",
  })
  saveBtn.addEventListener("click", async () => {
    const parsed = [
      ...new Set(
        textarea.value
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      ),
    ]
    saveBtn.disabled = true
    try {
      await api(
        "/api/devices/adb/" + encodeURIComponent(device.id) + "/allow",
        {
          method: "POST",
          body: { packages: parsed },
        }
      )
      toast("Allowlist saved for “" + (device.name || "device") + "”.")
      await loadDevices()
    } catch (error) {
      saveBtn.disabled = false
      toastError(error)
    }
  })

  const removeBtn = h("button", {
    class: "btn btn-small btn-danger-ghost",
    type: "button",
    text: "Remove",
  })
  removeBtn.addEventListener("click", async () => {
    const confirmed = await confirmAction({
      title: "Remove device",
      message:
        "Remove “" +
        (device.name || device.host) +
        "” from this gateway? The phone itself is not reset.",
      confirmLabel: "Remove device",
      danger: true,
    })
    if (!confirmed) return
    removeBtn.disabled = true
    try {
      await api("/api/devices/adb/" + encodeURIComponent(device.id), {
        method: "DELETE",
      })
      toast("Device removed.")
      await loadDevices()
    } catch (error) {
      removeBtn.disabled = false
      toastError(error)
    }
  })

  const metaChildren = [
    h(
      "span",
      {},
      "Address: ",
      h("span", { class: "mono", text: device.host + ":" + device.port })
    ),
  ]
  if (device.serial) {
    metaChildren.push(
      h(
        "span",
        {},
        "Serial: ",
        h("span", { class: "mono", text: device.serial })
      )
    )
  }
  metaChildren.push(
    h("span", {
      text:
        packages.length +
        (packages.length === 1 ? " allowed package" : " allowed packages"),
    })
  )
  const known = state.deviceStatus.get(device.id)
  if (known && known.detail) {
    metaChildren.push(h("span", { text: known.detail }))
  }

  return h(
    "article",
    { class: "device-card" },
    h(
      "div",
      { class: "device-card-head" },
      h("p", {
        class: "device-name",
        text: device.name || device.host || "Device",
      }),
      deviceStatusBadge(device)
    ),
    h("div", { class: "device-meta" }, metaChildren),
    h(
      "details",
      { class: "allow-editor" },
      h("summary", {
        text: "Allowed packages (" + packages.length + ")",
      }),
      h(
        "div",
        { class: "field" },
        h("label", { for: allowId }, "Packages"),
        textarea,
        h("p", {
          class: "hint",
          text: "One package per line, or comma separated. Only these apps can be launched remotely.",
        })
      )
    ),
    h("div", { class: "device-actions" }, saveBtn, removeBtn)
  )
}

function renderDevices() {
  const data = state.devices
  if (!data) return
  const list = $("#adb-list")
  list.replaceChildren()
  const adb = Array.isArray(data.adb) ? data.adb : []
  $("#adb-empty").hidden = adb.length > 0
  for (const device of adb) {
    list.append(buildDeviceCard(device))
  }
  const ha = data.homeAssistant || {}
  $("#ha-badge").className =
    "badge " + (ha.configured ? "badge-online" : "badge-muted")
  $("#ha-badge").textContent = ha.configured ? "Configured" : "Not configured"
  $("#ha-status").textContent = ha.configured
    ? "Connected to " + (ha.url || "Home Assistant") + "."
    : "Not configured yet."
  const urlInput = $("#ha-url")
  if (document.activeElement !== urlInput) {
    urlInput.value = ha.url || ""
  }
}

async function loadDevices() {
  const data = await api("/api/devices")
  state.devices = data
  renderDevices()
  return data
}

async function renderDevicesScreen() {
  setLoading("devices", true)
  try {
    await loadDevices()
    setLoading("devices", false)
  } catch (error) {
    setLoading("devices", false)
    toastError(error)
  }
}

function friendlyDeviceError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/adb|platform-tools|ENOENT|not found|command not found/i.test(message)) {
    return new Error(
      "Android tools (adb) are not available on this gateway. Install Android platform tools, then try again."
    )
  }
  return error instanceof Error ? error : new Error(message)
}

function parseHostPort(serial) {
  if (typeof serial !== "string") return null
  const idx = serial.lastIndexOf(":")
  if (idx <= 0) return null
  const host = serial.slice(0, idx).trim()
  const portText = serial.slice(idx + 1).trim()
  if (!/^[a-zA-Z0-9.-]+$/.test(host) || !/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function renderScanResults(devices) {
  const wrap = $("#scan-results")
  const list = $("#scan-list")
  list.replaceChildren()
  wrap.hidden = false
  $("#scan-empty").hidden = devices.length > 0
  for (const device of devices) {
    const parsed = parseHostPort(device.serial)
    const addBtn = h("button", {
      class: "btn btn-small",
      type: "button",
      text: "Add",
      disabled: !parsed,
    })
    if (!parsed) {
      addBtn.title =
        "Only wireless (host:port) devices can be added from a scan."
    }
    addBtn.addEventListener("click", async () => {
      if (!parsed) return
      addBtn.disabled = true
      addBtn.textContent = "Adding…"
      try {
        const name = (device.model || device.serial || "ADB device").slice(
          0,
          60
        )
        const result = await api("/api/devices/adb", {
          method: "POST",
          body: { name, host: parsed.host, port: parsed.port },
        })
        toast(result.message || "Device added.")
        addBtn.textContent = "Added"
        await loadDevices()
      } catch (error) {
        addBtn.disabled = false
        addBtn.textContent = "Add"
        toastError(error)
      }
    })
    const stateText = String(device.state || "")
    const isDevice = stateText.toLowerCase() === "device"
    list.append(
      h(
        "div",
        { class: "scan-row" },
        h("span", { class: "mono grow", text: device.serial || "—" }),
        device.model ? h("span", { text: device.model }) : null,
        h("span", {
          class: "badge " + (isDevice ? "badge-online" : "badge-muted"),
          text: stateText || "unknown",
        }),
        addBtn
      )
    )
  }
}

/* ── Tools screen ─────────────────────────────────────────────────── */

async function renderToolsScreen() {
  setLoading("tools", true)
  try {
    const tools = await loadTools()
    const list = $("#tools-list")
    list.replaceChildren()
    $("#tools-empty").hidden = tools.length > 0
    for (const tool of tools) {
      const toggleId = "tool-toggle-" + tool.name
      const toggle = h("input", {
        type: "checkbox",
        class: "switch js-tool-toggle",
        id: toggleId,
        value: tool.name,
        checked: tool.enabled !== false,
        "aria-label": "Enable " + tool.name,
      })
      const stateLabel = h("span", {
        text: tool.enabled !== false ? "Enabled" : "Disabled",
      })
      toggle.addEventListener("change", async () => {
        const previous = !toggle.checked
        stateLabel.textContent = toggle.checked ? "Enabled" : "Disabled"
        toggle.disabled = true
        try {
          const map = {}
          for (const entry of state.tools) {
            map[entry.name] =
              entry.name === tool.name
                ? toggle.checked
                : entry.enabled !== false
          }
          // Reflect any other pending toggles from the DOM.
          for (const input of $$(".js-tool-toggle")) {
            if (input.value !== tool.name) map[input.value] = input.checked
          }
          await api("/api/settings", { method: "PUT", body: { tools: map } })
          tool.enabled = toggle.checked
          toast(
            "Tool “" +
              tool.name +
              "” " +
              (toggle.checked ? "enabled." : "disabled.")
          )
        } catch (error) {
          toggle.checked = previous
          stateLabel.textContent = toggle.checked ? "Enabled" : "Disabled"
          toastError(error)
        } finally {
          toggle.disabled = false
        }
      })
      const row = h(
        "div",
        { class: "tool-row" },
        h(
          "div",
          { class: "tool-main" },
          h(
            "p",
            {},
            h("span", { class: "tool-name mono", text: tool.name }),
            " ",
            h("span", { text: tool.title || "" })
          ),
          tool.description
            ? h("p", { class: "tool-desc", text: tool.description })
            : null
        ),
        effectBadge(tool.effect),
        h(
          "label",
          { class: "tool-toggle", for: toggleId },
          toggle,
          stateLabel
        )
      )
      row.dataset.toolSearch = [tool.name, tool.title, tool.description]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
      list.append(row)
    }
    applyToolFilter()
    setLoading("tools", false)
  } catch (error) {
    setLoading("tools", false)
    toastError(error)
  }
}

function applyToolFilter() {
  const list = $("#tools-list")
  if (!list) return
  const query = ($("#tools-filter").value || "").trim().toLowerCase()
  const rows = $$(".tool-row", list)
  let shown = 0
  for (const row of rows) {
    const match = !query || row.dataset.toolSearch.includes(query)
    row.hidden = !match
    if (match) shown += 1
  }
  const total = rows.length
  $("#tools-count").textContent = query
    ? shown + " of " + total + (total === 1 ? " tool" : " tools")
    : total + (total === 1 ? " tool" : " tools") + " · " +
      $$(".badge-warn", list).length + " write"
  $("#tools-no-match").hidden =
    shown > 0 || total === 0 || !query
  $("#tools-empty").hidden = total > 0
}

/* ── Audit ────────────────────────────────────────────────────────── */

function buildAuditRow(entry) {
  const ms = entry.durationMs !== undefined ? entry.durationMs : entry.ms
  const errorCell = h("td", {
    class: entry.error ? "error-text" : "",
    text: entry.error || "—",
  })
  if (entry.error) errorCell.title = entry.error
  return h(
    "tr",
    {},
    h("td", {
      class: "num",
      title: fmtFull(entry.at),
      text: fmtTime(entry.at),
    }),
    h("td", { text: entry.caller || "—" }),
    h("td", { text: entry.via || "—" }),
    h("td", { class: "mono", text: entry.tool || "—" }),
    h("td", {}, effectBadge(entry.effect)),
    h("td", {}, auditResultCell(entry)),
    h("td", {
      class: "num",
      text: ms !== undefined && ms !== null ? String(ms) + " ms" : "—",
    }),
    errorCell
  )
}

const AUDIT_LIMIT = 500
const AUDIT_PAGE_SIZE = 50

function auditMatchesFilters(entry, filters) {
  const tool = filters.get("tool")
  const via = filters.get("via")
  const ok = filters.get("ok")
  if (tool && entry.tool !== tool) return false
  if (via && entry.via !== via) return false
  if (ok === "true" && !entry.ok) return false
  if (ok === "false" && entry.ok) return false
  return true
}

function renderAuditPage() {
  const entries = state.auditEntries || []
  const total = entries.length
  const pages = Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE))
  state.auditPage = Math.min(Math.max(1, state.auditPage || 1), pages)
  const start = (state.auditPage - 1) * AUDIT_PAGE_SIZE
  const slice = entries.slice(start, start + AUDIT_PAGE_SIZE)
  const body = $("#audit-body")
  body.replaceChildren(...slice.map(buildAuditRow))
  $("#audit-table-wrap").hidden = total === 0
  const filtered = ["tool", "via", "ok"].some((key) =>
    Boolean(state.auditFilters && state.auditFilters.get(key))
  )
  $("#audit-empty").textContent = filtered
    ? "No audit entries match these filters."
    : "No tool calls yet. Audit entries appear here as agents use the gateway."
  $("#audit-empty").hidden = total !== 0
  $("#audit-pager").hidden = total <= AUDIT_PAGE_SIZE
  $("#audit-count").textContent =
    total === 0
      ? ""
      : "Showing " +
        (start + 1) +
        "–" +
        (start + slice.length) +
        " of " +
        total +
        (total === 1 ? " entry" : " entries") +
        (total >= AUDIT_LIMIT ? " (latest " + AUDIT_LIMIT + ")" : "")
  $("#audit-page-info").textContent = "Page " + state.auditPage + " of " + pages
  $("#audit-prev").disabled = state.auditPage <= 1
  $("#audit-next").disabled = state.auditPage >= pages
}

async function loadAudit() {
  const params = new URLSearchParams({ limit: String(AUDIT_LIMIT) })
  const tool = $("#audit-filter-tool").value.trim()
  const via = $("#audit-filter-via").value
  const ok = $("#audit-filter-ok").value
  if (tool) params.set("tool", tool)
  if (via) params.set("via", via)
  if (ok) params.set("ok", ok)
  const data = await api("/api/audit?" + params.toString())
  state.auditEntries = Array.isArray(data.entries) ? data.entries : []
  state.auditPage = 1
  state.auditFilters = params
  renderAuditPage()
}

function populateAuditTools() {
  const list = $("#audit-tool-options")
  if (!list || !state.tools.length) return
  list.replaceChildren(
    ...state.tools.map((tool) => h("option", { value: tool.name }))
  )
}

async function renderAuditScreen() {
  $("#audit-loading").hidden = false
  try {
    if (!state.tools.length) await loadTools().catch(() => {})
    populateAuditTools()
    await loadAudit()
  } catch (error) {
    toastError(error)
  } finally {
    $("#audit-loading").hidden = true
  }
}

/* ── Workspace requests ───────────────────────────────────────────── */

function fmtBytes(size) {
  const n = Number(size)
  if (!Number.isFinite(n) || n < 0) return "—"
  if (n < 1024) return n + " B"
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB"
  return (n / (1024 * 1024)).toFixed(1) + " MiB"
}

function uint8ToBase64(bytes) {
  let binary = ""
  const stride = 0x8000
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + stride))
  }
  return btoa(binary)
}

async function uploadWorkspaceFile(file, requestId) {
  const created = await api("/api/workspace/uploads", {
    method: "POST",
    body: { requestId },
  })
  const upload = created.upload || {}
  if (!upload.uploadId) throw new Error("Upload was not created.")
  const chunkMax =
    Number(upload.chunkMaxBytes) > 0 ? Number(upload.chunkMaxBytes) : 256 * 1024
  let offset = 0
  while (offset < file.size) {
    const slice = file.slice(offset, offset + chunkMax)
    const bytes = new Uint8Array(await slice.arrayBuffer())
    const result = await api(
      "/api/workspace/uploads/" + encodeURIComponent(upload.uploadId) + "/chunks",
      { method: "POST", body: { offset, data: uint8ToBase64(bytes) } }
    )
    const next = result.upload && result.upload.offset
    if (typeof next !== "number" || next <= offset) {
      throw new Error("Upload did not progress.")
    }
    offset = next
  }
  const done = await api(
    "/api/workspace/uploads/" + encodeURIComponent(upload.uploadId) + "/complete",
    { method: "POST", body: { name: file.name } }
  )
  return done.artifact
}

function buildWorkspaceRequestCard(request) {
  const suffix = String(request.requestId || "").replace(/[^A-Za-z0-9_-]/g, "")
  const fileId = "ws-file-" + suffix
  const pathId = "ws-path-" + suffix
  const fileInput = h("input", { id: fileId, type: "file" })
  const pathInput = h("input", {
    id: pathId,
    type: "text",
    placeholder: "docs/report.txt",
    autocomplete: "off",
    spellcheck: "false",
  })

  const uploadBtn = h("button", {
    class: "btn btn-primary btn-small",
    type: "button",
    text: "Approve uploaded file",
  })
  const pathBtn = h("button", {
    class: "btn btn-small",
    type: "button",
    text: "Approve path",
  })
  const denyBtn = h("button", {
    class: "btn btn-small btn-danger-ghost",
    type: "button",
    text: "Deny",
  })
  const buttons = [uploadBtn, ...(request.hasRoot ? [pathBtn] : []), denyBtn]
  const setBusy = (busy) => {
    for (const btn of buttons) btn.disabled = busy
  }

  uploadBtn.addEventListener("click", async () => {
    const file = fileInput.files && fileInput.files[0]
    if (!file) {
      toast("Choose a file to upload first.", "error")
      fileInput.focus()
      return
    }
    setBusy(true)
    uploadBtn.textContent = "Uploading…"
    try {
      const artifact = await uploadWorkspaceFile(file, request.requestId)
      await api(
        "/api/workspace/requests/" + encodeURIComponent(request.requestId) + "/approve",
        { method: "POST", body: { artifactId: artifact.artifactId } }
      )
      toast(
        "Approved “" + (artifact.name || file.name) + "” (" + fmtBytes(artifact.size) +
          "). The requesting agent can now use it."
      )
      await loadWorkspaceRequests()
    } catch (error) {
      toastError(error)
    } finally {
      uploadBtn.textContent = "Approve uploaded file"
      setBusy(false)
    }
  })

  pathBtn.addEventListener("click", async () => {
    const relativePath = pathInput.value.trim()
    if (!relativePath) {
      toast("Enter a path relative to the workspace root.", "error")
      pathInput.focus()
      return
    }
    setBusy(true)
    try {
      const data = await api(
        "/api/workspace/requests/" + encodeURIComponent(request.requestId) + "/approve",
        { method: "POST", body: { relativePath } }
      )
      const approved = data.request || {}
      toast(
        "Approved “" + (approved.name || relativePath) + "” (" + fmtBytes(approved.size) +
          "). The requesting agent can now use it."
      )
      await loadWorkspaceRequests()
    } catch (error) {
      toastError(error)
    } finally {
      setBusy(false)
    }
  })

  denyBtn.addEventListener("click", async () => {
    const confirmed = await confirmAction({
      title: "Deny workspace request",
      message:
        "Deny this file request? The requesting agent will not receive a file." +
        (request.message ? "\n\n“" + request.message + "”" : ""),
      confirmLabel: "Deny request",
      danger: true,
    })
    if (!confirmed) return
    setBusy(true)
    try {
      await api(
        "/api/workspace/requests/" + encodeURIComponent(request.requestId) + "/deny",
        { method: "POST", body: {} }
      )
      toast("Workspace request denied.")
      await loadWorkspaceRequests()
    } catch (error) {
      toastError(error)
      setBusy(false)
    }
  })

  const targetLabel = request.targetName
    ? request.targetName + " (" + request.targetId + ")"
    : request.targetId || "—"
  const meta =
    "Requested by " + (request.requestedBy || "—") + " for " + targetLabel +
    " · " + fmtTime(request.createdAt)

  return h(
    "article",
    { class: "device-card" },
    h("p", { class: "device-name", text: request.message || "File request" }),
    h("div", { class: "device-meta" }, h("span", { text: meta })),
    h(
      "div",
      { class: "field" },
      h("label", { for: fileId }, "Pick a file on this device to upload"),
      fileInput
    ),
    request.hasRoot
      ? h(
          "div",
          { class: "field" },
          h("label", { for: pathId }, "Or approve a path relative to the workspace root"),
          pathInput
        )
      : null,
    h("div", { class: "device-actions" }, uploadBtn, ...(request.hasRoot ? [pathBtn] : []), denyBtn)
  )
}

function renderWorkspaceRequests() {
  const list = $("#workspace-requests-list")
  if (!list) return
  const requests = state.workspaceRequests || []
  list.replaceChildren(...requests.map(buildWorkspaceRequestCard))
  const empty = $("#workspace-empty")
  if (empty) empty.hidden = requests.length > 0
}

async function loadWorkspaceRequests() {
  const data = await api("/api/workspace/requests")
  state.workspaceRequests = Array.isArray(data.requests) ? data.requests : []
  renderWorkspaceRequests()
}

/* ── Settings ─────────────────────────────────────────────────────── */

const RESTART_FIELDS = ["bind", "port", "tunnelPort", "tunnelRoute", "logLevel"]

function readSettingsForm() {
  return {
    bind: $("#settings-bind").value.trim(),
    port: Number($("#settings-port").value),
    tunnelPort: Number($("#settings-tunnel-port").value),
    tunnelRoute: $("#settings-tunnel-route").value.trim(),
    publicUrl: $("#settings-public-url").value.trim(),
    tunnelEnabled: $("#settings-tunnel-enabled").checked,
    logLevel: $("#settings-log-level").value,
  }
}

function fillSettingsForm(settings) {
  if (!settings) return
  if (settings.bind !== undefined) $("#settings-bind").value = settings.bind
  if (settings.port !== undefined) $("#settings-port").value = settings.port
  if (settings.tunnelPort !== undefined) {
    $("#settings-tunnel-port").value = settings.tunnelPort
  }
  if (settings.tunnelRoute !== undefined) {
    $("#settings-tunnel-route").value = settings.tunnelRoute
  }
  if (settings.publicUrl !== undefined) {
    $("#settings-public-url").value = settings.publicUrl || ""
    state.publicUrl = settings.publicUrl || ""
    const derived = deriveMcpUrl({ settings })
    if (derived) state.mcpUrl = derived
    else if (!state.tunnelStatus || state.tunnelStatus.state !== "online") {
      state.mcpUrl = null
    }
    updateTunnelUI()
  }
  if (settings.tunnelEnabled !== undefined) {
    $("#settings-tunnel-enabled").checked = Boolean(settings.tunnelEnabled)
  }
  if (settings.logLevel) $("#settings-log-level").value = settings.logLevel
  state.settingsInitial = { ...settings }
  updateRestartNote()
}

function updateRestartNote(force) {
  const note = $("#restart-note")
  if (!note) return
  if (force) {
    note.hidden = false
    return
  }
  if (!state.settingsInitial) {
    note.hidden = true
    return
  }
  const current = readSettingsForm()
  const changed = RESTART_FIELDS.some(
    (field) => String(current[field]) !== String(state.settingsInitial[field])
  )
  note.hidden = !changed
}

async function renderSettingsScreen() {
  setLoading("settings", true)
  try {
    const [tunnelData, overviewData, homeData, sshData] = await Promise.allSettled([
      api("/api/tunnel"),
      loadOverview(),
      state.homeRevision ? Promise.resolve(null) : api("/api/home"),
      state.sshAccess ? Promise.resolve(null) : api("/api/ssh"),
    ])
    const tunnel = tunnelData.status === "fulfilled" ? tunnelData.value : null
    const overview =
      overviewData.status === "fulfilled" ? overviewData.value : state.overview

    const settings =
      (overview && overview.settings) || (tunnel && tunnel.settings) || null
    if (settings) fillSettingsForm(settings)
    if (tunnel) setTunnelFrom(tunnel)
    else if (overview) setTunnelFrom(overview)
    if (homeData.status === "fulfilled" && homeData.value) fillHomeAccess(homeData.value)
    if (homeData.status === "rejected") toastError(homeData.reason)
    if (sshData.status === "fulfilled" && sshData.value) fillSshAccess(sshData.value)
    if (sshData.status === "rejected") toastError(sshData.reason)
    updateTunnelUI()
    void loadDesktopDevices().catch(toastError)
    void loadWorkspaceRequests().catch(toastError)
    setLoading("settings", false)
  } catch (error) {
    setLoading("settings", false)
    toastError(error)
  }
}

function fillHomeAccess(data) {
  state.homeRevision = data.revision
  $("#home-access-config").value = JSON.stringify(data.config, null, 2)
  $("#home-access-save").disabled = false
  const describe = (entries) => entries.map(({ id, name }) => `${name}: ${id}`).join(", ") || "none"
  $("#home-access-ids").textContent =
    `Active key IDs — ${describe(data.keys)}. Paired Android IDs — ${describe(data.android)}. ` +
    `Paired desktop IDs — ${describe(data.desktop)}.`
}

async function loadDesktopDevices() {
  const { devices } = await api("/api/desktop/devices")
  const container = $("#desktop-devices")
  container.replaceChildren()
  if (!devices.length) {
    container.textContent = "No desktops paired yet."
    return
  }
  for (const device of devices) {
    const row = h("div", { class: "desktop-device" })
    const description = h("div", { class: "desktop-device-main" })
    description.append(
      h("p", { class: "device-name", text: device.name }),
      h("p", {
        class: "device-meta",
        text:
          device.id +
          " · " +
          (device.share
            ? device.share.mode + " share for " + device.share.keyId
            : device.paired
              ? "paired, not sharing"
              : "awaiting pairing"),
      })
    )
    const badge = h("span", {
      class:
        "badge " +
        (device.share
          ? "badge-online"
          : device.paired
            ? "badge-accent"
            : "badge-warn"),
      text: device.share ? "Sharing" : device.paired ? "Paired" : "Awaiting",
    })
    const actions = h("div", { class: "btn-row" })
    const addAction = (label, path, method, confirmation) => {
      const button = h("button", {
        class: "btn btn-small" + (confirmation ? " btn-danger-ghost" : ""),
        type: "button",
        text: label,
      })
      button.addEventListener("click", async () => {
        if (confirmation) {
          const ok = await confirmAction({
            title: confirmation.title,
            message: confirmation.message,
            confirmLabel: confirmation.confirmLabel,
            danger: true,
          })
          if (!ok) return
        }
        button.disabled = true
        try {
          await api(path, { method })
          toast(
            method === "DELETE"
              ? label === "Cancel pairing"
                ? "Desktop pairing cancelled."
                : "Desktop pairing revoked."
              : "Desktop share ended."
          )
          await loadDesktopDevices()
        } catch (error) {
          toastError(error)
        } finally {
          button.disabled = false
        }
      })
      actions.append(button)
    }
    const path = "/api/desktop/devices/" + encodeURIComponent(device.id)
    if (device.share) {
      addAction("End share", path + "/release", "POST", {
        title: "End desktop share",
        message:
          "End the share on “" +
          device.name +
          "”? The agent loses access immediately; the workstation can start a new share.",
        confirmLabel: "End share",
      })
    }
    addAction(
      device.paired ? "Revoke pairing" : "Cancel pairing",
      path,
      "DELETE",
      {
        title: device.paired
          ? "Revoke desktop pairing"
          : "Cancel desktop pairing",
        message: device.paired
          ? "Revoke the pairing for “" +
            device.name +
            "”? That workstation must pair again with a new code."
          : "Cancel the pairing code for “" +
            device.name +
            "”? The workstation will need a new code.",
        confirmLabel: device.paired ? "Revoke pairing" : "Cancel pairing",
      }
    )

    row.append(h("div", { class: "desktop-device-head" }, description, badge))
    row.append(actions)
    container.append(row)
  }
}

function updateSshControls() {
  const login = $("#ssh-credential-login")
  const busy = state.sshBusy
  $("#ssh-access-save").disabled = busy || !state.sshAccess
  $("#ssh-access-reload").disabled = busy
  login.disabled = busy || !login.value
  $("#ssh-credential-file").disabled = login.disabled
  $("#ssh-credential-import").disabled = login.disabled
  $("#ssh-credential-revoke").disabled = login.disabled ||
    !state.sshAccess?.credentials.some(({ targetId, present }) => targetId === login.value && present)
}

function fillSshAccess(data, updateEditor = true) {
  state.sshAccess = data
  if (updateEditor) $("#ssh-access-config").value = JSON.stringify(data.config, null, 2)
  $("#ssh-access-ids").textContent = "Active agent keys — " +
    (data.keys.map(({ id, name, role }) => `${name} (${role}): ${id}`).join(", ") || "none")
  const login = $("#ssh-credential-login")
  const previous = login.value
  login.replaceChildren(...data.config.logins.map(({ id, username, tier }) => {
    const present = data.credentials.some(({ targetId, present }) => targetId === id && present)
    return h("option", { value: id, text: `${id} — ${username} · ${tier} · ${present ? "key imported" : "no key"}` })
  }))
  if (data.config.logins.some(({ id }) => id === previous)) login.value = previous
  updateSshControls()
}

async function sshAccessAction(action) {
  if (state.sshBusy) return
  state.sshBusy = true
  updateSshControls()
  try {
    await action()
  } catch (error) {
    toastError(error)
  } finally {
    state.sshBusy = false
    updateSshControls()
  }
}

async function tunnelAction(action) {
  if (state.tunnelBusy) return
  state.tunnelBusy = true
  updateTunnelUI()
  try {
    const data = await api("/api/tunnel/" + action, { method: "POST" })
    setTunnelFrom(data)
    if (action === "stop") {
      $("#settings-tunnel-enabled").checked = false
      toast("Tunnel stopped.")
    } else if (action === "start") {
      $("#settings-tunnel-enabled").checked = true
      toast("Tunnel starting…")
    } else {
      $("#settings-tunnel-enabled").checked = true
      toast("Tunnel restarting…")
    }
    void loadOverview().catch(() => {})
  } catch (error) {
    toastError(error)
  } finally {
    state.tunnelBusy = false
    updateTunnelUI()
  }
}

/* ── SSE ──────────────────────────────────────────────────────────── */

function setConnState(up) {
  for (const dot of $$(".js-conn-dot")) dot.dataset.state = up ? "up" : "down"
  for (const label of $$(".js-conn-label")) {
    label.textContent = up ? "Connected" : "Reconnecting…"
  }
}

function handleAuditEvent(entry) {
  if (!entry || typeof entry !== "object") return
  if (state.overview && Array.isArray(state.overview.recent)) {
    state.overview.recent.unshift(entry)
    state.overview.recent = state.overview.recent.slice(0, OVERVIEW_RECENT)
    if (state.screen === "overview") renderRecent()
  }
  if (state.screen !== "audit" || !state.auditFilters) return
  if (!auditMatchesFilters(entry, state.auditFilters)) return
  state.auditEntries.unshift(entry)
  if (state.auditEntries.length > AUDIT_LIMIT) state.auditEntries.pop()
  renderAuditPage()
}

function handleStatusEvent(payload) {
  let devices = []
  if (Array.isArray(payload)) devices = payload
  else if (payload && Array.isArray(payload.devices)) devices = payload.devices
  for (const entry of devices) {
    if (entry && entry.id) {
      state.deviceStatus.set(entry.id, {
        online: Boolean(entry.online),
        detail: entry.detail || "",
      })
    }
  }
  updateDeviceStatusBadges()
}

function connectEvents() {
  if (state.events) return
  let source
  try {
    source = new EventSource("/api/events")
  } catch {
    setConnState(false)
    return
  }
  state.events = source
  let opened = false
  source.addEventListener("open", () => {
    setConnState(true)
    if (opened) {
      void loadOverview().catch(() => {})
      if (state.screen === "audit") void renderAuditScreen()
    }
    opened = true
  })
  source.addEventListener("error", () => setConnState(false))
  source.addEventListener("hello", () => setConnState(true))
  source.addEventListener("audit", (event) => {
    try {
      handleAuditEvent(JSON.parse(event.data))
    } catch {
      /* ignore malformed event */
    }
  })
  source.addEventListener("tunnel", (event) => {
    try {
      setTunnelFrom(JSON.parse(event.data))
    } catch {
      /* ignore malformed event */
    }
  })
  source.addEventListener("status", (event) => {
    try {
      handleStatusEvent(JSON.parse(event.data))
    } catch {
      /* ignore malformed event */
    }
  })
}

/* ── Router ───────────────────────────────────────────────────────── */

const SCREENS = {
  overview: { title: "Overview", render: renderOverview },
  agents: { title: "Agents", render: renderAgents },
  devices: { title: "Devices", render: renderDevicesScreen },
  tools: { title: "Tools", render: renderToolsScreen },
  audit: { title: "Audit", render: renderAuditScreen },
  settings: { title: "Settings", render: renderSettingsScreen },
}
state.screen = "overview"

function currentRoute() {
  const raw = window.location.hash.replace(/^#\/?/, "").split(/[/?#]/)[0]
  return SCREENS[raw] ? raw : "overview"
}

const mobileNavQuery = window.matchMedia("(max-width: 900px)")

function updateMobileNav() {
  const shell = $("#app-view")
  const sidebar = $("#sidebar")
  const scrim = $("#nav-scrim")
  const btn = $("#menu-btn")
  const mobile = mobileNavQuery.matches
  if (!mobile && shell && shell.classList.contains("nav-open")) {
    shell.classList.remove("nav-open")
  }
  const open = Boolean(shell && shell.classList.contains("nav-open")) && mobile
  if (sidebar) {
    sidebar.inert = mobile && !open
    if (mobile) sidebar.setAttribute("aria-hidden", String(!open))
    else sidebar.removeAttribute("aria-hidden")
  }
  if (scrim) scrim.hidden = !open
  if (btn) btn.setAttribute("aria-expanded", String(open))
}

function setMobileNav(open, focusMenu) {
  const shell = $("#app-view")
  const mobile = mobileNavQuery.matches
  if (shell) shell.classList.toggle("nav-open", Boolean(open) && mobile)
  updateMobileNav()
  if (!open && focusMenu) {
    const btn = $("#menu-btn")
    if (btn) btn.focus()
  }
}

function closeMobileNav(focusMenu) {
  setMobileNav(false, focusMenu)
}

function route() {
  const name = currentRoute()
  state.screen = name
  for (const section of $$(".screen")) {
    section.hidden = section.dataset.screen !== name
  }
  for (const link of $$(".nav-link")) {
    if (link.dataset.nav === name) link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  }
  $("#screen-title").textContent = SCREENS[name].title
  $("#screen-announcer").textContent = SCREENS[name].title
  document.title = SCREENS[name].title + " — OFI OFO"
  closeMobileNav(false)
  window.scrollTo(0, 0)
  const main = $("#main")
  if (main) main.focus({ preventScroll: true })
  void SCREENS[name].render()
}

/* ── Auth & app entry ─────────────────────────────────────────────── */

function setFormError(id, message) {
  const el = $("#" + id)
  if (!el) return
  el.textContent = message || ""
  el.hidden = !message
}

function showAuth(which, setupToken) {
  $("#boot").hidden = true
  $("#app-view").hidden = true
  $("#auth-view").hidden = false
  $("#setup-card").hidden = which !== "setup"
  $("#login-card").hidden = which !== "login"
  setFormError("setup-error", "")
  setFormError("login-error", "")
  if (which === "setup") {
    const tokenInput = $("#setup-token")
    if (setupToken) {
      tokenInput.value = setupToken
      $("#setup-token-hint").textContent =
        "Prefilled from this device. Keep it secret — anyone with it can claim this gateway before you do."
    } else {
      $("#setup-token-hint").textContent =
        "Enter the one-time token printed when the gateway started."
    }
    $("#setup-token").focus()
  } else {
    $("#login-password").value = ""
    if (sessionStorage.getItem("ofi-ofo:session-expired") === "1") {
      sessionStorage.removeItem("ofi-ofo:session-expired")
      setFormError(
        "login-error",
        "Your session expired. Sign in again to continue."
      )
    }
    $("#login-username").focus()
  }
}

async function enterApp() {
  const session = await api("/api/session")
  state.username = session.username || ""
  state.lanMcpUrl = window.location.origin.replace(/\/+$/, "") + "/mcp"
  state.unauthorizedHandled = false
  sessionStorage.removeItem("ofi-ofo:session-expired")
  $("#session-username").textContent = state.username
  $("#boot").hidden = true
  $("#auth-view").hidden = true
  $("#app-view").hidden = false
  updateMobileNav()
  connectEvents()
  // Fill counts/tunnel right away; the overview screen reuses this load.
  void loadOverview().catch(() => {})
  route()
}

async function doLogout() {
  try {
    await api("/api/logout", { method: "POST" })
  } catch {
    /* logout is best-effort; the reload clears local state */
  }
  window.location.reload()
}

/* ── Event bindings ───────────────────────────────────────────────── */

function bindEvents() {
  $("#setup-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    setFormError("setup-error", "")
    const submitBtn = event.target.querySelector('[type="submit"]')
    const token = $("#setup-token").value.trim()
    const username = $("#setup-username").value.trim()
    const password = $("#setup-password").value
    const confirm = $("#setup-confirm").value
    if (!token) {
      setFormError("setup-error", "Enter the setup token.")
      $("#setup-token").focus()
      return
    }
    if (!username) {
      setFormError("setup-error", "Choose a username.")
      $("#setup-username").focus()
      return
    }
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(username)) {
      setFormError(
        "setup-error",
        "Username must be 2–40 characters: letters, numbers, dots, underscores or hyphens."
      )
      $("#setup-username").focus()
      return
    }
    if (password.length < 10) {
      setFormError(
        "setup-error",
        "Password must be at least 10 characters."
      )
      $("#setup-password").focus()
      return
    }
    if (password !== confirm) {
      setFormError("setup-error", "Passwords do not match.")
      $("#setup-confirm").focus()
      return
    }
    if (submitBtn) submitBtn.disabled = true
    try {
      await api("/api/setup", {
        method: "POST",
        body: { token, username, password },
      })
      await enterApp()
    } catch (error) {
      setFormError("setup-error", error.message)
      toastError(error)
    } finally {
      if (submitBtn) submitBtn.disabled = false
    }
  })

  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    setFormError("login-error", "")
    const submitBtn = event.target.querySelector('[type="submit"]')
    const username = $("#login-username").value.trim()
    const password = $("#login-password").value
    if (!username || !password) {
      setFormError("login-error", "Enter your username and password.")
      if (!username) $("#login-username").focus()
      else $("#login-password").focus()
      return
    }
    if (submitBtn) submitBtn.disabled = true
    try {
      await api("/api/login", {
        method: "POST",
        body: { username, password },
      })
      await enterApp()
    } catch (error) {
      setFormError("login-error", error.message)
      toastError(error)
    } finally {
      if (submitBtn) submitBtn.disabled = false
    }
  })

  $("#logout-btn").addEventListener("click", () => void doLogout())
  $("#logout-btn-settings").addEventListener("click", () => void doLogout())

  $("#menu-btn").addEventListener("click", () => {
    const shell = $("#app-view")
    const opening = !shell.classList.contains("nav-open")
    setMobileNav(opening)
    if (opening && mobileNavQuery.matches) {
      const first = $(".nav-link")
      if (first) first.focus()
    }
  })
  $("#nav-scrim").addEventListener("click", () => closeMobileNav(true))
  $("#sidebar").addEventListener("click", (event) => {
    if (event.target.closest && event.target.closest(".nav-link")) {
      closeMobileNav(false)
    }
  })
  mobileNavQuery.addEventListener("change", updateMobileNav)
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      const shell = $("#app-view")
      if (shell && shell.classList.contains("nav-open")) closeMobileNav(true)
    }
  })

  bindCopy("copy-tunnel-url", () => state.mcpUrl, "MCP URL copied.")
  bindCopy(
    "copy-connect-url",
    () => state.mcpUrl || state.lanMcpUrl || window.location.origin + "/mcp",
    "MCP URL copied."
  )
  bindCopy("copy-settings-tunnel-url", () => state.mcpUrl, "MCP URL copied.")
  bindCopy(
    "copy-token-btn",
    () => $("#token-value").textContent,
    "Token copied."
  )
  $("#token-close-btn").addEventListener("click", () => {
    $("#token-dialog").close()
    $("#token-value").textContent = ""
    $("#token-key-name").textContent = ""
    const nameInput = $("#key-name")
    if (nameInput) nameInput.focus()
    void loadKeys().catch(toastError)
  })
  $("#token-dialog").addEventListener("cancel", (event) => {
    event.preventDefault()
    toast(
      "Copy the token first, then choose Done. It cannot be shown again.",
      "warn"
    )
  })
  trapDialogFocus($("#token-dialog"))
  trapDialogFocus($("#key-dialog"))
  trapDialogFocus($("#confirm-dialog"))

  /* Agents */
  $("#key-all-tools").addEventListener("change", () => {
    updateToolsPicker(
      $("#key-all-tools"),
      $("#key-tools-wrap"),
      $("#key-tools-summary")
    )
  })
  for (const [allId, wrapId, summaryId, selectAllId, selectNoneId] of [
    ["#key-all-tools", "#key-tools-wrap", "#key-tools-summary", "#key-tools-select-all", "#key-tools-select-none"],
    ["#edit-key-all", "#edit-key-tools-wrap", "#edit-key-tools-summary", "#edit-key-tools-select-all", "#edit-key-tools-select-none"],
  ]) {
    $(selectAllId).addEventListener("click", () => {
      for (const input of $$(".js-tool-check", $(wrapId))) input.checked = true
      updateToolsPicker($(allId), $(wrapId), $(summaryId))
    })
    $(selectNoneId).addEventListener("click", () => {
      for (const input of $$(".js-tool-check", $(wrapId))) input.checked = false
      updateToolsPicker($(allId), $(wrapId), $(summaryId))
    })
    $(wrapId).addEventListener("change", () => {
      updateToolsPicker($(allId), $(wrapId), $(summaryId))
    })
  }
  $("#key-create-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const name = $("#key-name").value.trim()
    const role = $("#key-role").value
    if (!name || name.length > 60) {
      toast("Name must be 1 to 60 characters.", "error")
      $("#key-name").focus()
      return
    }
    const tools = collectToolSelection(
      $("#key-all-tools"),
      $("#key-tools-list")
    )
    if (Array.isArray(tools) && tools.length === 0) {
      toast("Select at least one tool, or leave “All tools” ticked.", "error")
      return
    }
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      const data = await api("/api/keys", {
        method: "POST",
        body: { name, role, tools },
      })
      $("#key-name").value = ""
      $("#key-role").value = "operator"
      $("#key-all-tools").checked = true
      buildToolCheckboxes(
        $("#key-tools-list"),
        new Set(state.tools.map((t) => t.name))
      )
      updateToolsPicker(
        $("#key-all-tools"),
        $("#key-tools-wrap"),
        $("#key-tools-summary")
      )
      openTokenDialog(data.key, data.token)
      await loadKeys()
    } catch (error) {
      toastError(error)
    } finally {
      if (submit) submit.disabled = false
    }
  })

  $("#key-dialog-cancel").addEventListener("click", () => {
    $("#key-dialog").close()
  })
  $("#key-edit-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const id = state.editingKeyId
    if (!id) return
    const name = $("#edit-key-name").value.trim()
    if (!name || name.length > 60) {
      toast("Name must be 1 to 60 characters.", "error")
      return
    }
    const tools = collectToolSelection($("#edit-key-all"), $("#edit-key-tools"))
    if (Array.isArray(tools) && tools.length === 0) {
      toast("Select at least one tool, or tick “All tools”.", "error")
      return
    }
    try {
      await api("/api/keys/" + encodeURIComponent(id), {
        method: "PATCH",
        body: { name, role: $("#edit-key-role").value, tools },
      })
      $("#key-dialog").close()
      toast("Key updated.")
      await loadKeys()
    } catch (error) {
      toastError(error)
    }
  })

  /* Devices */
  $("#adb-add-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const name = $("#adb-name").value.trim()
    const host = $("#adb-host").value.trim()
    const port = Number($("#adb-port").value)
    if (!name || name.length > 60) {
      toast("Device name must be 1 to 60 characters.", "error")
      return
    }
    if (!host) {
      toast("Enter the device host or IP address.", "error")
      return
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast("Enter a valid port (1–65535).", "error")
      return
    }
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      const result = await api("/api/devices/adb", {
        method: "POST",
        body: { name, host, port },
      })
      toast(
        result.message ||
          (result.connected ? "Device connected." : "Device added."),
        result.connected ? undefined : "warn"
      )
      $("#adb-name").value = ""
      $("#adb-host").value = ""
      await loadDevices()
    } catch (error) {
      toastError(friendlyDeviceError(error))
    } finally {
      if (submit) submit.disabled = false
    }
  })

  $("#adb-pair-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const host = $("#pair-host").value.trim()
    const pairPort = Number($("#pair-port").value)
    const code = $("#pair-code").value.trim()
    const connectText = $("#pair-connect-port").value.trim()
    const name = $("#pair-name").value.trim()
    if (!host) {
      toast("Enter the device host or IP address.", "error")
      return
    }
    if (!/^\d{6}$/.test(code)) {
      toast("Pairing code must be exactly 6 digits.", "error")
      $("#pair-code").focus()
      return
    }
    if (!Number.isInteger(pairPort) || pairPort < 1 || pairPort > 65535) {
      toast("Enter the pairing port shown on the phone.", "error")
      return
    }
    const body = { host, pairPort, code }
    if (name) body.name = name.slice(0, 60)
    if (connectText) {
      const connectPort = Number(connectText)
      if (
        !Number.isInteger(connectPort) ||
        connectPort < 1 ||
        connectPort > 65535
      ) {
        toast("Connect port must be 1–65535, or blank.", "error")
        return
      }
      body.connectPort = connectPort
    }
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      const result = await api("/api/devices/adb/pair", {
        method: "POST",
        body,
      })
      toast(
        result.message ||
          (result.connected ? "Device paired." : "Pairing attempted."),
        result.connected ? undefined : "warn"
      )
      $("#pair-code").value = ""
      $("#pair-port").value = ""
      $("#pair-connect-port").value = ""
      $("#pair-name").value = ""
      await loadDevices()
    } catch (error) {
      toastError(friendlyDeviceError(error))
    } finally {
      if (submit) submit.disabled = false
    }
  })

  $("#scan-btn").addEventListener("click", async () => {
    const btn = $("#scan-btn")
    btn.disabled = true
    const original = btn.textContent
    btn.textContent = "Scanning…"
    try {
      const data = await api("/api/devices/adb/scan")
      renderScanResults(Array.isArray(data.devices) ? data.devices : [])
    } catch (error) {
      toastError(friendlyDeviceError(error))
    } finally {
      btn.disabled = false
      btn.textContent = original
    }
  })

  $("#ha-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const url = $("#ha-url").value.trim()
    const token = $("#ha-token").value
    if (!url) {
      toast("Enter the Home Assistant URL.", "error")
      return
    }
    const body = { url }
    if (token) body.token = token
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      await api("/api/devices/homeassistant", { method: "PUT", body })
      $("#ha-token").value = ""
      toast("Home Assistant settings saved.")
      await loadDevices()
    } catch (error) {
      toastError(error)
    } finally {
      if (submit) submit.disabled = false
    }
  })

  $("#ha-remove-btn").addEventListener("click", async () => {
    const confirmed = await confirmAction({
      title: "Remove Home Assistant",
      message:
        "Remove the Home Assistant connection from this gateway? Its token will be deleted.",
      confirmLabel: "Remove",
      danger: true,
    })
    if (!confirmed) return
    try {
      await api("/api/devices/homeassistant", { method: "DELETE" })
      toast("Home Assistant removed.")
      await loadDevices()
    } catch (error) {
      toastError(error)
    }
  })

  /* Audit */
  $("#tools-filter").addEventListener("input", applyToolFilter)
  $("#audit-filter-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    $("#audit-loading").hidden = false
    try {
      await loadAudit()
    } catch (error) {
      toastError(error)
    } finally {
      $("#audit-loading").hidden = true
    }
  })

  $("#audit-prev").addEventListener("click", () => {
    if (state.auditPage > 1) {
      state.auditPage -= 1
      renderAuditPage()
      $("#audit-table-wrap").scrollIntoView({ block: "nearest" })
    }
  })
  $("#audit-next").addEventListener("click", () => {
    state.auditPage += 1
    renderAuditPage()
    $("#audit-table-wrap").scrollIntoView({ block: "nearest" })
  })
  $("#audit-clear-btn").addEventListener("click", async () => {
    const confirmed = await confirmAction({
      title: "Clear audit log",
      message: "Clear the current audit log? This cannot be undone.",
      confirmLabel: "Clear log",
      danger: true,
    })
    if (!confirmed) return
    try {
      await api("/api/audit", { method: "DELETE" })
      state.auditEntries = []
      state.auditPage = 1
      renderAuditPage()
      toast("Audit log cleared.")
    } catch (error) {
      toastError(error)
    }
  })

  /* Settings */
  $("#desktop-refresh").addEventListener("click", () => void loadDesktopDevices().catch(toastError))
  $("#desktop-pair-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const name = $("#desktop-name").value.trim()
    if (!name) {
      toast("Give the workstation a name first.", "error")
      $("#desktop-name").focus()
      return
    }
    const submit = event.target.querySelector('[type="submit"]')
    submit.disabled = true
    const output = $("#desktop-pair-result")
    output.textContent = ""
    try {
      const { pairCode, expiresAt } = await api("/api/desktop/pair", {
        method: "POST", body: { name },
      })
      const message = `Enter this one-time code on the workstation before ${new Date(expiresAt).toLocaleTimeString()}: ${pairCode}`
      output.textContent = message
      $("#desktop-name").value = ""
      window.setTimeout(() => {
        if (output.textContent === message) output.textContent = ""
      }, Math.max(0, expiresAt - Date.now()))
      await loadDesktopDevices()
    } catch (error) {
      toastError(error)
    } finally {
      submit.disabled = false
    }
  })
  $("#home-access-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const submit = $("#home-access-save")
    submit.disabled = true
    try {
      let config
      try {
        config = JSON.parse($("#home-access-config").value)
      } catch {
        throw new Error("Enter valid JSON in Targets and grants.")
      }
      const data = await api("/api/home", {
        method: "PUT",
        body: { config, revision: state.homeRevision },
      })
      fillHomeAccess(data)
      toast("Home access saved.")
    } catch (error) {
      toastError(error)
    } finally {
      submit.disabled = !state.homeRevision
    }
  })
  $("#home-access-reload").addEventListener("click", async () => {
    try {
      fillHomeAccess(await api("/api/home"))
    } catch (error) {
      toastError(error)
    }
  })
  $("#ssh-access-form").addEventListener("submit", (event) => {
    event.preventDefault()
    void sshAccessAction(async () => {
      let config
      try {
        config = JSON.parse($("#ssh-access-config").value)
      } catch {
        throw new Error("Enter valid JSON in Servers, logins and grants.")
      }
      fillSshAccess(await api("/api/ssh", {
        method: "PUT",
        body: { revision: state.sshAccess.revision, config },
      }))
      toast("SSH access saved.")
    })
  })
  $("#ssh-access-reload").addEventListener("click", () => {
    void sshAccessAction(async () => fillSshAccess(await api("/api/ssh")))
  })
  $("#ssh-credential-login").addEventListener("change", () => {
    $("#ssh-credential-file").value = ""
    updateSshControls()
  })
  $("#ssh-credential-form").addEventListener("submit", (event) => {
    event.preventDefault()
    const field = $("#ssh-credential-file")
    const file = field.files[0]
    const id = $("#ssh-credential-login").value
    if (!id) {
      toast("Choose a saved login profile first.", "error")
      $("#ssh-credential-login").focus()
      return
    }
    if (!file) {
      toast("Choose an OpenSSH Ed25519 private key file first.", "error")
      field.focus()
      return
    }
    field.value = ""
    void sshAccessAction(async () => {
      if (file.size > 8192) throw new Error("The SSH private key file must be at most 8 KiB.")
      if (state.sshAccess.credentials.some(({ targetId, present }) => targetId === id && present) &&
          !await confirmAction({ title: "Rotate SSH key", message: `Replace the gateway key for ${id}?`, confirmLabel: "Rotate key" })) return
      fillSshAccess(await api(`/api/ssh/logins/${encodeURIComponent(id)}/credential`, {
        method: "PUT",
        body: { revision: state.sshAccess.revision, privateKey: await file.text() },
      }), false)
      toast("SSH key imported.")
    })
  })
  $("#ssh-credential-revoke").addEventListener("click", () => {
    const id = $("#ssh-credential-login").value
    if (!id) return
    void sshAccessAction(async () => {
      if (!await confirmAction({
        title: "Remove SSH key", message: `Stop new SSH calls to ${id}?`, confirmLabel: "Remove key", danger: true,
      })) return
      fillSshAccess(await api(`/api/ssh/logins/${encodeURIComponent(id)}/credential`, {
        method: "DELETE", body: { revision: state.sshAccess.revision },
      }), false)
      toast("SSH key removed.")
    })
  })
  $("#workspace-refresh-btn").addEventListener("click", () => {
    void loadWorkspaceRequests().catch(toastError)
  })
  $("#settings-form").addEventListener("input", () => updateRestartNote(false))
  $("#settings-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const values = readSettingsForm()
    if (!values.bind) {
      toast("Bind address is required.", "error")
      return
    }
    for (const field of ["port", "tunnelPort"]) {
      if (
        !Number.isInteger(values[field]) ||
        values[field] < 1 ||
        values[field] > 65535
      ) {
        toast("Ports must be numbers between 1 and 65535.", "error")
        return
      }
    }
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      const data = await api("/api/settings", { method: "PUT", body: values })
      if (data.settings) {
        state.settingsInitial = { ...data.settings }
        fillSettingsForm(data.settings)
      } else {
        state.settingsInitial = { ...values }
      }
      if (data.restartRequired) {
        updateRestartNote(true)
        toast(
          "Settings saved. Restart the gateway for these changes to take effect.",
          "warn"
        )
      } else {
        $("#restart-note").hidden = true
        toast("Settings saved.")
      }
    } catch (error) {
      toastError(error)
    } finally {
      if (submit) submit.disabled = false
    }
  })

  $("#tunnel-start-btn").addEventListener(
    "click",
    () => void tunnelAction("start")
  )
  $("#tunnel-stop-btn").addEventListener(
    "click",
    () => void tunnelAction("stop")
  )
  $("#tunnel-restart-btn").addEventListener(
    "click",
    () => void tunnelAction("restart")
  )

  $("#password-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const current = $("#pw-current").value
    const next = $("#pw-next").value
    const confirm = $("#pw-confirm").value
    if (next.length < 10) {
      toast("New password must be at least 10 characters.", "error")
      return
    }
    if (next !== confirm) {
      toast("New passwords do not match.", "error")
      return
    }
    const submit = event.target.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
    try {
      await api("/api/password", {
        method: "POST",
        body: { current, next },
      })
      event.target.reset()
      toast("Password changed.")
    } catch (error) {
      toastError(error)
    } finally {
      if (submit) submit.disabled = false
    }
  })

  window.addEventListener("hashchange", route)
}

/* ── Boot ─────────────────────────────────────────────────────────── */

async function boot() {
  bindEvents()
  try {
    const setup = await api("/api/setup")
    if (setup.needsSetup) {
      showAuth("setup", setup.setupToken)
      return
    }
    if (setup.needsLogin) {
      showAuth("login")
      return
    }
    await enterApp()
  } catch (error) {
    showAuth("login")
    setFormError("login-error", error.message)
  }
}

void boot()
