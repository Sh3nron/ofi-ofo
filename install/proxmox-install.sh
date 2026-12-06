#!/usr/bin/env bash
# OFI OFO — in-guest installer.
#
# Run this INSIDE the Debian/Ubuntu LXC (or VM) that will host the gateway,
# as root. install/proxmox.sh runs it for you over `pct exec`; it can also be
# run by hand to update an existing install:
#
#   curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh | bash
#   OFIOFO_REF=my-branch bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/my-branch/install/proxmox-install.sh)"
#
# To install from a trusted local git archive, set OFIOFO_ARCHIVE to its
# absolute path. Otherwise the installer fetches the GitHub source archive.
#
# Idempotent: re-running refreshes the code in /opt/ofi-ofo and restarts
# the service. It never touches /var/lib/ofi-ofo (keys, devices, audit).
#
# Everything runs from main(), so a truncated `curl ... | bash` download is
# parsed but never executed.

set -Eeuo pipefail
shopt -s inherit_errexit

# ── Presentation ─────────────────────────────────────────────────────────────

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  RED=$'\033[0;31m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[1;33m'
  CYAN=$'\033[0;36m'
  NC=$'\033[0m'
else
  RED=""
  GREEN=""
  YELLOW=""
  CYAN=""
  NC=""
fi

msg_info() {
  printf '%s[INFO]%s %s\n' "$CYAN" "$NC" "$*"
}

msg_ok() {
  printf '%s[OK]%s %s\n' "$GREEN" "$NC" "$*"
}

msg_warn() {
  printf '%s[WARN]%s %s\n' "$YELLOW" "$NC" "$*" >&2
}

msg_error() {
  printf '%s[ERROR]%s %s\n' "$RED" "$NC" "$*" >&2
}

die() {
  msg_error "$*"
  exit 1
}

usage() {
  cat <<'EOF'
Usage: proxmox-install.sh

Installs or updates OFI OFO on a Debian or Ubuntu guest that boots systemd.
Run it as root inside the guest (sudo works); it does not need a Proxmox node.

It installs the runtime packages (including adb), Node.js 26 when needed,
the gateway source in /opt/ofi-ofo and a hardened systemd unit, then waits
for /api/health. Re-running updates the code in place and restarts the
service; /var/lib/ofi-ofo (keys, devices, audit, tunnel identity) is kept.

Environment:
  OFIOFO_REF       branch, tag or commit to install (default: main)
  OFIOFO_ARCHIVE   absolute path to a local ofi-ofo .tar.gz instead of GitHub
  NO_COLOR         set (non-empty) to disable colour on a terminal

Examples:
  curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh | sudo bash
  sudo OFIOFO_REF=v0.1.0 bash proxmox-install.sh
  sudo OFIOFO_ARCHIVE=/root/ofi-ofo-source.tar.gz bash proxmox-install.sh
EOF
}

# ── Traps ────────────────────────────────────────────────────────────────────

STAGE_DIR=""
cleanup_stage() {
  if [[ -n "${STAGE_DIR:-}" && -d "${STAGE_DIR:-}" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup_stage EXIT

error_handler() {
  local line_no="${1:-unknown}"
  printf '\n\033[0;31m[ERROR]\033[0m Install failed at line %s of proxmox-install.sh. Your data in /var/lib/ofi-ofo was not touched.\n' "$line_no" >&2
  exit 1
}
trap 'error_handler "$LINENO"' ERR

# ── Preflight ────────────────────────────────────────────────────────────────

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "Run this installer as root inside the guest (try: sudo bash proxmox-install.sh)."
  fi
}

preflight() {
  local os_id=""

  if [[ ! -r /etc/os-release ]]; then
    die "/etc/os-release not found; this installer targets Debian/Ubuntu."
  fi
  os_id="$(awk -F= '$1 == "ID" {print $2; exit}' /etc/os-release | tr -d '"')"
  case "$os_id" in
    debian | ubuntu) ;;
    *) die "Unsupported OS '${os_id:-unknown}'. This installer supports Debian and Ubuntu only." ;;
  esac
  if ! command -v systemctl >/dev/null 2>&1 || [[ ! -d /run/systemd/system ]]; then
    die "This installer needs a booted systemd guest. Use the Docker installer for a container without systemd."
  fi

  OFIOFO_REF="${OFIOFO_REF:-main}"
  if ! [[ "$OFIOFO_REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    die "OFIOFO_REF contains unsupported characters: $OFIOFO_REF"
  fi
  OFIOFO_ARCHIVE="${OFIOFO_ARCHIVE:-}"
  if [[ -n "$OFIOFO_ARCHIVE" ]]; then
    [[ "$OFIOFO_ARCHIVE" == /* && -f "$OFIOFO_ARCHIVE" && -r "$OFIOFO_ARCHIVE" ]] \
      || die "OFIOFO_ARCHIVE must be the absolute path to a readable local .tar.gz file."
  elif ! resolves github.com; then
    die "Cannot resolve github.com from this guest. The installer downloads OFI OFO from GitHub; fix DNS/network access, or set OFIOFO_ARCHIVE to a local .tar.gz copy."
  fi
}

# resolves HOST — DNS check with a short timeout (used by the network preflight).
resolves() {
  local host="$1"
  if command -v getent >/dev/null 2>&1; then
    timeout 15 getent hosts "$host" >/dev/null 2>&1
  else
    timeout 15 bash -c "exec 3<>/dev/tcp/${host}/443" >/dev/null 2>&1
  fi
}

# ── Packages ─────────────────────────────────────────────────────────────────

install_packages() {
  local -a packages=(
    curl ca-certificates ffmpeg git jq openssh-client poppler-utils python3
    tesseract-ocr tesseract-ocr-eng unzip util-linux xz-utils
  )

  export DEBIAN_FRONTEND=noninteractive

  msg_info "Updating apt and installing prerequisites (curl, git, jq, adb, ...)..."
  if ! apt-get update; then
    die "apt-get update failed. Check the guest's apt sources and network access, then re-run."
  fi
  if ! apt-get install -y --no-install-recommends "${packages[@]}" android-tools-adb; then
    msg_warn "'android-tools-adb' unavailable; retrying with the 'adb' package."
    apt-get install -y --no-install-recommends "${packages[@]}" adb
  fi

  hash -r
  if ! command -v adb >/dev/null 2>&1; then
    die "'adb' is still not available after apt install. Check the apt sources and re-run."
  fi
  msg_ok "adb: $(adb version | head -n 1)"
}

# ── Node.js 26 (tarball fallback is the official nodejs.org build) ───────────

node_is_supported() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || return 1
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit((major === 22 && minor >= 18) || major === 24 || major === 26 ? 0 : 1)'
}

install_node_via_nodesource() {
  local setup_file=""
  setup_file="$(mktemp)" || return 1
  if ! curl -fsSL https://deb.nodesource.com/setup_26.x -o "$setup_file"; then
    rm -f "$setup_file"
    return 1
  fi
  if ! bash "$setup_file"; then
    rm -f "$setup_file"
    return 1
  fi
  rm -f "$setup_file"
  if ! apt-get install -y nodejs; then
    return 1
  fi
  hash -r
  node_is_supported
}

install_node_from_tarball() {
  local arch=""
  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *) die "Unsupported CPU architecture '$(uname -m)' for the Node.js tarball fallback." ;;
  esac

  msg_info "Installing Node.js 26 from the official tarball (linux-${arch})..."
  local shasums=""
  shasums="$(curl -fsSL https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt)"

  local tarball=""
  tarball="$(printf '%s\n' "$shasums" | grep "linux-${arch}.tar.xz" | awk '{print $2; exit}' || true)"
  if [[ -z "$tarball" ]]; then
    die "Could not find a linux-${arch} tarball in the Node.js v26 index."
  fi
  local expected=""
  expected="$(printf '%s\n' "$shasums" | grep " ${tarball}$" | awk '{print $1; exit}' || true)"

  local tmp_dir=""
  tmp_dir="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/latest-v26.x/${tarball}" -o "${tmp_dir}/${tarball}"

  if [[ -n "$expected" ]] && command -v sha256sum >/dev/null 2>&1; then
    local actual=""
    actual="$(sha256sum "${tmp_dir}/${tarball}" | awk '{print $1}')"
    if [[ "$actual" != "$expected" ]]; then
      rm -rf "$tmp_dir"
      die "Node.js tarball checksum mismatch (expected ${expected}, got ${actual}); refusing to install."
    fi
    msg_ok "Node.js tarball checksum verified."
  else
    msg_warn "sha256sum unavailable; skipping tarball checksum verification."
  fi

  tar -xJf "${tmp_dir}/${tarball}" -C /usr/local --strip-components=1
  rm -rf "$tmp_dir"
  hash -r
}

install_node() {
  if node_is_supported; then
    msg_ok "Node.js $(node -v) already present; skipping Node install."
  else
    msg_info "Installing Node.js 26 via NodeSource..."
    if install_node_via_nodesource; then
      msg_ok "Node.js $(node -v) installed via NodeSource."
    else
      msg_warn "NodeSource install failed; falling back to the official nodejs.org tarball."
      install_node_from_tarball
    fi
  fi

  if ! node_is_supported; then
    die "Node.js 22.18+, 24.x or 26.x with npm is required (found: $(node -v 2>/dev/null || echo none))."
  fi
  msg_ok "node $(node -v), npm $(npm -v)"
}

# ── Service user and data directory ──────────────────────────────────────────

ensure_user_and_data_dir() {
  if ! id -u ofi >/dev/null 2>&1; then
    msg_info "Creating system user 'ofi' (no login shell)..."
    useradd --system --user-group \
      --home-dir "$DATA_DIR" --no-create-home \
      --shell /usr/sbin/nologin ofi
  fi

  install -d -m 0700 -o ofi -g ofi "$DATA_DIR"
  msg_ok "Data directory ${DATA_DIR} ready (0700, ofi:ofi)."
}

# ── Fetch and refresh the source ─────────────────────────────────────────────

fetch_source() {
  STAGE_DIR="$(mktemp -d)"
  mkdir -p "${STAGE_DIR}/extract"
  if [[ -n "$OFIOFO_ARCHIVE" ]]; then
    msg_info "Reading OFI OFO from the supplied local archive..."
    tar -xzf "$OFIOFO_ARCHIVE" -C "${STAGE_DIR}/extract"
  else
    local url="https://github.com/Sh3nron/ofi-ofo/archive/${OFIOFO_REF}.tar.gz"
    msg_info "Downloading OFI OFO (ref: ${OFIOFO_REF}) from GitHub..."
    if ! curl -fsSL "$url" -o "${STAGE_DIR}/repo.tar.gz"; then
      die "Could not download ${url}. Check the ref name and the guest's network access."
    fi
    tar -xzf "${STAGE_DIR}/repo.tar.gz" -C "${STAGE_DIR}/extract"
  fi

  local src_dir=""
  src_dir="$(find "${STAGE_DIR}/extract" -mindepth 1 -maxdepth 1 -type d -print -quit)"
  if [[ -z "$src_dir" || ! -f "${src_dir}/src/main.ts" ]]; then
    die "Source archive does not look like ofi-ofo (src/main.ts missing). Refusing to continue."
  fi

  msg_info "Installing gateway dependencies in the staged checkout..."
  npm ci --omit=dev --prefix "$src_dir"

  if [[ -e "$INSTALL_DIR" ]]; then
    BACKUP_DIR="/opt/ofi-ofo.backup.$(date +%Y%m%d%H%M%S)"
    mv "$INSTALL_DIR" "$BACKUP_DIR"
    msg_info "Previous install moved aside to ${BACKUP_DIR} (removed once the new version is healthy)."
  fi
  mv "$src_dir" "$INSTALL_DIR"
  msg_ok "Source installed at ${INSTALL_DIR}."
}

# ── Environment file and systemd unit ────────────────────────────────────────

write_env_file() {
  if [[ ! -e "$ENV_FILE" ]]; then
    msg_info "Creating ${ENV_FILE}..."
    (
      umask 077
      cat >"$ENV_FILE" <<'EOF'
# OFI OFO — written by install/proxmox-install.sh. Edit with care:
# bind/port/tunnel changes stored here are read when the state file is first
# created; later changes are made in the dashboard (some need a restart).
OFIOFO_BIND=0.0.0.0
OFIOFO_PORT=7420
OFIOFO_TUNNEL=1
OFIOFO_TUNNEL_PORT=7421
OFIOFO_TUNNEL_ROUTE=ofi-ofo
OFIOFO_DATA_DIR=/var/lib/ofi-ofo
# adb keeps its pairing keys in $HOME/.android; the data directory is the one
# path the service may write under ProtectSystem=strict.
HOME=/var/lib/ofi-ofo
XDG_CONFIG_HOME=/var/lib/ofi-ofo/xdg/config
XDG_DATA_HOME=/var/lib/ofi-ofo/xdg/data
XDG_STATE_HOME=/var/lib/ofi-ofo/xdg/state
OFIOFO_LOG_LEVEL=info
EOF
    )
  fi
  chmod 0600 "$ENV_FILE"
}

write_unit() {
  msg_info "Writing the systemd unit..."
  cat >"$UNIT_FILE" <<'EOF'
[Unit]
Description=OFI OFO
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ofi
Group=ofi
EnvironmentFile=/etc/ofi-ofo.env
WorkingDirectory=/opt/ofi-ofo
ExecStart=/usr/bin/env node src/main.ts serve
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/ofi-ofo
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_FILE"
}

# ── Start and verify ─────────────────────────────────────────────────────────

# gateway_setting KEY DEFAULT — read a saved setting, falling back to the
# environment file and then to the built-in default.
gateway_setting() {
  local key="$1"
  local fallback="$2"
  local value=""

  if command -v jq >/dev/null 2>&1 && [[ -r "${DATA_DIR}/gateway.json" ]]; then
    value="$(jq -r --arg key "$key" '.settings[$key] // empty' "${DATA_DIR}/gateway.json" 2>/dev/null || true)"
  fi
  if [[ -z "$value" && -r "$ENV_FILE" ]]; then
    value="$(awk -F= -v key="OFIOFO_${key^^}" '$1 == key { print $2; exit }' "$ENV_FILE" 2>/dev/null || true)"
  fi
  if [[ -z "$value" ]]; then
    value="$fallback"
  fi
  printf '%s' "$value"
}

# health_url — the dashboard listener's own URL. A wildcard bind is reached on
# loopback; a specific bind must be dialled directly.
health_url() {
  local bind=""
  local port=""
  bind="$(gateway_setting bind 0.0.0.0)"
  port="$(gateway_setting port 7420)"
  case "$bind" in
    "" | 0.0.0.0 | "::" | "[::]") bind="127.0.0.1" ;;
  esac
  printf 'http://%s:%s/api/health' "$bind" "$port"
}

wait_for_health() {
  local attempts="${1:-30}"
  local attempt
  local url=""
  url="$(health_url)"
  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

start_service() {
  systemctl daemon-reload
  systemctl enable ofi-ofo >/dev/null
  msg_info "Restarting ofi-ofo..."
  systemctl restart ofi-ofo

  msg_info "Waiting up to 60 seconds for the gateway health endpoint..."
  if wait_for_health 30; then
    msg_ok "Gateway health check passed."
    return 0
  fi

  msg_error "The gateway did not become healthy. Recent unit status:"
  systemctl status ofi-ofo --no-pager -l || true
  msg_error "Recent journal (install backup, if any, is at: ${BACKUP_DIR:-none}):"
  journalctl -u ofi-ofo -n 50 --no-pager || true

  if [[ -n "${BACKUP_DIR:-}" && -d "$BACKUP_DIR" ]]; then
    msg_warn "Restoring the previous version from ${BACKUP_DIR}..."
    rm -rf "$INSTALL_DIR"
    mv "$BACKUP_DIR" "$INSTALL_DIR"
    BACKUP_DIR=""
    systemctl restart ofi-ofo || true
    if wait_for_health 15; then
      msg_ok "Previous version restored and healthy."
    else
      msg_error "The previous version was restored but is not healthy either; check journalctl -u ofi-ofo."
    fi
  fi
  die "Gateway health check failed after 60 seconds."
}

# ── Summary ──────────────────────────────────────────────────────────────────

print_summary() {
  local service_state=""
  local service_enabled=""
  local host_ip=""
  local setup_token_output=""
  local tunnel_enabled="false"

  service_state="$(systemctl is-active ofi-ofo 2>/dev/null || true)"
  service_enabled="$(systemctl is-enabled ofi-ofo 2>/dev/null || true)"
  host_ip="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 1 || true)"
  if [[ -z "$host_ip" ]]; then
    host_ip="127.0.0.1"
  fi

  dashboard_bind="$(gateway_setting bind 0.0.0.0)"
  dashboard_port="$(gateway_setting port 7420)"
  case "$dashboard_bind" in
    "" | 0.0.0.0 | "::" | "[::]") ;;
    *) host_ip="$dashboard_bind" ;;
  esac

  setup_token_output="$(su -s /bin/bash ofi -c "OFIOFO_DATA_DIR=${DATA_DIR} node ${INSTALL_DIR}/src/main.ts setup-token" || true)"
  if [[ -z "$setup_token_output" ]]; then
    setup_token_output="<run: su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=${DATA_DIR} node ${INSTALL_DIR}/src/main.ts setup-token'>"
  fi

  if command -v jq >/dev/null 2>&1 && [[ -r "${DATA_DIR}/gateway.json" ]]; then
    tunnel_enabled="$(jq -r '.settings.tunnelEnabled // false' "${DATA_DIR}/gateway.json" 2>/dev/null || echo false)"
  fi

  printf '\n'
  msg_ok "OFI OFO is running (state: ${service_state:-unknown}, enabled: ${service_enabled:-unknown})."
  printf '  Dashboard:   http://%s:%s\n' "$host_ip" "$dashboard_port"
  printf '  Setup token: %s\n' "$setup_token_output"
  if [[ "$tunnel_enabled" == "true" ]]; then
    printf '\nOpenTunnel: enabled. The gateway is publishing its key-authenticated\n'
    printf '  MCP/REST listener through OpenTunnel, so a cloud client such as Alia can\n'
    printf '  reach it without port forwarding. The dashboard itself stays LAN-only.\n'
    printf '  The public MCP URL is shown under Settings > Remote access. To keep\n'
    printf '  this install LAN-only, turn Remote access off in Settings (or set\n'
    printf '  OFIOFO_TUNNEL=0 in %s before its first start).\n' "$ENV_FILE"
  fi
  printf '\nNext steps:\n'
  printf '  1. Open the dashboard URL above and enter the setup token to create\n'
  printf '     the gateway admin username and password.\n'
  printf '  2. Follow "Get set up" on the Overview: add a device, then create an\n'
  printf '     agent. The New Agent sheet shows its ofo_... key once, together with\n'
  printf '     a ready-to-paste config (MCP URL plus Authorization header).\n'
  printf '  3. Paste that config into Alia or any MCP client, e.g. Settings ->\n'
  printf '     Integrations -> Add connection, header Authorization: Bearer <key>.\n'
  printf '\nUseful commands:\n'
  printf '  systemctl status ofi-ofo\n'
  printf '  journalctl -u ofi-ofo -f\n'
  printf '  su -s /bin/bash ofi -c "OFIOFO_DATA_DIR=%s node %s/src/main.ts doctor"\n' "$DATA_DIR" "$INSTALL_DIR"
}

# ── Main ─────────────────────────────────────────────────────────────────────

main() {
  local arg=""

  for arg in "$@"; do
    case "$arg" in
      -h | --help)
        usage
        exit 0
        ;;
      *) die "Unknown argument: $arg (try --help)" ;;
    esac
  done

  INSTALL_DIR="/opt/ofi-ofo"
  DATA_DIR="/var/lib/ofi-ofo"
  ENV_FILE="/etc/ofi-ofo.env"
  UNIT_FILE="/etc/systemd/system/ofi-ofo.service"
  BACKUP_DIR=""

  require_root
  preflight
  install_packages
  install_node
  ensure_user_and_data_dir
  fetch_source
  write_env_file
  write_unit
  start_service

  if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
    rm -rf "$BACKUP_DIR"
    msg_info "Removed the previous-install backup at ${BACKUP_DIR}."
  fi

  print_summary
}

main "$@"
