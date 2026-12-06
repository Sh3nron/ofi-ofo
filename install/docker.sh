#!/usr/bin/env bash
# OFI OFO — Docker installer for any Linux Docker host or NAS.
#
# One-liner (asks before installing Docker when run interactively):
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
#
# Non-interactive / unattended:
#   OFIOFO_ASSUME_YES=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
#   # or, after downloading this file:  sudo bash docker.sh --yes
#
# Test a branch/tag instead of main with OFIOFO_REF=my-branch.
# The checkout lands in /opt/ofi-ofo (override: OFIOFO_INSTALL_DIR)
# and the gateway runs via the repo's docker-compose.yml (host networking,
# named volume ofi-ofo-data). Re-running the installer updates in place.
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
Usage: docker.sh [--yes]

Installs Docker (when missing and permitted) and runs the OFI OFO
Gateway from /opt/ofi-ofo with Docker Compose.

  --yes   Do not ask before installing Docker.
          Equivalent: OFIOFO_ASSUME_YES=1

Environment:
  OFIOFO_REF       branch, tag or commit to install (default: main)
  OFIOFO_INSTALL_DIR    checkout directory (default: /opt/ofi-ofo)
  OFIOFO_ARCHIVE   absolute path to a local ofi-ofo .tar.gz instead of GitHub
  OFIOFO_TUNNEL         1 to publish MCP/REST through OpenTunnel (default: 1
                        for a fresh install), 0 to stay LAN-only
  OFIOFO_BIND           dashboard bind address (default: 0.0.0.0)
  NO_COLOR              set (non-empty) to disable colour on a terminal

OFIOFO_TUNNEL and OFIOFO_BIND are saved to <install-dir>/.env for the first
start; an existing .env is never overwritten.
Re-running updates the code in place; the ofi-ofo-data volume is kept.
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
  printf '\n\033[0;31m[ERROR]\033[0m Install failed at line %s of docker.sh. Check the messages above.\n' "$line_no" >&2
  exit 1
}
trap 'error_handler "$LINENO"' ERR

# prompt_yesno "Question?" "1|0" → YESNO_RESULT (always returns 0)
prompt_yesno() {
  local label="$1"
  local default_yes="${2:-1}"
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
YESNO_RESULT=1

# ── Privilege helpers ────────────────────────────────────────────────────────

run_root() {
  if [[ "${EUID}" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

require_sudo_or_root() {
  if [[ "${EUID}" -ne 0 ]] && ! command -v sudo >/dev/null 2>&1; then
    die "This installer needs root (or sudo) to install Docker and write to ${INSTALL_DIR}. Re-run with sudo."
  fi
}

run_docker() {
  "${DOCKER_CMD[@]}" "$@"
}

# ── Download helpers ─────────────────────────────────────────────────────────

ensure_download_tool() {
  if command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then
    return 0
  fi
  require_sudo_or_root
  if command -v apt-get >/dev/null 2>&1; then
    msg_info "Installing curl..."
    run_root apt-get update
    run_root apt-get install -y --no-install-recommends curl ca-certificates
    hash -r
  fi
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    die "Neither curl nor wget is available. Install one of them and re-run."
  fi
}

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    die "No download tool available (need curl or wget)."
  fi
}

resolves() {
  local host="$1"
  if command -v getent >/dev/null 2>&1; then
    timeout 15 getent hosts "$host" >/dev/null 2>&1
  else
    timeout 15 bash -c "exec 3<>/dev/tcp/${host}/443" >/dev/null 2>&1
  fi
}

check_health_once() {
  local url="${HEALTH_URL:-http://127.0.0.1:7420/api/health}"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null "$url" >/dev/null 2>&1
  else
    run_docker exec "$CONTAINER_NAME" wget -q -O- "$url" >/dev/null 2>&1
  fi
}

wait_for_health() {
  local attempts="${1:-45}"
  local attempt
  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    if check_health_once; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# ── Docker ───────────────────────────────────────────────────────────────────

install_docker_if_missing() {
  if command -v docker >/dev/null 2>&1; then
    return 0
  fi

  if [[ "$ASSUME_YES" != "1" ]]; then
    if [[ -t 0 ]] || [[ -r /dev/tty ]]; then
      prompt_yesno "Docker was not found. Install Docker Engine via https://get.docker.com?" 1
      if [[ "$YESNO_RESULT" != "1" ]]; then
        die "Aborting. Install Docker yourself, then re-run this script."
      fi
    else
      die "Docker was not found and this session is not interactive. Re-run with --yes (or OFIOFO_ASSUME_YES=1) to install it via https://get.docker.com, or install Docker yourself first."
    fi
  fi

  require_sudo_or_root
  local get_docker_script=""
  get_docker_script="$(mktemp)"
  download_file "https://get.docker.com" "$get_docker_script"
  msg_info "Installing Docker Engine via https://get.docker.com (this is Docker's official installer; review it at that URL if you prefer)..."
  run_root sh "$get_docker_script"
  rm -f "$get_docker_script"
  hash -r

  if command -v systemctl >/dev/null 2>&1; then
    run_root systemctl enable --now docker || msg_warn "Could not enable the docker service with systemctl; the installer may have started it already."
  fi
}

ensure_docker_ready() {
  if ! run_docker info >/dev/null 2>&1; then
    if command -v systemctl >/dev/null 2>&1; then
      require_sudo_or_root
      run_root systemctl start docker || true
    fi
  fi
  if ! run_docker info >/dev/null 2>&1; then
    die "Docker is installed but its daemon is not reachable. Start it (e.g. 'sudo systemctl start docker'), or if you are not root add yourself to the docker group ('sudo usermod -aG docker \$USER', then log in again) and re-run."
  fi
  msg_ok "Docker is available ($(run_docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown server version))."

  if ! run_docker compose version >/dev/null 2>&1; then
    msg_warn "'docker compose' (Compose v2 plugin) is missing; trying apt-get install docker-compose-v2..."
    require_sudo_or_root
    if command -v apt-get >/dev/null 2>&1; then
      run_root apt-get update || true
      run_root apt-get install -y docker-compose-v2 || true
    fi
  fi
  if ! run_docker compose version >/dev/null 2>&1; then
    die "Docker Compose v2 ('docker compose') is required but not available. Install it (https://docs.docker.com/compose/install/) and re-run."
  fi
  msg_ok "Docker Compose v2 is available."
}

# ── Source fetch, build and verify ───────────────────────────────────────────

fetch_source() {
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    die "${INSTALL_DIR} is a git checkout. Update it manually instead: git -C '${INSTALL_DIR}' pull && (cd '${INSTALL_DIR}' && docker compose up -d --build) — or move it aside and re-run this installer."
  fi

  local archive_url="https://github.com/Sh3nron/ofi-ofo/archive/${OFIOFO_REF}.tar.gz"
  STAGE_DIR="$(mktemp -d)"
  mkdir -p "${STAGE_DIR}/extract"
  if [[ -n "$OFIOFO_ARCHIVE" ]]; then
    msg_info "Reading OFI OFO from the supplied local archive..."
    cp "$OFIOFO_ARCHIVE" "${STAGE_DIR}/repo.tar.gz"
  else
    msg_info "Downloading OFI OFO (ref: ${OFIOFO_REF})..."
    if ! download_file "$archive_url" "${STAGE_DIR}/repo.tar.gz"; then
      die "Could not download ${archive_url}. Check the ref name and this host's network access."
    fi
  fi
  tar -xzf "${STAGE_DIR}/repo.tar.gz" -C "${STAGE_DIR}/extract"

  SRC_DIR="$(find "${STAGE_DIR}/extract" -mindepth 1 -maxdepth 1 -type d -print -quit)"
  if [[ -z "$SRC_DIR" || ! -f "${SRC_DIR}/Dockerfile" || ! -f "${SRC_DIR}/docker-compose.yml" || ! -f "${SRC_DIR}/src/main.ts" ]]; then
    die "Downloaded archive does not look like ofi-ofo (Dockerfile / docker-compose.yml / gateway sources missing). Refusing to continue."
  fi

  require_sudo_or_root
  run_root mkdir -p "$(dirname "$INSTALL_DIR")"

  if [[ -e "$INSTALL_DIR" ]]; then
    BACKUP_DIR="${INSTALL_DIR}.backup.$(date +%Y%m%d%H%M%S)"
    run_root mv "$INSTALL_DIR" "$BACKUP_DIR"
    msg_info "Previous install moved aside to ${BACKUP_DIR} (removed once the new version is healthy)."
  fi
  run_root mv "$SRC_DIR" "$INSTALL_DIR"
  msg_ok "Source installed at ${INSTALL_DIR}."
}

# write_compose_env — persist first-run settings for Compose in the install
# directory. Compose reads .env for ${OFIOFO_TUNNEL}, ${OFIOFO_BIND} and
# ${OFIOFO_PORT}. An existing user .env is never overwritten (on update it is
# carried across from the previous install). The values are flags, not
# secrets, and the file is world-readable so a docker-group user can later
# run `docker compose` in this root-owned directory.
write_compose_env() {
  local target="${INSTALL_DIR}/.env"
  local previous=""
  local -a lines=()

  if [[ -n "${BACKUP_DIR:-}" && -f "${BACKUP_DIR}/.env" ]]; then
    previous="${BACKUP_DIR}/.env"
  fi

  if [[ -n "$previous" ]]; then
    run_root install -m 0644 "$previous" "$target"
    msg_info "Kept the existing Compose settings from ${previous}."
    return 0
  fi
  if [[ -e "$target" ]]; then
    return 0
  fi

  if [[ -n "$TUNNEL_VALUE" ]]; then
    lines+=("OFIOFO_TUNNEL=${TUNNEL_VALUE}")
  fi
  if [[ -n "$BIND_VALUE" ]]; then
    lines+=("OFIOFO_BIND=${BIND_VALUE}")
  fi
  if [[ "${#lines[@]}" -eq 0 ]]; then
    return 0
  fi

  printf '%s\n' "${lines[@]}" | run_root tee "$target" >/dev/null
  run_root chmod 0644 "$target"
  msg_ok "Saved first-run Compose settings to ${target}."
}

# compose_up — run Compose in the install directory. Compose reads the
# installer-written .env there for ${OFIOFO_TUNNEL}, ${OFIOFO_BIND} and
# ${OFIOFO_PORT}, so values survive a sudo env_reset and later manual
# `docker compose up` runs.
compose_up() {
  (cd "$INSTALL_DIR" && run_docker compose up -d --build)
}

start_stack() {
  msg_info "Building and starting ${CONTAINER_NAME} (the first build downloads the Node base image)..."
  compose_up

  msg_info "Waiting up to 90 seconds for the gateway health endpoint..."
  if wait_for_health 45; then
    msg_ok "Gateway health check passed."
    return 0
  fi

  msg_error "The gateway did not become healthy. Recent container logs:"
  run_docker logs --tail 50 "$CONTAINER_NAME" || true

  if [[ -n "${BACKUP_DIR:-}" && -d "$BACKUP_DIR" ]]; then
    msg_warn "Restoring the previous version from ${BACKUP_DIR}..."
    run_root rm -rf "$INSTALL_DIR"
    run_root mv "$BACKUP_DIR" "$INSTALL_DIR"
    BACKUP_DIR=""
    if (cd "$INSTALL_DIR" && run_docker compose up -d --build) && wait_for_health 20; then
      msg_ok "Previous version restored and healthy."
    else
      msg_error "The previous version was restored but is not healthy either; check 'docker logs ${CONTAINER_NAME}'."
    fi
  fi
  die "Health check failed after 90 seconds."
}

# ── Summary ──────────────────────────────────────────────────────────────────

print_summary() {
  local host_ip=""
  local setup_token_output=""
  local tunnel_enabled="false"

  host_ip="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 1 || true)"
  if [[ -z "$host_ip" ]]; then
    host_ip="127.0.0.1"
  fi
  # A loopback-only or specific-address dashboard is reached at that address,
  # not at whatever LAN address the host happens to have first.
  bind_address="$(run_root cat "${INSTALL_DIR}/.env" 2>/dev/null | awk -F= '$1 == "OFIOFO_BIND" { print $2; exit }' || true)"
  case "$bind_address" in
    "" | 0.0.0.0 | "::" | "[::]") ;;
    *) host_ip="$bind_address" ;;
  esac

  setup_token_output="$(run_docker exec "$CONTAINER_NAME" node src/main.ts setup-token 2>/dev/null || true)"
  if [[ -z "$setup_token_output" ]]; then
    setup_token_output="<run: docker exec ${CONTAINER_NAME} node src/main.ts setup-token>"
  fi

  tunnel_enabled="$(run_docker exec "$CONTAINER_NAME" node -e 'try { const state = require("/data/gateway.json"); process.stdout.write(String(Boolean(state.settings && state.settings.tunnelEnabled))) } catch { process.stdout.write("false") }' 2>/dev/null || true)"

  printf '\n'
  msg_ok "OFI OFO is running."
  printf '  Dashboard:   http://%s:7420\n' "$host_ip"
  printf '  Setup token: %s\n' "$setup_token_output"
  if [[ "$tunnel_enabled" == "true" ]]; then
    printf '\nOpenTunnel: enabled. The gateway is publishing its key-authenticated\n'
    printf '  MCP/REST listener through OpenTunnel, so a cloud client such as Alia can\n'
    printf '  reach it without port forwarding. The dashboard itself stays LAN-only.\n'
    printf '  The public MCP URL is shown under Settings > Remote access. To keep a\n'
    printf '  fresh install LAN-only, run the installer with OFIOFO_TUNNEL=0 (or turn\n'
    printf '  Remote access off in Settings).\n'
  fi
  printf '\nNext steps:\n'
  printf '  1. Open the dashboard URL above and enter the setup token to create\n'
  printf '     the gateway admin username and password.\n'
  printf '  2. Follow "Get set up" on the Overview: add a device, then create an\n'
  printf '     agent. The New Agent sheet shows its ofo_... key once, together with\n'
  printf '     a ready-to-paste config (MCP URL plus Authorization header).\n'
  printf '  3. Paste that config into Alia or any MCP client, e.g. Settings ->\n'
  printf '     Integrations -> Add connection, header Authorization: Bearer <key>.\n'
  printf '\nUpdate later by re-running:\n'
  # shellcheck disable=SC2016 # Print the command for the operator to run later.
  printf '  bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"\n'
  printf 'or, from the checkout:\n'
  printf '  cd %s && docker compose up -d --build\n' "$INSTALL_DIR"
}

# ── Main ─────────────────────────────────────────────────────────────────────

main() {
  local arg=""

  ASSUME_YES=0
  if [[ "${OFIOFO_ASSUME_YES:-}" == "1" ]]; then
    ASSUME_YES=1
  fi
  for arg in "$@"; do
    case "$arg" in
      --yes) ASSUME_YES=1 ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) die "Unknown argument: $arg (try --help)" ;;
    esac
  done

  if [[ "$(uname -s)" != "Linux" ]]; then
    die "This installer targets Linux Docker hosts/NAS. On macOS or Windows, use Docker Desktop with a repo checkout instead: git clone https://github.com/Sh3nron/ofi-ofo && cd ofi-ofo && docker compose up -d --build"
  fi

  OFIOFO_REF="${OFIOFO_REF:-main}"
  if ! [[ "$OFIOFO_REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    die "OFIOFO_REF contains unsupported characters: $OFIOFO_REF"
  fi

  INSTALL_DIR="${OFIOFO_INSTALL_DIR:-/opt/ofi-ofo}"
  if [[ "$INSTALL_DIR" != /* ]]; then
    die "OFIOFO_INSTALL_DIR must be an absolute path (got: $INSTALL_DIR)"
  fi
  OFIOFO_ARCHIVE="${OFIOFO_ARCHIVE:-}"
  if [[ -n "$OFIOFO_ARCHIVE" ]]; then
    [[ "$OFIOFO_ARCHIVE" == /* && -f "$OFIOFO_ARCHIVE" && -r "$OFIOFO_ARCHIVE" ]] \
      || die "OFIOFO_ARCHIVE must be the absolute path to a readable local .tar.gz file."
  fi
  CONTAINER_NAME="ofi-ofo"
  BACKUP_DIR=""
  SRC_DIR=""
  TUNNEL_VALUE=""
  BIND_VALUE=""

  TUNNEL_VALUE="${OFIOFO_TUNNEL:-}"
  if [[ -n "$TUNNEL_VALUE" && ! "$TUNNEL_VALUE" =~ ^[01]$ ]]; then
    die "OFIOFO_TUNNEL must be 0 or 1 (got: $TUNNEL_VALUE)."
  fi
  BIND_VALUE="${OFIOFO_BIND:-}"
  if [[ -n "$BIND_VALUE" && ! "$BIND_VALUE" =~ ^[A-Za-z0-9.:_-]+$ ]]; then
    die "OFIOFO_BIND must be an IP address or hostname (got: $BIND_VALUE)."
  fi

  ensure_download_tool
  if [[ -z "$OFIOFO_ARCHIVE" ]] && ! resolves github.com; then
    die "Cannot resolve github.com from this host. The installer downloads OFI OFO from GitHub; fix DNS/network access and re-run (or set OFIOFO_ARCHIVE to a local .tar.gz copy)."
  fi

  require_sudo_or_root

  # Fetch the source before installing Docker, so a typo in OFIOFO_REF or a
  # network problem fails fast without changing the host.
  fetch_source
  write_compose_env

  DASHBOARD_HOST="127.0.0.1"
  DASHBOARD_BIND="$(run_root cat "${INSTALL_DIR}/.env" 2>/dev/null | awk -F= '$1 == "OFIOFO_BIND" { print $2; exit }' || true)"
  case "$DASHBOARD_BIND" in
    "" | 0.0.0.0 | "::" | "[::]") ;;
    *) DASHBOARD_HOST="$DASHBOARD_BIND" ;;
  esac
  HEALTH_URL="http://${DASHBOARD_HOST}:7420/api/health"

  install_docker_if_missing

  DOCKER_CMD=(docker)
  if [[ "${EUID}" -ne 0 ]] && ! docker info >/dev/null 2>&1; then
    DOCKER_CMD=(sudo docker)
  fi

  ensure_docker_ready
  start_stack

  if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
    run_root rm -rf "$BACKUP_DIR"
    msg_info "Removed the previous-install backup at ${BACKUP_DIR}."
  fi

  print_summary
}

main "$@"
