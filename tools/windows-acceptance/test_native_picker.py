import unittest
from types import SimpleNamespace
from native_picker import _field, drive_folder, poll_ui_condition


def field(accessible_id, enabled=True, visible=True):
    return SimpleNamespace(element_info=SimpleNamespace(automation_id=accessible_id),
                           is_visible=lambda: visible, is_enabled=lambda: enabled)


class PickerSelectionTests(unittest.TestCase):
    def dialog(self, *entries):
        return SimpleNamespace(descendants=lambda control_type: entries)

    def test_selects_folder_edit_and_never_the_search_box(self):
        for name in ("1148", "1152"):
            with self.subTest(name=name):
                current = field(name)
                self.assertIs(_field(self.dialog(field("SearchEditBox"), current)), current)
        self.assertIsNone(_field(self.dialog(field("SearchEditBox"), field("1148", visible=False),
                                            field("1152", enabled=False))))

    def test_refuses_ambiguous_folder_controls(self):
        with self.assertRaisesRegex(AssertionError, "ambiguous"):
            _field(self.dialog(field("1148"), field("1152")))

    def test_wrong_owner_does_not_receive_input(self):
        other = SimpleNamespace(element_info=SimpleNamespace(process_id=12, class_name="#32770"))
        with self.assertRaisesRegex(AssertionError, "outside"):
            drive_folder(other, 13, None)

    def test_detached_uia_node_retried_only_for_known_wrapper(self):
        def find_wrapper():
            raise KeyError(None)
        def normal():
            raise KeyError(None)
        with self.assertRaises(KeyError):
            poll_ui_condition(find_wrapper)
        import types
        fields = {"__name__": "pywinauto.controls.uiawrapper"}
        self.assertIsNone(poll_ui_condition(types.FunctionType(find_wrapper.__code__, fields)))
        with self.assertRaises(KeyError):
            poll_ui_condition(types.FunctionType(normal.__code__, fields))
        self.assertEqual(poll_ui_condition(lambda: 42), 42)

    def test_requeries_only_the_element_not_available_hresult(self):
        import native_picker
        from unittest.mock import patch

        class TestError(Exception):
            def __init__(self, hresult):
                self.hresult = hresult

        def missing():
            raise TestError(-2147220991)

        def denied():
            raise TestError(-2147024891)

        with patch.object(native_picker, "_COMError", TestError):
            self.assertIsNone(poll_ui_condition(missing))
            with self.assertRaises(TestError):
                poll_ui_condition(denied)
