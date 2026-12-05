#!/bin/sh
set -eu

printf '%s\n' "restrict $OFI_ALLOWED_PUBKEY" > /etc/ssh/ofi-test-keys/ofi_allowed
printf '%s\n' "restrict $OFI_DENIED_PUBKEY" > /etc/ssh/ofi-test-keys/ofi_denied
ssh-keygen -q -t ed25519 -N '' -f /run/sshd/host

exec /usr/sbin/sshd -D -E /var/log/ofi-fixture-sshd.log -f /dev/null \
  -o HostKey=/run/sshd/host \
  -o AuthorizedKeysFile=/etc/ssh/ofi-test-keys/%u \
  -o AuthenticationMethods=publickey \
  -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitEmptyPasswords=no \
  -o PermitRootLogin=no -o DisableForwarding=yes -o PermitTTY=no \
  -o ListenAddress=0.0.0.0
