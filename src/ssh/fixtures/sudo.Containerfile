FROM docker.io/library/node:26-alpine

RUN apk add --no-cache openssh-server openssh-keygen sudo \
    && adduser -D ofi_allowed \
    && adduser -D ofi_denied \
    && passwd -d ofi_allowed \
    && passwd -d ofi_denied \
    && mkdir -p /run/sshd /etc/ssh/ofi-test-keys \
    && printf '%s\n' '#!/bin/sh' 'printf "ofi-sudo-uid=%s\n" "$(id -u)"' > /usr/local/bin/ofi-sudo-marker \
    && chmod 0755 /usr/local/bin/ofi-sudo-marker \
    && printf '%s\n' \
        'Defaults logfile="/var/log/ofi-fixture-sudo.log", loglinelen=0, log_denied' \
        'ofi_allowed ALL=(root) NOPASSWD: /usr/local/bin/ofi-sudo-marker ""' \
        > /etc/sudoers.d/ofi-test \
    && chmod 0440 /etc/sudoers.d/ofi-test \
    && /usr/sbin/visudo -c

COPY sudo-sshd.sh /usr/local/bin/ofi-test-sshd
CMD ["/bin/sh", "/usr/local/bin/ofi-test-sshd"]
