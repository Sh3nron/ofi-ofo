"""AT-SPI privacy and window binding tests; no desktop session required."""

from pathlib import Path
import subprocess
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "companion"))
from desktop import _read_controls, validate_command
from desktop_controls import ROOT, WindowUnavailable, read_window


def names(text):
    return SimpleNamespace(**{name: index for index, name in enumerate(text.split(), 1)})


class RecordingBus:
    roles = names(
        "BUTTON TOGGLE_BUTTON CHECK_BOX RADIO_BUTTON MENU_ITEM PAGE_TAB LINK CHECK_MENU_ITEM RADIO_MENU_ITEM "
        "ENTRY COMBO_BOX SPIN_BUTTON SLIDER APPLICATION WINDOW FRAME DIALOG INTERNAL_FRAME INPUT_METHOD_WINDOW "
        "PASSWORD_TEXT TERMINAL TEXT EDITBAR AUTOCOMPLETE EMBEDDED LIST_BOX LIST_ITEM TREE_ITEM PANEL"
    )
    states = names("ACTIVE SHOWING VISIBLE EDITABLE DEFUNCT STALE MANAGES_DESCENDANTS")

    def __init__(self):
        def state(*flags):
            return sum(1 << getattr(self.states, flag) for flag in flags)

        def selected(path):
            return ":1.1", "/" + path

        self.other_app = (":1.2", "/foreign_app")
        self.other_window = (":1.2", "/foreign_window")
        self.foreground = selected("selected")
        self.other_same_app = selected("unshared")
        visible = state("SHOWING", "VISIBLE")
        self.nodes = {
            ROOT: (0, 0, "", [selected("app"), self.other_app]),
            selected("app"): (self.roles.APPLICATION, 0, "", [self.foreground, self.other_same_app]),
            self.foreground: (self.roles.FRAME, visible | state("ACTIVE"), "Selected", [
                selected("button"), selected("password"), selected("editor"), selected("combo"),
                selected("masked_button"), self.other_window, self.other_same_app,
            ]),
            self.other_same_app: (self.roles.FRAME, visible, "Unshared title", [selected("unshared_button")]),
            selected("unshared_button"): (self.roles.BUTTON, visible, "Unshared content", []),
            selected("button"): (self.roles.BUTTON, visible, "Apply", []),
            selected("password"): (self.roles.PASSWORD_TEXT, visible, "Password value", [selected("secret")]),
            selected("editor"): (self.roles.PANEL, visible | state("EDITABLE"), "Editable value", [selected("secret")]),
            selected("combo"): (self.roles.COMBO_BOX, visible, "Selected value", [selected("secret")]),
            selected("masked_button"): (self.roles.BUTTON, visible, "Editable name", [selected("secret")]),
            selected("secret"): (self.roles.BUTTON, visible, "Hidden value", []),
        }
        self.name_reads = []
        self.child_reads = []

    def count(self, node):
        return len(self.nodes[node][3])

    def child(self, node, index):
        self.child_reads.append(node[1])
        return self.nodes[node][3][index]

    def pid(self, node):
        return 1 if node[0] == ":1.1" else 2

    def role(self, node):
        return self.nodes[node][0]

    def state(self, node):
        return self.nodes[node][1]

    def name(self, node):
        self.name_reads.append(node[1])
        return self.nodes[node][2]

    def editable(self, node):
        return node[1] == "/masked_button"


class ControlsTests(unittest.TestCase):
    def test_private_values_and_unshared_trees_are_never_read(self):
        bus = RecordingBus()
        result = read_window(bus, 1, "Selected", "a" * 24)
        self.assertEqual(result, read_window(bus, 1, "Selected", "a" * 24))
        self.assertEqual([(c["role"], c.get("label")) for c in result["controls"]],
                         [("button", "Apply"), ("combo_box", None)])
        self.assertEqual(set(bus.name_reads), {"/selected", "/button"})
        self.assertTrue(set(bus.child_reads).isdisjoint({
            "/password", "/editor", "/combo", "/masked_button", "/unshared", "/foreign_app", "/foreign_window",
        }))
        self.assertFalse(result["truncated"])

    def test_ambiguous_and_missing_window_fail_without_reading_contents(self):
        bus = RecordingBus()
        frame, bits, title, children = bus.nodes[bus.other_same_app]
        bus.nodes[bus.other_same_app] = frame, bits | (1 << bus.states.ACTIVE), title, children
        with self.assertRaises(WindowUnavailable):
            read_window(bus, 1, "Selected", "a" * 24)
        with self.assertRaises(WindowUnavailable):
            read_window(bus, 999, "Selected", "a" * 24)
        self.assertEqual(bus.name_reads, [])

    def test_local_opt_in_focus_unsupported_and_timeout(self):
        selected = (1, 123, "Application", "Selected")
        backend = SimpleNamespace(controls_window=lambda: selected)
        deadline = time.monotonic() + 4
        validate_command({"action": "read_controls"}, "view")
        with patch("desktop.sys.platform", "win32"):
            self.assertEqual(_read_controls(backend, selected, "a" * 24, deadline),
                             {"error": "controls_unsupported"})
        with patch("desktop.sys.platform", "linux"):
            self.assertEqual(_read_controls(backend, None, "a" * 24, deadline),
                             {"error": "controls_not_shared"})
            with patch("desktop.subprocess.run", side_effect=subprocess.TimeoutExpired("reader", 1)):
                self.assertEqual(_read_controls(backend, selected, "a" * 24, deadline),
                                 {"error": "controls_timeout"})
            with patch("desktop.subprocess.run") as runner:
                runner.return_value = SimpleNamespace(stdout='{"error":"controls_unsupported"}')
                self.assertEqual(_read_controls(backend, selected, "a" * 24, deadline),
                                 {"error": "controls_unsupported"})
            different = (*selected[:3], "Another title")
            with patch("desktop.subprocess.run") as runner:
                self.assertEqual(_read_controls(backend, different, "a" * 24, deadline),
                                 {"error": "controls_not_shared"})
                runner.assert_not_called()


if __name__ == "__main__":
    unittest.main()
