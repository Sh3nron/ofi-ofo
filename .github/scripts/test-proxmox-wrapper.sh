#!/usr/bin/env bash
# Exercise install/proxmox.sh without a Proxmox node.
#
# The real script requires root and pct/pveam/pvesm/pvesh, so this harness
# replaces those commands with stubs and checks what the wrapper would do.
# It never downloads a template, creates a container, or touches a node.
#
# Run as root (CI runs it with sudo):
#   sudo bash .github/scripts/test-proxmox-wrapper.sh install/proxmox.sh
set -Eeuo pipefail

script="${1:-install/proxmox.sh}"
if [[ ! -f "$script" ]]; then
  echo "usage: $0 [path-to-install/proxmox.sh]" >&2
  exit 2
fi
if [[ "${EUID}" -ne 0 ]]; then
  echo "This harness needs root only to satisfy the wrapper's own root check." >&2
  echo "Re-run with: sudo bash $0 $script" >&2
  exit 2
fi

work="$(mktemp -d)"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

stub_dir="$work/bin"
mkdir -p "$stub_dir"
pct_log="$work/pct.log"
pveam_log="$work/pveam.log"
template_list="$work/templates-present.txt"
: >"$pct_log"
: >"$pveam_log"
: >"$template_list"

export PCT_LOG="$pct_log"
export PVEAM_LOG="$pveam_log"
export TEMPLATE_LIST="$template_list"

failures=0

# ── Stubs ────────────────────────────────────────────────────────────────────

cat >"$stub_dir/pveversion" <<'STUB'
#!/usr/bin/env bash
echo "pve-manager/8.2.4/0000000000000000 (running kernel: 6.8.0)"
STUB

cat >"$stub_dir/pvesh" <<'STUB'
#!/usr/bin/env bash
# Deliberately include quotes: the wrapper must strip them like the real CLI
# sometimes prints a JSON-quoted scalar.
if [[ "$*" == "get /cluster/nextid" ]]; then
  echo '"100"'
  exit 0
fi
echo "pvesh stub: unhandled $*" >&2
exit 1
STUB

cat >"$stub_dir/pvesm" <<'STUB'
#!/usr/bin/env bash
content=""
while (($#)); do
  case "$1" in
    -content) content="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%-16s %-8s %-8s %s\n' "Name" "Type" "Status" "Total"
case "$content" in
  vztmpl)
    if [[ "${PVE_NO_TEMPLATE_STORAGE:-0}" == "1" ]]; then
      printf '%-16s %-8s %-8s %s\n' "local" "dir" "inactive" "0"
    else
      printf '%-16s %-8s %-8s %s\n' "local" "dir" "active" "1000"
      if [[ "${PVE_TWO_STORAGES:-0}" == "1" ]]; then
        printf '%-16s %-8s %-8s %s\n' "nfs-templates" "nfs" "active" "1000"
      fi
    fi
    ;;
  rootdir)
    printf '%-16s %-8s %-8s %s\n' "local-lvm" "lvmthin" "active" "1000"
    ;;
esac
STUB

cat >"$stub_dir/pveam" <<'STUB'
#!/usr/bin/env bash
log="${PVEAM_LOG:?}"
case "${1:-}" in
  update) exit 0 ;;
  available)
    if [[ "${PVEAM_TEMPLATES:-13}" == "13" ]]; then
      echo "system debian-13-standard_13.1-2_amd64.tar.zst"
    fi
    if [[ "${PVEAM_TEMPLATES:-13}" == "12" ]]; then
      echo "system debian-12-standard_12.7-1_amd64.tar.zst"
    fi
    ;;
  list)
    cat "${TEMPLATE_LIST:?}"
    ;;
  download)
    printf 'download %s %s\n' "$2" "$3" >>"$log"
    echo "$3" >>"${TEMPLATE_LIST:?}"
    ;;
  *)
    echo "pveam stub: unhandled $*" >&2
    exit 1
    ;;
esac
STUB

cat >"$stub_dir/pct" <<'STUB'
#!/usr/bin/env bash
log="${PCT_LOG:?}"
case "${1:-}" in
  status)
    [[ "${PCT_EXISTS:-0}" == "1" ]] && exit 0
    exit 1
    ;;
  create)
    shift
    printf 'create %s\n' "$*" >>"$log"
    ;;
  start)
    printf 'start %s\n' "${2:-}" >>"$log"
    ;;
  exec)
    shift
    args="$*"
    if [[ "$args" == *setup-token* ]]; then
      echo "stub-setup-token"
    elif [[ "$args" == *"hostname -I"* ]]; then
      echo "10.0.0.50"
    elif [[ "$args" == *getent* ]]; then
      exit 0
    elif [[ "$args" == *"proxmox-install.sh"* ]]; then
      printf 'installed-inside\n' >>"$log"
    fi
    ;;
  enter|list|config|destroy|stop) ;;
  *)
    echo "pct stub: unhandled $*" >&2
    exit 1
    ;;
esac
STUB

chmod +x "$stub_dir"/*

# ── Helpers ──────────────────────────────────────────────────────────────────

run_wrapper() {
  local status=0
  local -a cmd_env=(
    "PATH=$stub_dir:$PATH"
    "PVEAM_TEMPLATES=${PVEAM_TEMPLATES:-13}"
    "PVE_TWO_STORAGES=${PVE_TWO_STORAGES:-0}"
    "PVE_NO_TEMPLATE_STORAGE=${PVE_NO_TEMPLATE_STORAGE:-0}"
    "PCT_EXISTS=${PCT_EXISTS:-0}"
  )
  if [[ -n "${OFIOFO_ASSUME_YES:-}" ]]; then
    cmd_env+=("OFIOFO_ASSUME_YES=$OFIOFO_ASSUME_YES")
  fi
  if [[ -n "${OFIOFO_REF:-}" ]]; then
    cmd_env+=("OFIOFO_REF=$OFIOFO_REF")
  fi
  if [[ -n "${OFIOFO_CTID:-}" ]]; then
    cmd_env+=("OFIOFO_CTID=$OFIOFO_CTID")
  fi
  RUN_OUTPUT="$(env "${cmd_env[@]}" bash "$script" "$@" 2>&1)" || status=$?
  RUN_STATUS=$status
}

expect_status() {
  local name="$1" expected="$2"
  if [[ "$RUN_STATUS" != "$expected" ]]; then
    echo "FAIL: ${name}: expected exit ${expected}, got ${RUN_STATUS}" >&2
    printf '%s\n' "$RUN_OUTPUT" >&2
    failures=$((failures + 1))
  else
    echo "ok: ${name} (exit ${RUN_STATUS})"
  fi
}

expect_output() {
  local name="$1" needle="$2"
  if ! grep -Fq -- "$needle" <<<"$RUN_OUTPUT"; then
    echo "FAIL: ${name}: output does not contain: ${needle}" >&2
    printf '%s\n' "$RUN_OUTPUT" >&2
    failures=$((failures + 1))
  else
    echo "ok: ${name}"
  fi
}

expect_log() {
  local name="$1" needle="$2"
  if ! grep -Fq -- "$needle" "$pct_log"; then
    echo "FAIL: ${name}: pct calls do not contain: ${needle}" >&2
    cat "$pct_log" >&2
    failures=$((failures + 1))
  else
    echo "ok: ${name}"
  fi
}

reset_logs() {
  : >"$pct_log"
  : >"$pveam_log"
  : >"$template_list"
  unset OFIOFO_ASSUME_YES OFIOFO_CTID OFIOFO_REF PVEAM_TEMPLATES \
    PVE_TWO_STORAGES PVE_NO_TEMPLATE_STORAGE PCT_EXISTS
}

# ── Unattended defaults ──────────────────────────────────────────────────────

reset_logs
OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "unattended defaults" 0
expect_log "creates the next free (quote-stripped) ID" "create 100 local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst"
expect_log "unprivileged default" "--unprivileged 1"
expect_log "nesting + keyctl features" "--features nesting=1,keyctl=1"
expect_log "onboot default" "--onboot 1"
expect_log "dhcp networking" "--net0 name=eth0,bridge=vmbr0,ip=dhcp"
expect_log "tags default" "--tags ofi;ofo"
expect_log "installs inside the container" "installed-inside"
expect_log "starts the container" "start 100"
expect_output "prints the stub dashboard URL" "http://10.0.0.50:7420"
if grep -Fq "Name:vztmpl" "$pct_log"; then
  echo "FAIL: storage header row leaked into the template storage choice" >&2
  failures=$((failures + 1))
else
  echo "ok: storage header row is ignored"
fi

# ── Debian 12 fallback ───────────────────────────────────────────────────────

reset_logs
PVEAM_TEMPLATES=12 OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "debian 12 fallback" 0
expect_log "falls back to debian 12" "debian-12-standard_12.7-1_amd64.tar.zst"
expect_output "warns about the fallback" "falling back to Debian 12"

# ── Storage selection with several storages ──────────────────────────────────

reset_logs
PVE_TWO_STORAGES=1 OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "two template storages" 0
expect_log "unattended picks the first active storage" "create 100 local:vztmpl/debian-13-standard"
if grep -Fq "nfs-templates:vztmpl" "$pct_log"; then
  echo "FAIL: unattended run chose a non-first storage" >&2
  failures=$((failures + 1))
else
  echo "ok: unattended run keeps the first storage"
fi

# ── Template already downloaded ──────────────────────────────────────────────

reset_logs
echo "debian-13-standard_13.1-2_amd64.tar.zst" >"$template_list"
OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "template already present" 0
if [[ -s "$pveam_log" ]]; then
  echo "FAIL: re-downloaded an existing template: $(cat "$pveam_log")" >&2
  failures=$((failures + 1))
else
  echo "ok: existing template is not re-downloaded"
fi

# ── Error paths ──────────────────────────────────────────────────────────────

reset_logs
PCT_EXISTS=1 OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "existing container ID (unattended)" 1
expect_output "explains the existing container ID" "already exists. Set OFIOFO_CTID"

reset_logs
PVE_NO_TEMPLATE_STORAGE=1 OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "no active vztmpl storage" 1
expect_output "explains the missing template storage" "No active storage with content type 'vztmpl'"

reset_logs
OFIOFO_REF="bad ref" OFIOFO_ASSUME_YES=1 run_wrapper
expect_status "invalid OFIOFO_REF" 1
expect_output "explains the invalid ref" "OFIOFO_REF contains unsupported characters"

# ── Help ─────────────────────────────────────────────────────────────────────

reset_logs
OFIOFO_ASSUME_YES=1 run_wrapper --help
expect_status "--help" 0
expect_output "--help lists the environment" "OFIOFO_ASSUME_YES"

# ── Plain-prompt flow (no whiptail on PATH) ─────────────────────────────────

if command -v script >/dev/null 2>&1; then
  plain_bin="$work/plainbin"
  mkdir -p "$plain_bin"
  for tool in bash awk tr head od openssl mktemp date rm mv cp mkdir cat grep sed sleep env; do
    tool_path="$(command -v "$tool" || true)"
    if [[ -n "$tool_path" ]]; then
      ln -s "$tool_path" "$plain_bin/$tool"
    fi
  done

  reset_logs
  plain_status=0
  # 14 blank answers: ID, hostname, cores, RAM, disk, bridge, IPv4, password,
  # unprivileged, nesting, onboot, start-now, tags, confirm.
  plain_output="$(
    printf '%s\n' "" "" "" "" "" "" "" "" "" "" "" "" "" "" |
      script -qec "env PATH='$plain_bin:$stub_dir' bash '$script'" /dev/null 2>&1
  )" || plain_status=$?
  RUN_OUTPUT="$plain_output"
  RUN_STATUS="$plain_status"
  expect_status "plain-prompt flow (no whiptail)" 0
  expect_log "plain prompts accept every default" "create 100 local:vztmpl/debian-13-standard"
  expect_log "plain prompts keep the default tags" "--tags ofi;ofo"

  reset_logs
  badgw_status=0
  # Static IPv4 then an invalid gateway: ID..IPv4, then "999.1.1.1".
  badgw_output="$(
    printf '%s\n' "" "" "" "" "" "" "10.0.0.5/24" "999.1.1.1" |
      script -qec "env PATH='$plain_bin:$stub_dir' bash '$script'" /dev/null 2>&1
  )" || badgw_status=$?
  RUN_OUTPUT="$badgw_output"
  RUN_STATUS="$badgw_status"
  expect_status "invalid static gateway" 1
  expect_output "explains the invalid gateway" "Gateway must be an IPv4 address"
else
  echo "skip: plain-prompt flow (script(1) unavailable)"
fi

# ── Interactive flow (whiptail stub) ─────────────────────────────────────────

if command -v script >/dev/null 2>&1; then
  cat >"$stub_dir/whiptail" <<'STUB'
#!/usr/bin/env bash
# Answer every dialog with its default, the way a user pressing Enter would.
for arg in "$@"; do
  case "$arg" in
    --inputbox) printf '%s\n' "${@: -1}" >&2; exit 0 ;;
    --passwordbox) printf '\n' >&2; exit 0 ;;
    --yesno) exit 0 ;;
    --menu) printf '%s\n' "$6" >&2; exit 0 ;;
    --checklist) printf '"unprivileged" "nesting" "onboot" "start"\n' >&2; exit 0 ;;
  esac
done
exit 1
STUB
  chmod +x "$stub_dir/whiptail"

  reset_logs
  interactive_status=0
  interactive_output="$(script -qec "PATH='$stub_dir:$PATH' bash '$script'" /dev/null 2>&1)" || interactive_status=$?
  RUN_OUTPUT="$interactive_output"
  RUN_STATUS="$interactive_status"
  expect_status "interactive whiptail flow" 0
  expect_log "interactive flow creates the container" "create 100 local:vztmpl/debian-13-standard"
  expect_log "interactive flow generates a password" "--password "
  if ! grep -Eq -- '--password [0-9a-f]{32}' "$pct_log"; then
    echo "FAIL: interactive flow did not generate a 32-hex-character password" >&2
    cat "$pct_log" >&2
    failures=$((failures + 1))
  else
    echo "ok: interactive flow generates a strong password"
  fi
else
  echo "skip: interactive flow (script(1) unavailable)"
fi

# ── Result ───────────────────────────────────────────────────────────────────

if ((failures > 0)); then
  echo "${failures} proxmox.sh wrapper check(s) failed." >&2
  exit 1
fi
echo "proxmox.sh wrapper checks passed."
