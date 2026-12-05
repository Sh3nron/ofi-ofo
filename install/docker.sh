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

set -Eeuo pipefail
shopt -s inherit_errexit

error_handler() {
  local line_no="${1:-unknown}"
  printf '\n\033[0;31m[ERROR]\033[0m Install failed at line %s of docker.sh. Check the messages above.\n' "$line_no" >&2
}
trap 'error_handler "$LINENO"' ERR

STAGE_DIR=""
cleanup_stage() {
  if [[ -n "${STAGE_DIR:-}" && -d "${STAGE_DIR:-}" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup_stage EXIT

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
  printf 'Usage: docker.sh [--yes]\n'
  printf '\nInstalls Docker (when missing and permitted) and runs the OFI OFO\n'
  printf 'Gateway from /opt/ofi-ofo with Docker Compose.\n'
  printf '\n  --yes   Do not ask before installing Docker.\n'
  printf '          Equivalent: OFIOFO_ASSUME_YES=1\n'
  printf '\nEnvironment:\n'
  printf '  OFIOFO_REF            branch or tag to install (default: main)\n'
  printf '  OFIOFO_INSTALL_DIR    checkout directory (default: /opt/ofi-ofo)\n'
}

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

# ── Arguments & preflight ────────────────────────────────────────────────────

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
CONTAINER_NAME="ofi-ofo"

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

# Prefer plain `docker` when the daemon is reachable directly (root or the
# docker group); fall back to sudo otherwise.
DOCKER_CMD=(docker)
if [[ "${EUID}" -ne 0 ]] && ! docker info >/dev/null 2>&1; then
  DOCKER_CMD=(sudo docker)
fi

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

check_health_once() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 http://127.0.0.1:7420/api/health >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null http://127.0.0.1:7420/api/health >/dev/null 2>&1
  else
    run_docker exec "$CONTAINER_NAME" wget -q -O- http://127.0.0.1:7420/api/health >/dev/null 2>&1
  fi
}

# ── Docker ───────────────────────────────────────────────────────────────────

ensure_download_tool

if ! command -v docker >/dev/null 2>&1; then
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
  get_docker_script="$(mktemp)"
  download_file "https://get.docker.com" "$get_docker_script"
  msg_info "Installing Docker Engine via https://get.docker.com (this is Docker's official installer; review it at that URL if you prefer)..."
  run_root sh "$get_docker_script"
  rm -f "$get_docker_script"
  hash -r

  if command -v systemctl >/dev/null 2>&1; then
    run_root systemctl enable --now docker || msg_warn "Could not enable the docker service with systemctl; the installer may have started it already."
  fi
  # get.docker.com normally leaves the daemon running; give a fresh user the
  # sudo-docker path for the rest of this run.
  if [[ "${EUID}" -ne 0 ]] && ! docker info >/dev/null 2>&1; then
    DOCKER_CMD=(sudo docker)
  fi
fi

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

# ── Fetch the source ─────────────────────────────────────────────────────────

if [[ -d "${INSTALL_DIR}/.git" ]]; then
  die "${INSTALL_DIR} is a git checkout. Update it manually instead: git -C '${INSTALL_DIR}' pull && (cd '${INSTALL_DIR}' && docker compose up -d --build) — or move it aside and re-run this installer."
fi

ARCHIVE_URL="https://github.com/Sh3nron/ofi-ofo/archive/${OFIOFO_REF}.tar.gz"
msg_info "Downloading OFI OFO (ref: ${OFIOFO_REF}) to ${INSTALL_DIR}..."
STAGE_DIR="$(mktemp -d)"
mkdir -p "${STAGE_DIR}/extract"
download_file "$ARCHIVE_URL" "${STAGE_DIR}/repo.tar.gz"
tar -xzf "${STAGE_DIR}/repo.tar.gz" -C "${STAGE_DIR}/extract"

SRC_DIR="$(find "${STAGE_DIR}/extract" -mindepth 1 -maxdepth 1 -type d -print -quit)"
if [[ -z "$SRC_DIR" || ! -f "${SRC_DIR}/Dockerfile" || ! -f "${SRC_DIR}/docker-compose.yml" || ! -f "${SRC_DIR}/src/main.ts" ]]; then
  die "Downloaded archive does not look like ofi-ofo (Dockerfile / docker-compose.yml / gateway sources missing). Refusing to continue."
fi

require_sudo_or_root
run_root mkdir -p "$(dirname "$INSTALL_DIR")"

BACKUP_DIR=""
if [[ -e "$INSTALL_DIR" ]]; then
  BACKUP_DIR="${INSTALL_DIR}.backup.$(date +%Y%m%d%H%M%S)"
  run_root mv "$INSTALL_DIR" "$BACKUP_DIR"
  msg_info "Previous install moved aside to ${BACKUP_DIR} (removed once the new version is healthy)."
fi
run_root mv "$SRC_DIR" "$INSTALL_DIR"
msg_ok "Source installed at ${INSTALL_DIR}."

# ── Build and start ──────────────────────────────────────────────────────────

msg_info "Building and starting ${CONTAINER_NAME} (the first build downloads the Node base image)..."
(cd "$INSTALL_DIR" && run_docker compose up -d --build)

msg_info "Waiting up to 90 seconds for the gateway health endpoint..."
HEALTH_OK=0
for _attempt in $(seq 1 45); do
  if check_health_once; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done

if [[ "$HEALTH_OK" != "1" ]]; then
  msg_error "The gateway did not become healthy. Recent container logs:"
  run_docker logs --tail 50 "$CONTAINER_NAME" || true
  die "Health check failed after 90 seconds (previous install backup, if any: ${BACKUP_DIR:-none})."
fi
msg_ok "Gateway health check passed."

if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
  run_root rm -rf "$BACKUP_DIR"
  msg_info "Removed the previous-install backup at ${BACKUP_DIR}."
fi

# ── Summary ──────────────────────────────────────────────────────────────────

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
if [[ -z "$HOST_IP" ]]; then
  HOST_IP="127.0.0.1"
fi

SETUP_TOKEN_OUTPUT="$(run_docker exec "$CONTAINER_NAME" node src/main.ts setup-token 2>/dev/null || true)"
if [[ -z "$SETUP_TOKEN_OUTPUT" ]]; then
  SETUP_TOKEN_OUTPUT="<run: docker exec ${CONTAINER_NAME} node src/main.ts setup-token>"
fi

printf '\n'
msg_ok "OFI OFO is running."
printf '  Dashboard:   http://%s:7420\n' "$HOST_IP"
printf '  Setup token: %s\n' "$SETUP_TOKEN_OUTPUT"
printf '\nNext steps:\n'
printf '  1. Open the dashboard URL above and enter the setup token to create\n'
printf '     the gateway admin username and password.\n'
printf '  2. Create an agent key named "My agent" in the dashboard and copy the\n'
printf '     ofo_... token (shown only once).\n'
printf '  3. In Alia (or any MCP client): Settings -> Integrations -> Add a custom server, with the\n'
printf '     tunnel MCP URL from the dashboard and header\n'
printf '     Authorization: Bearer <your ofo_... key>.\n'
printf '\nUpdate later by re-running:\n'
# shellcheck disable=SC2016 # Print the command for the operator to run later.
printf '  bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"\n'
printf 'or, from the checkout:\n'
printf '  cd %s && docker compose up -d --build\n' "$INSTALL_DIR"
