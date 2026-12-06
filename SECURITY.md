# Security policy

## Supported versions

OFI OFO is at **0.1.x**. Security fixes land on `main`; if a release is
published, use its latest patch release. Older commits and forks are not
supported.

## Report a vulnerability privately

Private vulnerability reporting is enabled on this repository:

**<https://github.com/Sh3nron/ofi-ofo/security/advisories/new>**

Do not open a public issue, discussion, or pull request for a vulnerability.
The private advisory is visible only to the maintainers.

Please include:

- the affected version or commit (`git rev-parse HEAD`, or the dashboard's
  version);
- the install method (systemd, Docker, or source) and OS;
- the impact and the conditions needed to trigger it;
- a minimal reproduction, with tokens, device addresses, personal data, and
  other secrets removed;
- whether you are willing to test a fix.

Testing must stay within systems you own or are explicitly authorized to
test. Do not probe other people's gateways, devices, or networks.

## Scope

In scope:

- authentication, key scoping, or authorization bypasses;
- secret disclosure (admin password hash, agent key, Home Assistant token,
  SSH private key, tunnel identity);
- exposure of dashboard, setup, login, or admin routes through the tunnel
  listener;
- traversal or escape from a workspace, archive, document, NAS, SSH, or
  remote-desktop boundary;
- command injection or arbitrary code execution through a tool or the
  dashboard;
- SSRF protections being bypassed in a way that reaches cloud metadata or
  non-HTTP schemes.

Out of scope:

- the gateway being reachable on port 7420 because it was bound to a
  public interface or the LAN is untrusted;
- a leaked `ofo_…` key or tunnel URL shared by the operator;
- missing hardening on a host, container, or network outside this project;
- vulnerabilities in upstream dependencies that do not affect OFI OFO. Report
  those upstream, or tell us if OFI OFO needs a version bump.

## What to expect

We will acknowledge a report through the private advisory, investigate, and
tell you what we find. Fixes are published on `main` and credited in the
advisory unless you ask otherwise. There is no bug bounty.
