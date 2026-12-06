#!/usr/bin/env bash
# Run from the checkout on a disposable Debian/Ubuntu systemd VM only.
set -Eeuo pipefail
trap 'printf "Installer smoke check failed at line %s.\n" "$LINENO" >&2' ERR

installer="${1:?Pass the path to proxmox-install.sh}"
ref="${2:?Pass the release commit or ref}"
archive="${3:-}"
if ! sudo test ! -e /etc/ofi-ofo.env \
  || ! sudo test ! -e /opt/ofi-ofo \
  || ! sudo test ! -e /var/lib/ofi-ofo \
  || ! sudo test ! -e /etc/systemd/system/ofi-ofo.service; then
  echo "The installer smoke test needs a fresh, disposable guest." >&2
  exit 1
fi

work_dir="$(mktemp -d)"
trap 'rm -r -- "$work_dir"' EXIT
umask 077

# --help works without making any changes.
help_output="$(sudo env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  bash "$installer" --help)"
grep -Fq 'Usage: proxmox-install.sh' <<<"$help_output"

# Keep the dashboard local and never register an OpenTunnel in CI.
cat > "$work_dir/ofi-ofo.env" <<'EOF'
OFIOFO_BIND=127.0.0.1
OFIOFO_TUNNEL=0
OFIOFO_DATA_DIR=/var/lib/ofi-ofo
HOME=/var/lib/ofi-ofo
XDG_CONFIG_HOME=/var/lib/ofi-ofo/xdg/config
XDG_DATA_HOME=/var/lib/ofi-ofo/xdg/data
XDG_STATE_HOME=/var/lib/ofi-ofo/xdg/state
EOF
sudo install -o root -g root -m 0600 "$work_dir/ofi-ofo.env" /etc/ofi-ofo.env

run_installer() {
  local result=0
  # The installer summary and service journal can both contain a setup token.
  # Capture output privately; emit only installer progress and error lines.
  # shellcheck disable=SC2024 # The invoking user owns the private log.
  sudo env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    OFIOFO_REF="$ref" OFIOFO_ARCHIVE="$archive" bash "$installer" \
    > "$work_dir/install.log" 2>&1 || result=$?
  grep -E '^(\[(INFO|OK|WARN|ERROR)\] |E: |npm (error|ERR!))' "$work_dir/install.log" || true
  if [[ "$result" != 0 ]]; then
    systemctl show ofi-ofo.service -p LoadState -p ActiveState -p SubState -p Result -p ExecMainStatus
  fi
  return "$result"
}

verify_install() {
  systemctl is-enabled ofi-ofo.service
  systemctl is-active ofi-ofo.service
  test "$(systemctl show ofi-ofo.service --property=User --value)" = ofi
  test "$(systemctl show ofi-ofo.service --property=Group --value)" = ofi
  curl --fail --silent --show-error --max-time 5 http://127.0.0.1:7420/api/health | jq -e '.ok == true'
  curl --fail --silent --show-error --max-time 5 http://127.0.0.1:7420/ > "$work_dir/dashboard.html"
  grep -F '<title>OFI OFO</title>' "$work_dir/dashboard.html"
  test "$(ss -Hltn 'sport = :7420' | awk '{print $(NF-1)}')" = 127.0.0.1:7420
  cmp -s src/main.ts /opt/ofi-ofo/src/main.ts
  test "$(sudo stat -c '%a %U:%G' /etc/ofi-ofo.env)" = '600 root:root'
  test "$(sudo stat -c '%a %U:%G' /var/lib/ofi-ofo)" = '700 ofi:ofi'
  test "$(sudo stat -c '%a %U:%G' /var/lib/ofi-ofo/gateway.json)" = '600 ofi:ofi'
  sudo cmp -s "$work_dir/ofi-ofo.env" /etc/ofi-ofo.env
  sudo jq -e '.settings.tunnelEnabled == false' /var/lib/ofi-ofo/gateway.json > /dev/null
  test -x /usr/bin/ssh && test -x /usr/bin/ssh-keygen && test -x /usr/bin/prlimit
  # The documented way to retrieve the setup token works before the dashboard
  # is claimed, and returns the token that is stored. Never print it.
  local setup_token stored_token
  setup_token="$(sudo su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts setup-token')"
  stored_token="$(sudo jq -r '.setupToken.token' /var/lib/ofi-ofo/gateway.json)"
  test -n "$setup_token"
  test "$setup_token" = "$stored_token"
}

run_installer
verify_install
invocation="$(systemctl show ofi-ofo.service --property=InvocationID --value)"
setup_state="$(sudo jq -ce '.setupToken | select(.token | length > 0)' /var/lib/ofi-ofo/gateway.json)"

run_installer
verify_install
test -n "$invocation"
test "$invocation" != "$(systemctl show ofi-ofo.service --property=InvocationID --value)"
test "$setup_state" = "$(sudo jq -ce '.setupToken' /var/lib/ofi-ofo/gateway.json)"
echo "Reinstall restarted the unit and preserved the environment file and setup state."
