#!/usr/bin/env python3
"""Run a time-limited OFI desktop share from the current graphical session."""

import argparse
import base64
import getpass
import http.client
import io
import json
import os
from pathlib import Path
import queue
import re
import secrets
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit

from desktop_native import NativeDesktop, SessionUnavailable, UnsupportedInput, prepare_ui


MAX_IMAGE = 160 * 1024
SHARE_SECONDS = 300
WIRE_ID = re.compile(r"[A-Za-z0-9_-]{24}")
KEY_ID = re.compile(r"key_[A-Za-z0-9_-]{12}")
DEVICE_ID = re.compile(r"desk_[A-Za-z0-9_-]{12}")
PAIR_TOKEN = re.compile(r"ofo_desktop_pair_[A-Za-z0-9_-]{43}")
DEVICE_TOKEN = re.compile(r"ofo_desktop_device_[A-Za-z0-9_-]{43}")
KEYS = {
    "enter", "escape", "tab", "backspace", "delete", "space", "up", "down",
    "left", "right", "home", "end", "pageup", "pagedown",
}
BUTTONS = {"left", "right", "middle"}
READ_ACTIONS = {"snapshot", "read_controls"}


class GatewayError(Exception):
    pass


class StaleFrame(Exception):
    pass


class Gateway:
    def __init__(self, origin, token, context=None):
        try:
            url = urlsplit(origin)
            if (url.scheme != "https" or not url.hostname or url.username is not None or
                    url.password is not None or url.path not in ("", "/") or url.query or url.fragment):
                raise ValueError()
            self.host, self.port = url.hostname, url.port or 443
            if not 1 <= self.port <= 65535:
                raise ValueError()
        except ValueError:
            raise GatewayError("Use the HTTPS origin shown for OFI's OpenTunnel hostname.") from None
        self.token = token
        self.context = context or ssl.create_default_context()

    def post(self, operation, payload):
        connection = http.client.HTTPSConnection(self.host, self.port, timeout=2, context=self.context)
        try:
            # Fixed endpoint, certificate/hostname validation, no redirect or proxy.
            connection.request(
                "POST", "/api/desktop/v1/" + operation, json.dumps(payload),
                {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"},
            )
            response = connection.getresponse()
            raw = response.read(8193)
            if response.status in (401, 403, 409):
                messages = {
                    401: "Desktop credential is invalid, expired or revoked.",
                    403: "View shares need a snapshot or read-controls grant; control shares need a snapshot grant.",
                    409: "Desktop share or action is no longer active.",
                }
                raise GatewayError(messages[response.status])
            if response.status not in (200, 201) or len(raw) > 8192:
                raise GatewayError("Unexpected response from the desktop gateway.")
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise ValueError()
            return result
        except (OSError, http.client.HTTPException, ValueError):
            raise GatewayError("Could not reach the desktop gateway over verified HTTPS.") from None
        finally:
            connection.close()


def _config_path():
    if sys.platform == "win32":
        root = Path(os.environ["LOCALAPPDATA"])
    else:
        root = Path.home() / ".ofi-ofo"
    return root / "desktop" / "enrollment.json"


def _write_config(config):
    config = dict(config)
    path = _config_path()
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if sys.platform == "win32":
        import win32crypt

        protected = win32crypt.CryptProtectData(config["token"].encode(), None, None, None, None, 1)
        config["token"] = base64.b64encode(protected).decode()
    elif path.parent.stat().st_mode & 0o077:
        raise GatewayError("The desktop enrollment directory must be accessible only to your account.")
    temporary = path.with_name(".enrollment-" + secrets.token_hex(8))
    try:
        with os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w", encoding="utf-8") as handle:
            json.dump(config, handle)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _read_config():
    path = _config_path()
    if sys.platform != "win32" and (path.parent.stat().st_mode | path.stat().st_mode) & 0o077:
        raise GatewayError("The desktop enrollment directory and file must be accessible only to your account.")
    config = json.loads(path.read_text(encoding="utf-8"))
    if sys.platform == "win32":
        import win32crypt

        _, token = win32crypt.CryptUnprotectData(base64.b64decode(config["token"], validate=True), None, None, None, 1)
        config["token"] = token.decode()
    if not DEVICE_TOKEN.fullmatch(config["token"]) or not DEVICE_ID.fullmatch(config["deviceId"]):
        raise GatewayError("Local desktop enrollment is invalid.")
    return config


def validate_command(command, mode):
    if not isinstance(command, dict) or not isinstance(action := command.get("action"), str):
        raise GatewayError("Invalid desktop command.")
    fields = {"snapshot": set(), "read_controls": set(), "move": {"frameId", "x", "y"},
              "click": {"frameId", "x", "y", "button"}, "key": {"key"}, "type": {"text"}}
    if action not in fields or set(command) != fields[action] | {"action"}:
        raise GatewayError("Invalid desktop command fields.")
    if action not in READ_ACTIONS and mode != "control":
        raise GatewayError("Control was not approved locally.")
    if action in ("move", "click"):
        if (not isinstance(command["frameId"], str) or not WIRE_ID.fullmatch(command["frameId"]) or
                not all(type(command[axis]) is int and 0 <= command[axis] <= 4095 for axis in ("x", "y"))):
            raise GatewayError("Invalid desktop pointer coordinates.")
    if action == "click" and (not isinstance(command["button"], str) or command["button"] not in BUTTONS):
        raise GatewayError("Invalid desktop pointer button.")
    if action == "key" and (not isinstance(command["key"], str) or command["key"] not in KEYS):
        raise GatewayError("Invalid desktop key.")
    if action == "type" and (not isinstance(command["text"], str) or
                             not re.fullmatch(r"[ -~]{1,120}", command["text"])):
        raise GatewayError("Invalid desktop text.")


def _screenshot(backend):
    image = backend.image().convert("RGB")
    image.thumbnail((1440, 1440))
    while True:
        for quality in (82, 65, 48, 32):
            out = io.BytesIO()
            image.save(out, format="JPEG", quality=quality)
            if out.tell() <= MAX_IMAGE:
                return {"width": image.width, "height": image.height, "data": base64.b64encode(out.getvalue()).decode()}
        image.thumbnail((max(1, image.width // 2), max(1, image.height // 2)))


def _read_controls(backend, selected, window_id, deadline):
    if not sys.platform.startswith("linux"):
        return {"error": "controls_unsupported"}
    if selected is None:
        return {"error": "controls_not_shared"}
    _, pid, application, title = selected
    try:
        if backend.controls_window() != selected:
            return {"error": "controls_not_shared"}
        budget = min(1.0, deadline - time.monotonic() - 0.2)
        if budget <= 0:
            return {"error": "controls_timeout"}
        completed = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).with_name("desktop_controls.py"))],
            input=json.dumps({"pid": pid, "title": title, "windowId": window_id}),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=True, timeout=budget,
        )
        if backend.controls_window() != selected:
            return {"error": "controls_not_shared"}
        if len(completed.stdout) > 32 * 1024:
            return {"error": "controls_unsupported"}
        result = json.loads(completed.stdout)
        if set(result) == {"error"} and result["error"] in (
                "controls_unsupported", "controls_timeout", "controls_not_shared"):
            return result
        if set(result) != {"controls", "truncated"}:
            return {"error": "controls_unsupported"}
        return {**result, "application": application, "windowId": window_id}
    except SessionUnavailable:
        return {"error": "controls_not_shared"}
    except subprocess.TimeoutExpired:
        return {"error": "controls_timeout"}
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return {"error": "controls_unsupported"}


def share(gateway, key_id, mode, stopped, local_deadline, notify, factory=NativeDesktop, window_approval=None):
    backend = None
    lease = None
    frame = None
    selected = None
    window_id = None
    control_deadline = local_deadline
    last_native_check = float("-inf")
    # Track elapsed monotonic time for delivery and wall time for sleep on
    # platforms where the monotonic clock pauses during suspend.
    wall_deadline = time.time() + max(0, local_deadline - time.monotonic())

    def check(*, force_native=False):
        nonlocal last_native_check
        now = time.monotonic()
        if stopped.is_set() or now >= min(control_deadline, local_deadline) or time.time() >= wall_deadline:
            raise SessionUnavailable("Local desktop share ended.")
        if force_native or now - last_native_check >= 0.2:
            backend.check()
            last_native_check = time.monotonic()
            if stopped.is_set() or last_native_check >= min(control_deadline, local_deadline):
                raise SessionUnavailable("Local desktop share ended.")

    ending = "Desktop share ended."
    try:
        backend = factory()
        check(force_native=True)
        backend.geometry()
        if window_approval is not None:
            notify("select_window")
            stopped.wait(4)
            check(force_native=True)
            selected = backend.controls_window()
            _, _, application, title = selected
            label = "".join(char for char in title[:100] if char.isprintable())
            notify(("confirm_window", f"{application} — {label}"))
            while not window_approval.wait(0.1):
                check()
            check(force_native=True)
            window_id = secrets.token_urlsafe(18)
        check()
        opened = gateway.post("start", {"mode": mode, "keyId": key_id})
        lease = opened.get("leaseId")
        if not isinstance(lease, str) or not WIRE_ID.fullmatch(lease):
            lease = None
            raise GatewayError("Invalid desktop lease response.")
        check()
        notify("active")
        while True:
            check(force_native=True)
            sent = time.monotonic()
            work = gateway.post("poll", {"leaseId": lease})
            if work:
                if set(work) != {"id", "command", "executeWithinMs"}:
                    raise GatewayError("Invalid desktop delivery response.")
                work_id, command, milliseconds = work["id"], work["command"], work["executeWithinMs"]
                if (not isinstance(work_id, str) or not WIRE_ID.fullmatch(work_id) or
                        type(milliseconds) is not int or not 1 <= milliseconds <= 1500):
                    raise GatewayError("Invalid desktop delivery window.")
                validate_command(command, mode)
                control_deadline = sent + milliseconds / 1000
                check(force_native=True)
                try:
                    action = command["action"]
                    if action == "snapshot":
                        identity = backend.frame_identity()
                        geometry = backend.geometry()
                        result = _screenshot(backend)
                        if backend.frame_identity() != identity:
                            raise StaleFrame()
                        frame_id = secrets.token_urlsafe(18)
                        result["frameId"] = frame_id
                        frame = (frame_id, identity, geometry, result["width"], result["height"], time.monotonic())
                    elif action == "read_controls":
                        result = _read_controls(backend, selected, window_id, control_deadline)
                    else:
                        position = None
                        if action in ("move", "click"):
                            if not frame:
                                raise StaleFrame()
                            frame_id, identity, geometry, width, height, captured = frame
                            x, y = command["x"], command["y"]
                            if (command["frameId"] != frame_id or x >= width or y >= height or
                                    time.monotonic() - captured > 20 or backend.frame_identity() != identity):
                                raise StaleFrame()
                            screen_width, screen_height = geometry
                            position = (int((x + 0.5) * screen_width / width),
                                        int((y + 0.5) * screen_height / height))
                        if action != "move":
                            frame = None
                        backend.perform(command, position, check)
                        result = {"applied": True}
                except StaleFrame:
                    frame = None
                    result = {"error": "stale_frame"}
                except UnsupportedInput:
                    result = {"error": "unsupported_input"}
                # Never send a capture if the local user stopped the share
                # or the desktop locked while the frame was being captured.
                check(force_native=True)
                control_deadline = local_deadline
                gateway.post("result", {"leaseId": lease, "id": work_id, "result": result})
            stopped.wait(0.6)
    except (GatewayError, SessionUnavailable) as error:
        ending = str(error)
    except ImportError:
        ending = "Install the companion's native dependencies before sharing."
    except Exception:
        ending = "The native desktop session could not complete the operation; sharing has ended."
    finally:
        stopped.set()
        notify(ending)
        if lease:
            try:
                gateway.post("release", {"leaseId": lease})
            except GatewayError:
                pass
        if backend:
            backend.close()


def show_window(config):
    import tkinter as tk
    from tkinter import ttk

    prepare_ui()
    gateway = Gateway(config["origin"], config["token"])
    root = tk.Tk()
    root.title("OFI Desktop Share")
    root.resizable(False, False)
    root.attributes("-topmost", True)
    main = ttk.Frame(root, padding=18)
    main.grid()
    ttk.Label(main, text=f'{config["name"]} • {gateway.host}').grid(sticky="w")
    ttk.Label(main, text="Agent key ID (not the secret key)").grid(sticky="w", pady=(10, 0))
    key_entry = ttk.Entry(main, width=36)
    key_entry.grid(sticky="ew", pady=(0, 10))
    status = tk.StringVar(value="Not sharing. Your approval expires after 5 minutes.")
    ttk.Label(main, textvariable=status, wraplength=380).grid(sticky="w", pady=8)
    buttons = ttk.Frame(main)
    buttons.grid(sticky="w")
    notices = queue.SimpleQueue()
    stopped = None
    worker = None
    window_approval = None
    window_label = None
    deadline = 0
    active_mode = None
    is_active = False

    def start(mode):
        nonlocal stopped, worker, deadline, active_mode, is_active, window_approval, window_label
        key_id = key_entry.get().strip()
        if not KEY_ID.fullmatch(key_id):
            status.set("Enter the agent's key ID from the OFI dashboard.")
            return
        if worker and worker.is_alive():
            return
        stopped = threading.Event()
        window_approval = threading.Event() if opt_in.get() else None
        window_label = None
        deadline = time.monotonic() + SHARE_SECONDS
        active_mode, is_active = mode, False
        status.set("Checking desktop permissions and starting the share…")
        worker = threading.Thread(
            target=share, args=(gateway, key_id, mode, stopped, deadline, notices.put),
            kwargs={"window_approval": window_approval}, daemon=True,
        )
        worker.start()
        update_buttons()

    def stop(*_):
        if stopped:
            stopped.set()
        status.set("Not sharing. Local control is active.")
        update_buttons()

    def update_buttons():
        alive = worker is not None and worker.is_alive()
        for widget in (view, control, key_entry, controls_option):
            widget.configure(state="disabled" if alive else "normal")
        takeover.configure(state="normal" if alive and not stopped.is_set() else "disabled")
        if confirm is not None:
            can_confirm = alive and not stopped.is_set() and window_approval and window_label and not window_approval.is_set()
            confirm.configure(state="normal" if can_confirm else "disabled")

    def approve_window():
        if window_approval and window_label and not stopped.is_set():
            window_approval.set()
            status.set("Starting share. Return focus to the approved window.")
            update_buttons()

    def tick():
        nonlocal is_active, window_label
        while not notices.empty():
            notice = notices.get_nowait()
            if notice == "active":
                is_active = True
            elif notice == "select_window":
                status.set("Focus the window whose controls you want to share. It will be selected in 4 seconds.")
            elif isinstance(notice, tuple) and notice[0] == "confirm_window":
                window_label = notice[1]
                status.set(f"Approve controls from: {window_label}")
            else:
                is_active = False
                status.set(notice)
        if stopped and not stopped.is_set():
            if time.monotonic() >= deadline or not root.winfo_viewable():
                stop()
            elif is_active:
                seconds = int(deadline - time.monotonic())
                controls_status = f"\nApproved controls: {window_label}" if window_label else ""
                status.set(f"Desktop share • {active_mode.upper()} • {seconds // 60}:{seconds % 60:02d} left{controls_status}")
        update_buttons()
        root.after(100, tick)

    def close():
        stop()
        root.destroy()

    view = ttk.Button(buttons, text="Share view", command=lambda: start("view"))
    control = ttk.Button(buttons, text="Share control", command=lambda: start("control"))
    takeover = ttk.Button(buttons, text="Take over / stop", command=stop, state="disabled")
    for button in (view, control, takeover):
        button.pack(side="left", padx=(0, 6))
    opt_in = tk.BooleanVar(value=False)
    controls_option = ttk.Checkbutton(main, text="Also approve AT-SPI controls from one window", variable=opt_in)
    confirm = None
    if sys.platform.startswith("linux"):
        controls_option.grid(sticky="w", pady=(8, 0))
        confirm = ttk.Button(main, text="Approve this window", command=approve_window, state="disabled")
        confirm.grid(sticky="w")
    root.bind("<Unmap>", lambda event: stop() if event.widget is root else None)
    root.protocol("WM_DELETE_WINDOW", close)
    root.after(100, tick)
    root.mainloop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    pair = commands.add_parser("pair", help="redeem a one-time pairing code")
    pair.add_argument("origin", help="OFI OpenTunnel HTTPS origin")
    commands.add_parser("share", help="open the local desktop consent window")
    commands.add_parser("doctor", help="check the local desktop and capture permissions without networking")
    args = parser.parse_args()
    try:
        if args.action == "pair":
            if _config_path().exists():
                raise GatewayError("This companion already has a local enrollment. Revoke it and remove its local enrollment file before re-pairing.")
            code = getpass.getpass("Desktop pairing code: ").strip()
            if not PAIR_TOKEN.fullmatch(code):
                raise GatewayError("Invalid desktop pairing code.")
            result = Gateway(args.origin, code).post("enroll", {})
            if (not DEVICE_TOKEN.fullmatch(result.get("token", "")) or
                    not DEVICE_ID.fullmatch(result.get("deviceId", "")) or not isinstance(result.get("name"), str)):
                raise GatewayError("Invalid enrollment response.")
            _write_config({"origin": args.origin, **result})
            print(f'Paired workstation {result["deviceId"]}. No desktop is shared.')
        elif args.action == "doctor":
            prepare_ui()
            backend = NativeDesktop()
            try:
                backend.check()
                print(f"Local desktop capture ready: {backend.image().size}. No network requests made.")
            finally:
                backend.close()
        else:
            show_window(_read_config())
    except FileNotFoundError:
        parser.exit(1, f"No local enrollment found at {_config_path()}.\n")
    except (GatewayError, SessionUnavailable) as error:
        parser.exit(1, str(error) + "\n")
    except ImportError:
        parser.exit(1, "Install the companion requirements and Tk before continuing.\n")
    except Exception as error:
        parser.exit(1, f"Desktop companion could not continue ({type(error).__name__}).\n")


if __name__ == "__main__":
    main()
