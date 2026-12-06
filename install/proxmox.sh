#!/usr/bin/env bash
# OFI OFO — Proxmox VE installer.
#
# Run this in the Proxmox node shell (as root). It prompts for container
# settings (community-scripts style: whiptail when available, plain prompts
# otherwise), downloads a Debian template, creates the LXC with `pct create`,
# starts it, and runs install/proxmox-install.sh inside the container.
#
# One-liner:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
#
# Test a branch/tag instead of main by setting OFIOFO_REF, e.g.:
#   OFIOFO_REF=my-branch bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/my-branch/install/proxmox.sh)"
#
# Unattended (accept every default):
#   OFIOFO_ASSUME_YES=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
#
# This script never deletes anything and never overwrites an existing
# container ID without asking (unattended runs stop with an error instead).
#
# Everything runs from main(), so a truncated `bash -c "$(curl ...)"`
# download is parsed but never executed.

set -Eeuo pipefail
shopt -s inherit_errexit

# ── Presentation ─────────────────────────────────────────────────────────────

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  RED=$'\033[0;31m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[1;33m'
  CYAN=$'\033[0;36m'
  BOLD=$'\033[1m'
  NC=$'\033[0m'
else
  RED=""
  GREEN=""
  YELLOW=""
  CYAN=""
  BOLD=""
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
Usage: proxmox.sh

Creates a Debian LXC container on this Proxmox VE node and installs OFI OFO
inside it. Run as root in the node shell (not inside a container or VM).

Prompts for container ID, hostname, resources, bridge, IPv4 and storage;
press Enter to accept each default. Set OFIOFO_ASSUME_YES=1 to accept every
default without prompting (unattended).

Environment:
  OFIOFO_REF          branch, tag or commit to install (default: main)
  OFIOFO_ASSUME_YES   1 to accept every default without prompting
  OFIOFO_CTID         container ID for unattended runs (default: next free ID)
  NO_COLOR            set (non-empty) to disable colour on a terminal

Example:
  bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
EOF
}

# ── Traps ────────────────────────────────────────────────────────────────────

error_handler() {
  local line_no="${1:-unknown}"
  printf '\n\033[0;31m[ERROR]\033[0m Install failed at line %s of proxmox.sh. Nothing was deleted; fix the cause and re-run.\n' "$line_no" >&2
  exit 1
}
trap 'error_handler "$LINENO"' ERR

# ── Prompts ──────────────────────────────────────────────────────────────────
# Prompt helpers never run in command substitution: they set PROMPT_RESULT /
# YESNO_RESULT in the main shell so a cancelled dialog can abort the script.
# In unattended mode they return the default without touching the terminal.

ASSUME_DEFAULTS=0
if [[ "${OFIOFO_ASSUME_YES:-}" == "1" ]]; then
  ASSUME_DEFAULTS=1
fi

USE_WHIPTAIL=0
if [[ "$ASSUME_DEFAULTS" != "1" ]] && command -v whiptail >/dev/null 2>&1 && [[ -t 0 ]]; then
  USE_WHIPTAIL=1
fi

# prompt_input "Label" "default"  →  PROMPT_RESULT
prompt_input() {
  local label="$1"
  local default_value="$2"

  if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
    PROMPT_RESULT="$default_value"
    return 0
  fi

  if [[ "$USE_WHIPTAIL" == "1" ]]; then
    # whiptail draws its UI on stdout and writes the result to stderr, so the
    # classic fd swap sends the UI to the terminal and captures the result.
    if ! PROMPT_RESULT="$(whiptail --title "OFI OFO" --inputbox "$label" 12 72 "$default_value" 3>&1 1>&2 2>&3)"; then
      die "Cancelled at prompt: $label"
    fi
  else
    PROMPT_RESULT=""
    read -rp "$label [$default_value]: " PROMPT_RESULT </dev/tty 2>/dev/null || PROMPT_RESULT=""
  fi
  PROMPT_RESULT="${PROMPT_RESULT:-$default_value}"
}

# prompt_password "Label"  →  PROMPT_RESULT (may be empty)
prompt_password() {
  local label="$1"

  if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
    PROMPT_RESULT=""
    return 0
  fi

  if [[ "$USE_WHIPTAIL" == "1" ]]; then
    if ! PROMPT_RESULT="$(whiptail --title "OFI OFO" --passwordbox "$label" 12 72 "" 3>&1 1>&2 2>&3)"; then
      die "Cancelled at prompt: $label"
    fi
  else
    PROMPT_RESULT=""
    read -rsp "$label " PROMPT_RESULT </dev/tty 2>/dev/null || PROMPT_RESULT=""
    printf '\n' >/dev/tty 2>/dev/null || true
  fi
}

# prompt_yesno "Question?" "1|0"  →  YESNO_RESULT (always returns 0)
prompt_yesno() {
  local label="$1"
  local default_yes="${2:-1}"
  local rc

  YESNO_RESULT="$default_yes"
  if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
    return 0
  fi

  if [[ "$USE_WHIPTAIL" == "1" ]]; then
    # whiptail focuses Yes by default and only offers --defaultno (there is
    # no --defaultyes), so pass no flag for a default-yes question.
    local -a default_args=()
    if [[ "$default_yes" != "1" ]]; then
      default_args+=("--defaultno")
    fi
    rc=0
    if whiptail --title "OFI OFO" "${default_args[@]}" --yesno "$label" 12 72; then
      YESNO_RESULT=1
    else
      rc=$?
      if [[ "$rc" == "1" ]]; then
        YESNO_RESULT=0
      else
        die "Cancelled at prompt: $label"
      fi
    fi
    return 0
  fi

  local hint="Y/n"
  if [[ "$default_yes" != "1" ]]; then
    hint="y/N"
  fi
  local answer=""
  read -rp "$label [$hint]: " answer </dev/tty 2>/dev/null || answer=""

  case "${answer,,}" in
    y | yes) YESNO_RESULT=1 ;;
    n | no) YESNO_RESULT=0 ;;
    "")
      YESNO_RESULT="$default_yes"
      ;;
    *)
      msg_warn "Please answer y or n; using the default."
      YESNO_RESULT="$default_yes"
      ;;
  esac
  return 0
}

# pick_storage "Label" "storage1" ["storage2" ...]  →  PROMPT_RESULT
pick_storage() {
  local label="$1"
  shift
  local -a options=("$@")
  local item
  local index

  if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
    PROMPT_RESULT="${options[0]}"
    return 0
  fi

  if [[ "$USE_WHIPTAIL" == "1" ]]; then
    local -a menu_args=()
    for item in "${options[@]}"; do
      menu_args+=("$item" "")
    done
    if ! PROMPT_RESULT="$(whiptail --title "OFI OFO" --menu "$label" 16 72 10 "${menu_args[@]}" 3>&1 1>&2 2>&3)"; then
      die "Cancelled while choosing $label"
    fi
    return 0
  fi

  printf '%s\n' "$label" >&2
  index=1
  for item in "${options[@]}"; do
    printf '  %s) %s\n' "$index" "$item" >&2
    index=$((index + 1))
  done
  local choice=""
  read -rp "Enter number [1]: " choice </dev/tty 2>/dev/null || choice=""
  if [[ -z "$choice" ]]; then
    choice=1
  fi
  if ! [[ "$choice" =~ ^[0-9]+$ ]] || ((10#$choice < 1 || 10#$choice > ${#options[@]})); then
    die "Invalid choice: $choice"
  fi
  PROMPT_RESULT="${options[$((10#$choice - 1))]}"
}

# ── Validation & detection ───────────────────────────────────────────────────

require_positive_int() {
  local name="$1"
  local value="$2"
  if ! [[ "$value" =~ ^[1-9][0-9]*$ ]]; then
    die "$name must be a positive whole number (got: $value)"
  fi
}

is_ipv4() {
  local value="$1"
  [[ "$value" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local octet=""
  local IFS=.
  for octet in $value; do
    ((10#$octet <= 255)) || return 1
  done
}

# First bridge declared in /etc/network/interfaces*, defaulting to vmbr0.
detect_default_bridge() {
  local file=""
  local candidate=""
  for file in /etc/network/interfaces /etc/network/interfaces.d/*; do
    if [[ ! -f "$file" ]]; then
      continue
    fi
    candidate="$(awk '$1 == "auto" && $2 ~ /^vmbr[0-9]+$/ {print $2; exit}' "$file")"
    if [[ -n "$candidate" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  printf 'vmbr0'
}

# list_storages vztmpl|rootdir — one active storage name per line.
# `pvesm status` prints a header row and includes inactive storages; skip both.
list_storages() {
  pvesm status -content "$1" 2>/dev/null \
    | awk 'NR > 1 && NF > 1 && $3 == "active" { print $1 }' || true
}

# 128 bits of hex: strong, and trivial to type/copy from the summary.
generate_password() {
  local generated=""
  if command -v openssl >/dev/null 2>&1; then
    generated="$(openssl rand -hex 16 2>/dev/null || true)"
  fi
  if [[ -z "$generated" ]]; then
    generated="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  printf '%s' "$generated"
}

# ── Preflight ────────────────────────────────────────────────────────────────

preflight() {
  local required_cmd=""

  if [[ "${EUID}" -ne 0 ]]; then
    die "Run this script as root in the Proxmox VE node shell."
  fi

  for required_cmd in pct pveversion pvesh pveam pvesm; do
    if ! command -v "$required_cmd" >/dev/null 2>&1; then
      die "'$required_cmd' not found. Run this on a Proxmox VE node shell, not inside an LXC or VM."
    fi
  done

  if [[ ! -t 0 && "$ASSUME_DEFAULTS" != "1" ]]; then
    die "This installer asks for container settings. Run it from an interactive terminal, or set OFIOFO_ASSUME_YES=1 to accept every default."
  fi

  OFIOFO_REF="${OFIOFO_REF:-main}"
  if ! [[ "$OFIOFO_REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    die "OFIOFO_REF contains unsupported characters: $OFIOFO_REF"
  fi
  export OFIOFO_REF

  RAW_URL="https://raw.githubusercontent.com/Sh3nron/ofi-ofo/${OFIOFO_REF}"
}

header_info() {
  printf '\n'
  printf '%s======================================================================%s\n' "$BOLD" "$NC"
  printf '  %sOFI OFO — Proxmox VE installer%s\n' "$BOLD" "$NC"
  printf '  Creates a Debian LXC container and installs the gateway inside it.\n'
  printf '%s======================================================================%s\n' "$BOLD" "$NC"
  printf '\n'
}

print_password_note() {
  if [[ "$PASSWORD_GENERATED" == "1" ]]; then
    msg_warn "Generated root password for container ${CTID} (shown once, save it now): ${PASSWORD}"
  fi
}

# collect_settings — prompt for (or default) everything needed for pct create.
collect_settings() {
  local default_ctid=""
  local template_storages=()
  local rootfs_storages=()
  local ipv4_input=""
  local prefix=""

  default_ctid="$(pvesh get /cluster/nextid | tr -d '"[:space:]')"
  DEFAULT_CTID="${OFIOFO_CTID:-$default_ctid}"
  require_positive_int "Container ID" "$DEFAULT_CTID"
  DEFAULT_BRIDGE="$(detect_default_bridge)"

  mapfile -t template_storages < <(list_storages vztmpl)
  if [[ "${#template_storages[@]}" -eq 0 ]]; then
    die "No active storage with content type 'vztmpl' found (pvesm status -content vztmpl). Enable template content on a storage first."
  fi

  mapfile -t rootfs_storages < <(list_storages rootdir)
  if [[ "${#rootfs_storages[@]}" -eq 0 ]]; then
    die "No active storage with content type 'rootdir' found (pvesm status -content rootdir). Enable container storage first."
  fi

  # ── Basic settings ───────────────────────────────────────────────────────

  prompt_input "Container ID" "$DEFAULT_CTID"
  CTID="$PROMPT_RESULT"
  require_positive_int "Container ID" "$CTID"

  while pct status "$CTID" >/dev/null 2>&1; do
    if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
      die "Container ${CTID} already exists. Set OFIOFO_CTID to a free container ID and re-run."
    fi
    msg_warn "Container $CTID already exists; 'pct create' would refuse to reuse this ID."
    prompt_yesno "Enter a different container ID?" 1
    if [[ "$YESNO_RESULT" != "1" ]]; then
      die "Aborting: container $CTID already exists and nothing was changed."
    fi
    prompt_input "Container ID" "$DEFAULT_CTID"
    CTID="$PROMPT_RESULT"
    require_positive_int "Container ID" "$CTID"
  done

  prompt_input "Hostname" "ofi-ofo"
  HOSTNAME="$PROMPT_RESULT"
  if ! [[ "$HOSTNAME" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]]; then
    die "Invalid hostname: $HOSTNAME"
  fi

  prompt_input "CPU cores" "2"
  CORES="$PROMPT_RESULT"
  require_positive_int "CPU cores" "$CORES"

  prompt_input "Memory (MiB)" "2048"
  RAM="$PROMPT_RESULT"
  require_positive_int "Memory (MiB)" "$RAM"

  prompt_input "Root disk size (GiB)" "8"
  DISK="$PROMPT_RESULT"
  require_positive_int "Root disk size (GiB)" "$DISK"

  prompt_input "Network bridge" "$DEFAULT_BRIDGE"
  BRIDGE="$PROMPT_RESULT"
  if ! [[ "$BRIDGE" =~ ^[A-Za-z0-9._-]+$ ]]; then
    die "Invalid bridge name: $BRIDGE"
  fi

  prompt_input "IPv4: 'dhcp' or a static CIDR address (e.g. 192.168.1.50/24)" "dhcp"
  ipv4_input="$PROMPT_RESULT"
  GATEWAY=""
  if [[ "$ipv4_input" == "dhcp" ]]; then
    IPCONFIG="dhcp"
  else
    if ! [[ "$ipv4_input" =~ ^([0-9.]+)/([0-9]{1,2})$ ]]; then
      die "Static IPv4 must be in CIDR form, e.g. 192.168.1.50/24 (got: $ipv4_input). Use 'dhcp' for DHCP."
    fi
    prefix="${BASH_REMATCH[2]}"
    if ! is_ipv4 "${BASH_REMATCH[1]}"; then
      die "Static IPv4 address is not valid (got: ${BASH_REMATCH[1]})."
    fi
    if ((10#$prefix < 1 || 10#$prefix > 32)); then
      die "Static IPv4 prefix must be between 1 and 32 (got: ${prefix})."
    fi
    IPCONFIG="$ipv4_input"
    prompt_input "Default gateway (IPv4 address)" ""
    GATEWAY="$PROMPT_RESULT"
    if ! is_ipv4 "$GATEWAY"; then
      die "Gateway must be an IPv4 address (got: $GATEWAY)"
    fi
  fi

  if [[ "${#template_storages[@]}" -eq 1 ]]; then
    TEMPLATE_STORAGE="${template_storages[0]}"
  else
    msg_info "Template storages available: ${template_storages[*]}"
    pick_storage "Template storage" "${template_storages[@]}"
    TEMPLATE_STORAGE="$PROMPT_RESULT"
  fi

  if [[ "${#rootfs_storages[@]}" -eq 1 ]]; then
    ROOTFS_STORAGE="${rootfs_storages[0]}"
  else
    msg_info "Rootfs storages available: ${rootfs_storages[*]}"
    pick_storage "Container rootfs storage" "${rootfs_storages[@]}"
    ROOTFS_STORAGE="$PROMPT_RESULT"
  fi

  prompt_password "Root password for the container (leave blank to generate a strong one)"
  PASSWORD="$PROMPT_RESULT"
  PASSWORD_GENERATED=0
  if [[ -z "$PASSWORD" ]]; then
    PASSWORD="$(generate_password)"
    PASSWORD_GENERATED=1
  fi
  if [[ -z "$PASSWORD" ]]; then
    die "Could not generate a root password (openssl and /dev/urandom unavailable)."
  fi
}

advanced_settings() {
  UNPRIVILEGED=1
  NESTING=1
  ONBOOT=1
  START_AFTER_CREATE=1
  TAGS="ofi;ofo"

  if [[ "$ASSUME_DEFAULTS" == "1" ]]; then
    return 0
  fi

  if [[ "$USE_WHIPTAIL" == "1" ]]; then
    local advanced_result=""
    if ! advanced_result="$(whiptail --title "OFI OFO" --checklist "Advanced settings (Space toggles, Tab moves focus, Enter confirms)" 18 72 5 \
      "unprivileged" "Unprivileged container" ON \
      "nesting" "Enable nesting feature" ON \
      "onboot" "Start on host boot" ON \
      "start" "Start after create and install now" ON 3>&1 1>&2 2>&3)"; then
      die "Cancelled on the advanced settings page."
    fi
    UNPRIVILEGED=0
    NESTING=0
    ONBOOT=0
    START_AFTER_CREATE=0
    if [[ "$advanced_result" == *"unprivileged"* ]]; then
      UNPRIVILEGED=1
    fi
    if [[ "$advanced_result" == *"nesting"* ]]; then
      NESTING=1
    fi
    if [[ "$advanced_result" == *"onboot"* ]]; then
      ONBOOT=1
    fi
    if [[ "$advanced_result" == *"start"* ]]; then
      START_AFTER_CREATE=1
    fi
  else
    prompt_yesno "Use an unprivileged container?" 1
    UNPRIVILEGED="$YESNO_RESULT"
    prompt_yesno "Enable the nesting feature? (not required by the gateway today)" 1
    NESTING="$YESNO_RESULT"
    prompt_yesno "Start the container when the host boots?" 1
    ONBOOT="$YESNO_RESULT"
    prompt_yesno "Start the container after creation and install the gateway now?" 1
    START_AFTER_CREATE="$YESNO_RESULT"
  fi

  prompt_input "Container tags (semicolon-separated)" "ofi;ofo"
  TAGS="$PROMPT_RESULT"
  if [[ -z "$TAGS" ]]; then
    TAGS="ofi;ofo"
  fi
}

confirm_and_create() {
  local features=""
  local net0=""

  printf '\n'
  msg_info "Summary:"
  printf '  Container ID:    %s\n' "$CTID"
  printf '  Hostname:        %s\n' "$HOSTNAME"
  printf '  CPU / RAM / Disk: %s core(s), %s MiB, %s GiB\n' "$CORES" "$RAM" "$DISK"
  printf '  Bridge:          %s\n' "$BRIDGE"
  printf '  IPv4:            %s%s\n' "$IPCONFIG" "${GATEWAY:+ (gateway $GATEWAY)}"
  printf '  Template stg.:   %s\n' "$TEMPLATE_STORAGE"
  printf '  Rootfs storage:  %s\n' "$ROOTFS_STORAGE"
  printf '  Unprivileged:    %s\n' "$UNPRIVILEGED"
  printf '  Nesting:         %s\n' "$NESTING"
  printf '  Start on boot:   %s\n' "$ONBOOT"
  printf '  Tags:            %s\n' "$TAGS"
  printf '\n'

  prompt_yesno "Create container $CTID ($HOSTNAME) with these settings?" 1
  if [[ "$YESNO_RESULT" != "1" ]]; then
    die "Aborted before creating anything."
  fi

  # ── Debian template ──────────────────────────────────────────────────────

  msg_info "Updating the template catalogue (pveam update)..."
  pveam update

  local available_templates=""
  TEMPLATE=""
  available_templates="$(pveam available --section system 2>/dev/null || true)"
  TEMPLATE="$(printf '%s\n' "$available_templates" | awk '$1 ~ /^debian-13-standard/ {print $1; exit} $2 ~ /^debian-13-standard/ {print $2; exit}')"
  if [[ -z "$TEMPLATE" ]]; then
    msg_warn "No Debian 13 template is available; falling back to Debian 12."
    TEMPLATE="$(printf '%s\n' "$available_templates" | awk '$1 ~ /^debian-12-standard/ {print $1; exit} $2 ~ /^debian-12-standard/ {print $2; exit}')"
  fi
  if [[ -z "$TEMPLATE" ]]; then
    die "No debian-13-standard or debian-12-standard template found in 'pveam available --section system'. Check the node's network/template mirror."
  fi

  msg_info "Ensuring template ${TEMPLATE} is present on storage ${TEMPLATE_STORAGE}..."
  if pveam list "$TEMPLATE_STORAGE" 2>/dev/null | grep -F -- "$TEMPLATE" >/dev/null; then
    msg_ok "Template already present."
  else
    pveam download "$TEMPLATE_STORAGE" "$TEMPLATE"
    msg_ok "Template downloaded."
  fi

  # ── Create the container ─────────────────────────────────────────────────

  features="keyctl=1"
  if [[ "$NESTING" == "1" ]]; then
    features="nesting=1,keyctl=1"
  fi

  net0="name=eth0,bridge=${BRIDGE},ip=${IPCONFIG}"
  if [[ -n "$GATEWAY" ]]; then
    net0="${net0},gw=${GATEWAY}"
  fi

  msg_info "Creating container ${CTID} (${HOSTNAME})..."
  pct create "$CTID" "${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE}" \
    --hostname "$HOSTNAME" \
    --cores "$CORES" \
    --memory "$RAM" \
    --swap 512 \
    --rootfs "${ROOTFS_STORAGE}:${DISK}" \
    --net0 "$net0" \
    --unprivileged "$UNPRIVILEGED" \
    --features "$features" \
    --onboot "$ONBOOT" \
    --tags "$TAGS" \
    --password "$PASSWORD" \
    --description "OFI OFO"
  msg_ok "Container ${CTID} created."
}

install_inside_container() {
  local network_ready=0
  local attempt=0
  local ct_ip=""
  local setup_token_output=""

  if [[ "$START_AFTER_CREATE" != "1" ]]; then
    print_password_note
    msg_warn "Container ${CTID} was created but not started (advanced setting)."
    printf 'Start it and install the gateway with:\n'
    printf '  pct start %s\n' "$CTID"
    printf '  pct exec %s -- env OFIOFO_REF=%s bash -lc "apt-get update && apt-get install -y curl && curl -fsSL '\''%s/install/proxmox-install.sh'\'' | bash"\n' "$CTID" "$OFIOFO_REF" "$RAW_URL"
    return 0
  fi

  msg_info "Starting container ${CTID}..."
  pct start "$CTID"

  msg_info "Waiting up to 120 seconds for networking inside the container..."
  for ((attempt = 1; attempt <= 24; attempt += 1)); do
    if pct exec "$CTID" -- getent hosts deb.debian.org >/dev/null 2>&1; then
      network_ready=1
      break
    fi
    sleep 5
  done
  if [[ "$network_ready" != "1" ]]; then
    print_password_note
    die "Container ${CTID} started but DNS/network was not ready after 120 seconds. Check bridge ${BRIDGE} and IPv4 '${IPCONFIG}'. Once the container is online, install manually with: pct exec ${CTID} -- env OFIOFO_REF=${OFIOFO_REF} bash -lc \"apt-get update && apt-get install -y curl && curl -fsSL '${RAW_URL}/install/proxmox-install.sh' | bash\""
  fi
  msg_ok "Container networking is up."

  # The stock Debian template has no curl; the in-container installer is fetched
  # with it, so install the bootstrap tools over apt first.
  msg_info "Preparing the container (curl, ca-certificates)..."
  pct exec "$CTID" -- bash -lc "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates" >/dev/null
  msg_ok "Container prerequisites installed."

  msg_info "Installing the OFI OFO inside container ${CTID} (this can take a few minutes)..."
  pct exec "$CTID" -- env "OFIOFO_REF=$OFIOFO_REF" bash -lc "curl -fsSL '${RAW_URL}/install/proxmox-install.sh' | bash"
  msg_ok "In-container installer finished."

  ct_ip="$(pct exec "$CTID" -- hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 1 || true)"
  if [[ -z "$ct_ip" ]]; then
    ct_ip="<container-ip>"
  fi

  setup_token_output="$(pct exec "$CTID" -- su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts setup-token' 2>/dev/null || true)"
  if [[ -z "$setup_token_output" ]]; then
    setup_token_output="<run the setup-token command below>"
  fi

  printf '\n%s======================================================================%s\n' "$BOLD" "$NC"
  msg_ok "OFI OFO installed."
  printf '  Container:     %s (%s)\n' "$CTID" "$HOSTNAME"
  printf '  Dashboard:     http://%s:7420\n' "$ct_ip"
  printf '  Setup token:   %s\n' "$setup_token_output"
  print_password_note
  printf '%s======================================================================%s\n' "$BOLD" "$NC"
  printf '\nNext steps:\n'
  printf '  1. Open http://%s:7420/ and enter the setup token above to create the\n' "$ct_ip"
  printf '     gateway admin username and password.\n'
  printf '  2. Follow "Get set up" on the Overview: add a device, then create an\n'
  printf '     agent. The New Agent sheet shows its ofo_... key once (copy it).\n'
  printf '  3. Copy the MCP URL from the same sheet, or from Settings > Remote access\n'
  printf '     (https://<route>.<tunnel-id>.opentunnel.xyz/mcp).\n'
  printf '  4. In Alia (or any MCP client), go to Settings -> Integrations -> Add connection,\n'
  printf '     paste that URL, and add the header:\n'
  printf '       Authorization: Bearer <your ofo_... key>\n'
  printf '\nManage the gateway with:\n'
  printf '  pct exec %s -- systemctl status ofi-ofo\n' "$CTID"
  printf '  pct enter %s   (or: pct exec %s -- journalctl -u ofi-ofo -f)\n' "$CTID" "$CTID"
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

  CTID=""
  HOSTNAME=""
  CORES=""
  RAM=""
  DISK=""
  BRIDGE=""
  IPCONFIG=""
  GATEWAY=""
  TEMPLATE_STORAGE=""
  ROOTFS_STORAGE=""
  TEMPLATE=""
  PASSWORD=""
  PASSWORD_GENERATED=0
  TAGS=""
  DEFAULT_CTID=""
  DEFAULT_BRIDGE=""
  RAW_URL=""
  UNPRIVILEGED=1
  NESTING=1
  ONBOOT=1
  START_AFTER_CREATE=1

  preflight
  header_info

  if [[ "$USE_WHIPTAIL" != "1" && "$ASSUME_DEFAULTS" != "1" ]]; then
    msg_warn "whiptail is unavailable (or stdin is not a terminal); using plain prompts. Press Enter to accept each default."
  fi
  msg_info "OFI OFO will be installed into a new Debian LXC container (ref: ${OFIOFO_REF})."

  collect_settings
  advanced_settings
  confirm_and_create
  install_inside_container
}

main "$@"
