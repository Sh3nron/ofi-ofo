"""Native adapters for a logged-in desktop. Imported only in the share worker."""

import ctypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
from ctypes import wintypes
from pathlib import Path


class SessionUnavailable(Exception):
    pass


class UnsupportedInput(Exception):
    pass


class NativeDesktop:
    def __init__(self):
        if sys.platform == "win32":
            self.adapter = Windows()
        elif sys.platform == "darwin":
            self.adapter = Mac()
        elif sys.platform.startswith("linux"):
            self.adapter = X11()
        else:
            raise SessionUnavailable("This operating system has no desktop adapter.")

    def check(self):
        self.adapter.check()

    def geometry(self):
        return self.adapter.geometry()

    def image(self):
        return self.adapter.image()

    def frame_identity(self):
        return self.adapter.frame_identity()

    def controls_window(self):
        return self.adapter.active_window()

    def perform(self, command, position, check):
        self.adapter.check_modifiers()
        action = command["action"]
        if action in ("move", "click"):
            check()
            self.adapter.pointer(*position, command.get("button"))
        elif action == "key":
            check()
            self.adapter.key(command["key"])
        else:
            units = self.adapter.text_units(command["text"])
            for unit in units:
                check()
                self.adapter.text_unit(unit)

    def close(self):
        self.adapter.close()


class Mac:
    KEYS = {
        "enter": 36, "escape": 53, "tab": 48, "backspace": 51, "delete": 117,
        "space": 49, "up": 126, "down": 125, "left": 123, "right": 124,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    }

    def __init__(self):
        import ApplicationServices
        import Quartz

        self.q = Quartz
        self.ax = ApplicationServices
        if not Quartz.CGPreflightScreenCaptureAccess():
            Quartz.CGRequestScreenCaptureAccess()
        if not self.ax.AXIsProcessTrusted():
            self.ax.AXIsProcessTrustedWithOptions({self.ax.kAXTrustedCheckOptionPrompt: True})

    def check(self):
        q = self.q
        if not q.CGPreflightScreenCaptureAccess() or not self.ax.AXIsProcessTrusted():
            raise SessionUnavailable("Allow Screen Recording and Accessibility in macOS System Settings, then restart the companion.")
        session = q.CGSessionCopyCurrentDictionary()
        if (not session or not session.get(q.kCGSessionOnConsoleKey) or
                not session.get(q.kCGSessionLoginDoneKey) or session.get("CGSSessionScreenIsLocked")):
            raise SessionUnavailable("Unlock the active macOS desktop.")

    def geometry(self):
        bounds = self.q.CGDisplayBounds(self.q.CGMainDisplayID())
        return int(bounds.size.width), int(bounds.size.height)

    def frame_identity(self):
        return self.q.CGMainDisplayID(), self.geometry()

    def image(self):
        from PIL import Image

        width, height = self.geometry()
        # An explicit region uses the same logical coordinates as CGEvent.
        with tempfile.TemporaryDirectory(prefix="ofi-desktop-") as directory:
            path = Path(directory) / "frame.png"
            subprocess.run(
                ["/usr/sbin/screencapture", "-x", "-R", f"0,0,{width},{height}", str(path)],
                check=True, timeout=1, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            with Image.open(path) as image:
                return image.convert("RGB")

    def check_modifiers(self):
        q = self.q
        flags = q.CGEventSourceFlagsState(q.kCGEventSourceStateCombinedSessionState)
        if flags & (q.kCGEventFlagMaskShift | q.kCGEventFlagMaskControl |
                    q.kCGEventFlagMaskAlternate | q.kCGEventFlagMaskCommand):
            raise UnsupportedInput()

    def pointer(self, x, y, button):
        q = self.q
        point = (x, y)
        if button is None:
            event = q.CGEventCreateMouseEvent(None, q.kCGEventMouseMoved, point, q.kCGMouseButtonLeft)
            q.CGEventPost(q.kCGHIDEventTap, event)
            return
        down, up, native_button = {
            "left": (q.kCGEventLeftMouseDown, q.kCGEventLeftMouseUp, q.kCGMouseButtonLeft),
            "right": (q.kCGEventRightMouseDown, q.kCGEventRightMouseUp, q.kCGMouseButtonRight),
            "middle": (q.kCGEventOtherMouseDown, q.kCGEventOtherMouseUp, q.kCGMouseButtonCenter),
        }[button]
        for kind in (down, up):
            event = q.CGEventCreateMouseEvent(None, kind, point, native_button)
            q.CGEventSetIntegerValueField(event, q.kCGMouseEventClickState, 1)
            q.CGEventPost(q.kCGHIDEventTap, event)

    def key(self, key):
        self._keyboard(self.KEYS[key])

    def text_units(self, text):
        return text

    def text_unit(self, unit):
        self._keyboard(0, unit)

    def _keyboard(self, code, character=None):
        q = self.q
        for pressed in (True, False):
            event = q.CGEventCreateKeyboardEvent(None, code, pressed)
            if character is not None:
                q.CGEventKeyboardSetUnicodeString(event, 1, character)
            q.CGEventPost(q.kCGHIDEventTap, event)

    def close(self):
        pass


class MouseInput(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t),
    ]


class KeyboardInput(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t),
    ]


class InputData(ctypes.Union):
    _fields_ = [("mouse", MouseInput), ("keyboard", KeyboardInput)]


class Input(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("data", InputData)]


class Windows:
    KEYS = {
        "enter": 0x0D, "escape": 0x1B, "tab": 0x09, "backspace": 0x08, "delete": 0x2E,
        "space": 0x20, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
        "home": 0x24, "end": 0x23, "pageup": 0x21, "pagedown": 0x22,
    }

    def __init__(self):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.user.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.user.OpenInputDesktop.restype = wintypes.HANDLE
        self.user.CloseDesktop.argtypes = [wintypes.HANDLE]
        self.user.GetUserObjectInformationW.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
        ]
        self.user.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(Input), ctypes.c_int]
        self.user.SendInput.restype = wintypes.UINT
        self.kernel.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD

    def check(self):
        session = wintypes.DWORD()
        if (not self.kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)) or
                session.value != self.kernel.WTSGetActiveConsoleSessionId()):
            raise SessionUnavailable("Run the companion in the active Windows console session.")
        desktop = self.user.OpenInputDesktop(0, False, 0x0001)  # DESKTOP_READOBJECTS
        if not desktop:
            raise SessionUnavailable("The Windows input desktop is unavailable.")
        try:
            name = ctypes.create_unicode_buffer(128)
            length = wintypes.DWORD()
            if (not self.user.GetUserObjectInformationW(
                    desktop, 2, name, ctypes.sizeof(name), ctypes.byref(length)) or
                    name.value.casefold() != "default"):
                raise SessionUnavailable("Unlock Windows and close any secure desktop prompt.")
        finally:
            self.user.CloseDesktop(desktop)

    def geometry(self):
        return self.user.GetSystemMetrics(0), self.user.GetSystemMetrics(1)

    def frame_identity(self):
        return self.geometry()

    def image(self):
        from PIL import ImageGrab

        width, height = self.geometry()
        return ImageGrab.grab(bbox=(0, 0, width, height))

    def check_modifiers(self):
        if any(self.user.GetAsyncKeyState(key) & 0x8000 for key in (0x10, 0x11, 0x12, 0x5B, 0x5C)):
            raise UnsupportedInput()

    def _send_pair(self, down, up):
        events = (Input * 2)(down, up)
        sent = self.user.SendInput(2, events, ctypes.sizeof(Input))
        if sent == 1:
            self.user.SendInput(1, ctypes.byref(up), ctypes.sizeof(Input))
        if sent != 2:
            raise UnsupportedInput()

    def pointer(self, x, y, button):
        if not self.user.SetCursorPos(x, y):
            raise UnsupportedInput()
        if button:
            down_flags, up_flags = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}[button]
            self._send_pair(
                Input(0, InputData(mouse=MouseInput(dwFlags=down_flags))),
                Input(0, InputData(mouse=MouseInput(dwFlags=up_flags))),
            )

    def _keyboard(self, virtual, scan, flags):
        self._send_pair(
            Input(1, InputData(keyboard=KeyboardInput(virtual, scan, flags))),
            Input(1, InputData(keyboard=KeyboardInput(virtual, scan, flags | 2))),
        )

    def key(self, key):
        code = self.KEYS[key]
        self._keyboard(code, 0, 1 if code in (0x2E, *range(0x21, 0x29)) else 0)

    def text_units(self, text):
        return text

    def text_unit(self, unit):
        self._keyboard(0, ord(unit), 4)  # KEYEVENTF_UNICODE

    def close(self):
        pass


def _local_command(executable, *args):
    try:
        return subprocess.check_output(
            [executable, *args], stderr=subprocess.DEVNULL, text=True, timeout=0.5,
        ).strip()
    except (OSError, subprocess.SubprocessError) as error:
        raise SessionUnavailable("The local Linux session or lock status is unavailable.") from error


class X11:
    KEYS = {
        "enter": "Return", "escape": "Escape", "tab": "Tab", "backspace": "BackSpace",
        "delete": "Delete", "space": "space", "up": "Up", "down": "Down", "left": "Left",
        "right": "Right", "home": "Home", "end": "End", "pageup": "Page_Up", "pagedown": "Page_Down",
    }

    def __init__(self):
        self.session_id = os.environ.get("XDG_SESSION_ID", "")
        self.display_name = os.environ.get("DISPLAY", "")
        if (os.environ.get("XDG_SESSION_TYPE") != "x11" or os.environ.get("WAYLAND_DISPLAY") or
                not re.fullmatch(r":[0-9]+(?:\.0)?", self.display_name) or
                not re.fullmatch(r"[A-Za-z0-9]+", self.session_id)):
            raise SessionUnavailable("Linux desktop sharing requires a local X11 session; Wayland is unsupported.")
        programs = [shutil.which(name) for name in ("loginctl", "gdbus", "xrandr")]
        if not all(programs):
            raise SessionUnavailable("Linux requires loginctl, gdbus, and xrandr.")
        self.loginctl, self.gdbus, self.xrandr = programs
        self.screensaver = None
        for name, path in (
            ("org.freedesktop.ScreenSaver", "/ScreenSaver"),
            ("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver"),
            ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver"),
        ):
            try:
                self._screensaver_active(name, path)
            except SessionUnavailable:
                continue
            self.screensaver = (name, path)
            break
        if not self.screensaver:
            raise SessionUnavailable("Linux requires a desktop with a readable D-Bus screensaver lock state.")
        from Xlib import X, XK, display
        from Xlib.ext import xtest

        self.x, self.xk, self.xtest = X, XK, xtest
        self.display = display.Display(self.display_name)
        if not self.display.has_extension("XTEST"):
            self.close()
            raise SessionUnavailable("This X11 session has no XTEST input extension.")
        self.root = self.display.screen().root

    def _screensaver_active(self, name, path):
        result = _local_command(
            self.gdbus, "call", "--session", "--dest", name, "--object-path", path,
            "--method", name + ".GetActive",
        )
        if result not in ("(true,)", "(false,)"):
            raise SessionUnavailable("The Linux screensaver did not report its lock state.")
        return result == "(true,)"

    def check(self):
        result = _local_command(
            self.loginctl, "show-session", self.session_id, "--property=Active", "--property=LockedHint",
            "--property=Remote", "--property=Type", "--property=Display",
        )
        if not {"Active=yes", "LockedHint=no", "Remote=no", "Type=x11",
                "Display=" + self.display_name.split(".")[0]}.issubset(result.splitlines()):
            raise SessionUnavailable("Unlock the active local X11 session.")
        if self._screensaver_active(*self.screensaver):
            raise SessionUnavailable("Close the Linux screensaver before sharing.")

    def geometry(self):
        return self.frame_identity()[1]

    def frame_identity(self):
        monitors = _local_command(self.xrandr, "--listactivemonitors").splitlines()
        if not monitors or monitors[0].strip() != "Monitors: 1":
            raise SessionUnavailable("The Linux X11 adapter requires exactly one active monitor.")
        geometry = self.root.get_geometry()
        return tuple(monitors), (geometry.width, geometry.height)

    def image(self):
        from PIL import ImageGrab

        # Passing xdisplay requires XCB capture and disables Wayland fallback.
        return ImageGrab.grab(xdisplay=self.display_name)

    def active_window(self):
        def property_of(window, name, type_name, words):
            name_atom = self.display.intern_atom(name, only_if_exists=True)
            type_atom = self.display.intern_atom(type_name, only_if_exists=True)
            if name_atom and type_atom:
                value = window.get_property(name_atom, type_atom, 0, words)
                if value and value.property_type == type_atom and value.bytes_after == 0:
                    return value.value
            raise SessionUnavailable("Could not identify one active X11 window.")

        try:
            xid, = property_of(self.root, "_NET_ACTIVE_WINDOW", "WINDOW", 1)
            if not xid:
                raise ValueError()
            window = self.display.create_resource_object("window", xid)
            pid, = property_of(window, "_NET_WM_PID", "CARDINAL", 1)
            wm_class = bytes(property_of(window, "WM_CLASS", "STRING", 64)).decode("ascii")
            instance, application, terminator = wm_class.split("\0")
            title = bytes(property_of(window, "_NET_WM_NAME", "UTF8_STRING", 256)).decode("utf-8")
            if (pid <= 0 or pid == os.getpid() or not instance or terminator or
                    not re.fullmatch(r"[A-Za-z0-9_. -]{1,80}", application) or not title):
                raise ValueError()
            if window.get_attributes().map_state != self.x.IsViewable:
                raise ValueError()
            if list(property_of(self.root, "_NET_ACTIVE_WINDOW", "WINDOW", 1)) != [xid]:
                raise ValueError()
            return xid, pid, application, title
        except Exception:
            raise SessionUnavailable("Could not identify one active X11 window.") from None

    def check_modifiers(self):
        x = self.x
        mask = x.ShiftMask | x.LockMask | x.ControlMask | x.Mod1Mask | x.Mod4Mask | x.Mod5Mask
        if self.root.query_pointer().mask & mask:
            raise UnsupportedInput()

    def _event(self, kind, detail, **kwargs):
        self.xtest.fake_input(self.display, kind, detail, **kwargs)

    def pointer(self, x, y, button):
        self._event(self.x.MotionNotify, 0, root=self.root, x=x, y=y)
        if button:
            code = {"left": 1, "middle": 2, "right": 3}[button]
            self._event(self.x.ButtonPress, code)
            self._event(self.x.ButtonRelease, code)
        self.display.sync()

    def _resolve(self, keysym):
        for code, level in self.display.keysym_to_keycodes(keysym):
            if level in (0, 1):
                return code, level == 1
        raise UnsupportedInput()

    def key(self, key):
        self.text_unit(self._resolve(self.xk.string_to_keysym(self.KEYS[key])))

    def text_units(self, text):
        return [self._resolve(ord(character)) for character in text]

    def text_unit(self, unit):
        code, shifted = unit
        if shifted:
            shift, _ = self._resolve(self.xk.string_to_keysym("Shift_L"))
            self._event(self.x.KeyPress, shift)
        try:
            self._event(self.x.KeyPress, code)
            self._event(self.x.KeyRelease, code)
        finally:
            if shifted:
                self._event(self.x.KeyRelease, shift)
            self.display.sync()

    def close(self):
        self.display.close()


def prepare_ui():
    if sys.platform == "win32":
        # Must be set before Tk makes an HWND. One coordinate space for
        # screen capture, pointer injection and the returned frame.
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        if ctypes.windll.shcore.GetProcessDpiAwareness(0, ctypes.byref(awareness := ctypes.c_int())) or awareness.value != 2:
            raise SessionUnavailable("Per-monitor DPI awareness is unavailable in this Windows process.")
