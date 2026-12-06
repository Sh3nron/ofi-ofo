# Remote desktop over OpenTunnel

The workstation companion connects **outbound over HTTPS** to the same OpenTunnel hostname your agents use for OFI's `/mcp` endpoint. It neither listens for connections nor uses RDP, VNC, port forwarding, or a public desktop service. OpenTunnel publishes the existing OFI loopback API; the LAN dashboard and its pairing controls are absent from that public listener. OFI brokers one request at a time per active share. This is screenshot-and-input control, not live video or audio streaming.

## Set up the workstation

Copy `companion/desktop.py`, `companion/desktop_native.py`, `companion/desktop_controls.py`, and `companion/desktop-requirements.txt` from this checkout into the same directory on the workstation. Install Python 3.10 or newer with Tk support. Work from that directory and use the Python executable for your environment (`python3` on most Linux/macOS installs, `py -3` on Windows):

```sh
python3 -m venv .venv
# Activate the environment for your OS, then:
python -m pip install -r desktop-requirements.txt
python desktop.py doctor
```

`doctor` checks the current interactive desktop and attempts a local-only capture. It does not pair the device or contact OFI.

| Platform | Adapter and requirements |
| --- | --- |
| Linux | A local X11 session with one active monitor, `loginctl`, `gdbus`, `xrandr`, Pillow XCB support, XTEST, and a readable GNOME or freedesktop D-Bus screensaver state. The adapter requires logind to report the active, unlocked X11 display. Layouts that cannot map a requested character are rejected. Wayland, XWayland, and headless sessions are unsupported. |
| macOS | Primary display capture and Quartz input. Approve the native Screen Recording and Accessibility requests for the Python/terminal app you run, then restart the companion and run `doctor` again. Use the active, unlocked console session. |
| Windows | Primary display capture and Win32 input. Run under the signed-in user in the local interactive console session. Locked desktops, secure UAC prompts, and elevated windows that block ordinary input are outside this adapter's control. |

The adapters above are for the workstation, independently of the gateway OS.
Accessibility reads are Linux X11 only; see [verification coverage](#verification-coverage).

## Pair and grant access

1. On the **LAN dashboard**, open **Devices › Add Device › Remote desktop**. Enter a workstation name and create a pairing code. The code expires after five minutes and can be used once.
2. On the workstation, run `python desktop.py pair https://YOUR-OPENTUNNEL-HOST` and paste the code into the prompt. Use the OpenTunnel HTTPS origin shown by OFI, without `/mcp`. The companion validates the HTTPS certificate and hostname and does not follow redirects. Pairing does not start a share.
3. Add a `remote_desktop` target for the paired workstation under **Devices › Add Device**, then grant its tools in the agent's **Access** (expand the device to pick individual tools). If you prefer JSON, use **Settings › Advanced**: give the paired ID reported by the companion or shown on the device's page, and the key's `key_…` ID, not its secret `ofo_…` bearer. A view share can start with `desktop_snapshot` or `desktop_read_controls`; a control share requires `desktop_snapshot`. The two read grants are independent. Granting controls alone does not allow screenshots. Add only the input grants the agent needs; a viewer key cannot send input.

For example, the equivalent JSON in **Settings › Advanced** is:

```json
{
  "targets": [
    {"id": "office-pc", "kind": "remote_desktop", "deviceId": "desk_AbCdEfGhIjKl", "name": "Office PC", "room": "Office"}
  ],
  "grants": [
    {"keyId": "key_AbCdEfGhIjKl", "tool": "desktop_snapshot", "targets": ["office-pc"]},
    {"keyId": "key_AbCdEfGhIjKl", "tool": "desktop_click", "targets": ["office-pc"]}
  ]
}
```

The LAN administrative JSON API is `POST /api/desktop/pair` with `{"name":"Office PC"}`, `GET /api/desktop/devices`, `POST /api/desktop/devices/:id/release`, and `DELETE /api/desktop/devices/:id`. These require a signed-in dashboard session. The workstation credential cannot call those endpoints or act as an MCP key. OFI stores only credential digests. On Windows the local credential is protected using user-scoped DPAPI; on Linux/macOS it is stored in an owner-only file and directory.

## Share and take over

Run `python desktop.py share` in the logged-in graphical session. Enter the ID of the agent key to share with, then choose **Share view** or **Share control**. Keep the local share window visible. View mode allows only the individually granted read operations. Control mode also allows the individually granted input actions for that key. The banner shows the mode and time remaining.

Choose **Take over / stop** to end the share immediately on the workstation. Minimizing or closing the window, losing the native session, or a transport failure also stops local handling. A share lasts at most five minutes, expires on the gateway after five seconds without a heartbeat, and never resumes automatically. Already-applied OS input cannot be undone; when a result is lost, OFI ends the share rather than retrying the input. The LAN administrator can end a share or revoke the pairing in the dashboard. To pair again after revocation, remove the old local enrollment file (`~/.ofi-ofo/desktop/enrollment.json` on Linux/macOS, `%LOCALAPPDATA%\desktop\enrollment.json` on Windows).

The snapshot contains whatever is visible on the shared display. Input goes to the active desktop and focused app. Share only while you can see and supervise the desktop.

### Read controls on Linux X11

Install PyGObject and the `Atspi` 2.0 typelib using packages for your distro Python (for example, `python3-gi`, `gir1.2-atspi-2.0`, and `at-spi2-core` on Debian). For a virtual environment to see the distro packages, create it with that Python and `--system-site-packages`. The session must have a working AT-SPI registry and the approved app must expose accessibility objects. For example, GTK 3 apps launched with `NO_AT_BRIDGE=1` do not register their AT-SPI tree.

Before starting either share mode, check **Also approve AT-SPI controls from one window**. Focus the intended window during the four-second selection period, then review the app and title in the companion and click **Approve this window**. Return focus to that same window. A controls read fails if there is no unique matching active window, its identity or title changes, the accessibility backend is unavailable, or the work times out. The companion does not switch to another window automatically. To approve a different one, end the share and start another.

The controls snapshot lists supported visible control roles and short accessible labels. Its opaque window and control identifiers stay stable while the same native objects remain in that share. The companion checks both X11 and AT-SPI window identity around the read. It does not read password fields, editable text, selections, values, or clipboard data; it also skips control labels that may contain a value, such as combo box labels. AT-SPI traversal is a bounded read of the current UI, not an atomic copy of a changing application's state. Native accessibility reading is unsupported on Windows, macOS, and Wayland.

## MCP tools

| Tool | Arguments after `targetId` |
| --- | --- |
| `desktop_snapshot` | None. Returns a native MCP image and `frameId`, `width`, and `height` metadata. |
| `desktop_read_controls` | None. Returns the approved window's opaque `windowId`, application class, bounded `controls` list, and `truncated` flag. Requires Linux X11 and separate local window approval. |
| `desktop_move` | `frameId`, integer `x` and `y` in the latest snapshot's pixel coordinates. |
| `desktop_click` | Same as move, plus `button` (`left`, `right`, or `middle`). Sends one click. |
| `desktop_key` | `key`: `enter`, `escape`, `tab`, `backspace`, `delete`, `space`, `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, or `pagedown`. |
| `desktop_type` | `text`, 1–120 printable ASCII characters. Does not append Enter. |

Take a fresh snapshot before acting; pointer calls reject expired frames, invalid coordinates, or changed display geometry. A click, key press, or typing invalidates the previous frame. Screenshots can be downscaled to fit the gateway result limit. The companion protocol has no shell/script, clipboard, file transfer, modifier chord, or accessibility action operation. The older local `desktop_assist` tool still uses its separate X11 window target.

Your MCP client must keep native image content; see [Connecting an MCP client](operations.md#connecting-an-mcp-client).

## Verification coverage

`npm test` includes an HTTPS loopback fixture for LAN-only pairing, token separation, key/target grants, lease expiry, native MCP image output, release, and revocation. From the checkout, `python3 -B -m unittest discover -s src/desktop` tests the companion's HTTPS validation, local takeover, and control privacy with fixtures. The native Linux controls reader was also exercised against two GTK applications in an isolated virtual X11 display and private D-Bus session. Those checks do not verify the full flow on a physical workstation, including native macOS and Windows capture/input or screenshot-driven use through a real MCP client.
