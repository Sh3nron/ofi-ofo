"""One-window AT-SPI reader. Run as a bounded subprocess of desktop.py."""

from hashlib import sha256
import json
import os
import re
import sys
import time


BUS = ("org.freedesktop.DBus", "/org/freedesktop/DBus")
ROOT = ("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")
ACCESSIBLE = "org.a11y.atspi.Accessible"
PROPERTIES = "org.freedesktop.DBus.Properties"
NULL_PATH = "/org/a11y/atspi/null"
MAX_APPS = 128
MAX_WINDOWS = 32
MAX_DEPTH = 7
MAX_CHILDREN = 24
MAX_VISITED = 96
MAX_CONTROLS = 36


class WindowUnavailable(Exception):
    pass


class AtspiUnavailable(Exception):
    pass


class AtspiBus:
    """Fixed, uncached local D-Bus reads. Do not initialize libatspi's desktop-wide cache."""

    def __init__(self, deadline):
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, Gio, GLib

        self.roles = Atspi.Role
        self.states = Atspi.StateType
        self.gio = Gio
        self.glib = GLib
        self.deadline = deadline
        try:
            address = os.environ.get("AT_SPI_BUS_ADDRESS")
            if not address:
                session_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
                a11y_bus = ("org.a11y.Bus", "/org/a11y/bus")
                address = self._call(session_bus, a11y_bus, "org.a11y.Bus", "GetAddress", "()",
                                     (), "(s)", autostart=True)
            if not re.fullmatch(r"unix:(?:path|abstract)=[^;\s]+", address):
                raise AtspiUnavailable()
            self.bus = Gio.DBusConnection.new_for_address_sync(
                address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
                Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None,
            )
            if not self._call(self.bus, BUS, BUS[0], "NameHasOwner", "(s)", (ROOT[0],), "(b)"):
                raise AtspiUnavailable()
        except (GLib.Error, WindowUnavailable):
            raise AtspiUnavailable() from None

    def _call(self, bus, ref, interface, method, arg_type, args, result_type, *, autostart=False):
        remaining = int((self.deadline - time.monotonic()) * 1000)
        if remaining <= 0:
            raise TimeoutError()
        flags = self.gio.DBusCallFlags.NONE if autostart else self.gio.DBusCallFlags.NO_AUTO_START
        try:
            reply = bus.call_sync(
                *ref, interface, method, self.glib.Variant(arg_type, args),
                self.glib.VariantType.new(result_type), flags, min(150, remaining), None,
            )
        except self.glib.Error as error:
            if (error.matches(self.gio.io_error_quark(), self.gio.IOErrorEnum.TIMED_OUT) or
                    error.matches(self.gio.dbus_error_quark(), self.gio.DBusError.NO_REPLY)):
                raise TimeoutError() from None
            raise WindowUnavailable() from None
        return reply.unpack()[0]

    def _accessible(self, ref, method, result_type, arg_type="()", args=()):
        return self._call(self.bus, ref, ACCESSIBLE, method, arg_type, args, result_type)

    def _property(self, ref, field):
        return self._call(self.bus, ref, PROPERTIES, "Get", "(ss)", (ACCESSIBLE, field), "(v)")

    def count(self, ref):
        count = self._property(ref, "ChildCount")
        if type(count) is not int or count < 0:
            raise WindowUnavailable()
        return count

    def child(self, ref, index):
        return self._accessible(ref, "GetChildAtIndex", "((so))", "(i)", (index,))

    def pid(self, ref):
        return self._call(self.bus, BUS, BUS[0], "GetConnectionUnixProcessID", "(s)", (ref[0],), "(u)")

    def role(self, ref):
        return self._accessible(ref, "GetRole", "(u)")

    def state(self, ref):
        words = self._accessible(ref, "GetState", "(au)")
        # Toolkits return two words of state bits, not individual state enum values.
        if len(words) != 2:
            raise WindowUnavailable()
        return words[0] | (words[1] << 32)

    def name(self, ref):
        name = self._property(ref, "Name")
        if not isinstance(name, str):
            raise WindowUnavailable()
        return name

    def editable(self, ref):
        interfaces = self._accessible(ref, "GetInterfaces", "(as)")
        return "org.a11y.atspi.EditableText" in interfaces


def has_state(bits, state):
    return bool(bits & (1 << state))


def select_window(bus, pid, title):
    # Read only registry references and bus-daemon PIDs for other apps. No
    # application properties, window trees, or cache calls are made on them.
    count = bus.count(ROOT)
    if not 1 <= count <= MAX_APPS:
        raise WindowUnavailable()
    apps = set()
    for index in range(count):
        app = bus.child(ROOT, index)
        if (re.fullmatch(r":[0-9]+\.[0-9]+", app[0]) and app[1] != NULL_PATH and
                bus.pid(app) == pid):
            apps.add(app)
    if len(apps) != 1:
        raise WindowUnavailable()
    app = apps.pop()
    count = bus.count(app)
    if not 1 <= count <= MAX_WINDOWS:
        raise WindowUnavailable()
    active = []
    for index in range(count):
        window = bus.child(app, index)
        if window[0] != app[0] or window[1] == NULL_PATH:
            continue
        if bus.role(window) not in (bus.roles.WINDOW, bus.roles.FRAME, bus.roles.DIALOG):
            continue
        bits = bus.state(window)
        if (has_state(bits, bus.states.ACTIVE) and has_state(bits, bus.states.SHOWING) and
                not any(has_state(bits, flag) for flag in (bus.states.DEFUNCT, bus.states.STALE))):
            active.append(window)
    if len(active) != 1 or bus.name(active[0]) != title:
        raise WindowUnavailable()
    return active[0]


def read_window(bus, pid, title, window_id):
    window = select_window(bus, pid, title)
    roles, state = bus.roles, bus.states
    button = roles.BUTTON if hasattr(roles, "BUTTON") else roles.PUSH_BUTTON
    labels = {
        button: "button", roles.TOGGLE_BUTTON: "toggle_button", roles.CHECK_BOX: "check_box",
        roles.RADIO_BUTTON: "radio_button", roles.MENU_ITEM: "menu_item", roles.PAGE_TAB: "tab",
        roles.LINK: "link", roles.CHECK_MENU_ITEM: "menu_item", roles.RADIO_MENU_ITEM: "menu_item",
    }
    for native, public in (("PUSH_BUTTON_MENU", "menu_button"), ("SWITCH", "switch")):
        if hasattr(roles, native):
            labels[getattr(roles, native)] = public
    # These may expose their current value as Name or via descendants. Never query either.
    unlabeled = {
        roles.ENTRY: "entry", roles.COMBO_BOX: "combo_box", roles.SPIN_BUTTON: "spin_button",
        roles.SLIDER: "slider",
    }
    excluded = {
        roles.APPLICATION, roles.WINDOW, roles.FRAME, roles.DIALOG, roles.INTERNAL_FRAME,
        roles.INPUT_METHOD_WINDOW, roles.PASSWORD_TEXT, roles.TERMINAL, roles.TEXT, roles.EDITBAR,
        roles.AUTOCOMPLETE, roles.EMBEDDED, roles.LIST_BOX, roles.LIST_ITEM, roles.TREE_ITEM,
    }
    seen = {window}
    controls = []
    truncated = False

    def walk(parent, depth):
        nonlocal truncated
        count = bus.count(parent)
        if depth >= MAX_DEPTH:
            truncated |= count > 0
            return
        truncated |= count > MAX_CHILDREN
        for index in range(min(count, MAX_CHILDREN)):
            if len(seen) >= MAX_VISITED or len(controls) >= MAX_CONTROLS:
                truncated = True
                return
            node = bus.child(parent, index)
            if node[0] != window[0] or node[1] == NULL_PATH or node in seen:
                continue
            seen.add(node)
            role = bus.role(node)
            if role in excluded:
                continue
            bits = bus.state(node)
            if (not has_state(bits, state.SHOWING) or not has_state(bits, state.VISIBLE) or
                    any(has_state(bits, flag) for flag in (state.EDITABLE, state.DEFUNCT, state.STALE))):
                continue
            control_id = sha256(f"{window_id}:{node[0]}:{node[1]}".encode()).hexdigest()[:24]
            if role in unlabeled:
                controls.append({"id": control_id, "role": unlabeled[role]})
                continue
            if role in labels and not bus.editable(node):
                label = "".join(char for char in bus.name(node)[:96] if char.isprintable())
                controls.append({"id": control_id, "role": labels[role], "label": label})
            if not has_state(bits, state.MANAGES_DESCENDANTS) and role not in labels:
                walk(node, depth + 1)

    walk(window, 0)
    if select_window(bus, pid, title) != window:
        raise WindowUnavailable()
    return {"controls": controls, "truncated": truncated}


def main():
    try:
        request = json.loads(sys.stdin.buffer.read(8193))
        deadline = time.monotonic() + 0.9
        bus = AtspiBus(deadline)
        result = read_window(bus, request["pid"], request["title"], request["windowId"])
    except (AtspiUnavailable, ImportError, ValueError):
        result = {"error": "controls_unsupported"}
    except TimeoutError:
        result = {"error": "controls_timeout"}
    except WindowUnavailable:
        result = {"error": "controls_not_shared"}
    except Exception:
        result = {"error": "controls_unsupported"}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
