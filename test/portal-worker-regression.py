from pathlib import Path
from runpy import run_path
from types import SimpleNamespace
import unittest

ROOT = Path(__file__).resolve().parent.parent
WORKER = run_path(str(ROOT / "src/portal_stream.py"))
PICKER = run_path(str(ROOT / "examples/floating-chat/pick_region.py"))


class Variant:
    def __init__(self, signature, value):
        self.value = value

    def unpack(self):
        return self.value


class ImmediatePortal:
    base = "/org/freedesktop/portal/desktop/request/1_10/"

    def __init__(self, test):
        self.test = test
        self.path = None
        self.callback = None
        self.response = None
        self.timed_out = None

    def signal_subscribe(self, sender, interface, signal, path, arg, flags, callback):
        self.path = path
        self.callback = callback
        return 1

    def signal_unsubscribe(self, _):
        self.path = None

    def call_sync(self, service, obj, interface, method, params, *_):
        self.test.assertEqual(service, "org.freedesktop.portal.Desktop")
        if method == "Get":
            self.test.assertEqual(interface, "org.freedesktop.DBus.Properties")
            self.test.assertEqual(params.unpack(), ("org.freedesktop.portal.ScreenCast", "version"))
            return Variant("(v)", (6,))
        actual = self.base + params.unpack()[-1]["handle_token"].unpack()
        if self.path == actual:
            self.response = (self.callback, actual)
        return Variant("(o)", (actual,))

    def timeout_add_seconds(self, _, callback):
        self.timed_out = callback
        return 1

    def run(self):
        if self.response is None:
            self.timed_out()
            return
        callback, path = self.response
        callback(None, None, path, None, "Response", Variant("(ua{sv})", (0, {"ok": True})))

    def quit(self):
        pass


class PortalWorkerTests(unittest.TestCase):
    def setUp(self):
        bus = ImmediatePortal(self)
        self.portal = WORKER["Portal"].__new__(WORKER["Portal"])
        self.portal.bus, self.portal.loop, self.portal.sender = bus, bus, "1_10"
        self.portal.GLib = SimpleNamespace(
            Variant=Variant, VariantType=SimpleNamespace(new=str),
            timeout_add_seconds=bus.timeout_add_seconds, source_remove=lambda _: None,
        )
        self.portal.Gio = SimpleNamespace(DBusSignalFlags=SimpleNamespace(NO_MATCH_RULE=0),
                                          DBusCallFlags=SimpleNamespace(NONE=0))

    def test_cold_portal_is_probed_via_properties(self):
        self.assertEqual(self.portal.get_property("version"), 6)

    def test_subscribe_before_a_fast_response(self):
        self.assertEqual(self.portal.call("CreateSession", "(a{sv})"), {"ok": True})

    def test_right_edge_stays_inside_fractionally_scaled_stream(self):
        selection = PICKER["scale_rect"]((1280, 100, 1280, 300), (2560, 1600), (1707, 1067))
        self.assertEqual(selection, (854, 67, 853, 200))


if __name__ == "__main__":
    unittest.main()
