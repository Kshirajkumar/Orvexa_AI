import unittest
from types import SimpleNamespace
from unittest.mock import patch

from extraction_worker import core_bridge


class CoreBridgeFallbackTests(unittest.TestCase):
    def test_control_flow_exceptions_are_not_swallowed_by_rust_fallback(self) -> None:
        original_has_rust = core_bridge.HAS_RUST_CORE
        original_rs = core_bridge._rs
        try:
            core_bridge.HAS_RUST_CORE = True
            core_bridge._rs = SimpleNamespace(
                is_garbled_text=lambda _text: (_ for _ in ()).throw(KeyboardInterrupt())
            )
            with self.assertRaises(KeyboardInterrupt):
                core_bridge.is_garbled_text("sample")
        finally:
            core_bridge.HAS_RUST_CORE = original_has_rust
            core_bridge._rs = original_rs

    def test_runtime_rust_failure_uses_and_logs_python_fallback(self) -> None:
        original_has_rust = core_bridge.HAS_RUST_CORE
        original_rs = core_bridge._rs
        try:
            core_bridge.HAS_RUST_CORE = True
            core_bridge._rs = SimpleNamespace(
                is_garbled_text=lambda _text: (_ for _ in ()).throw(RuntimeError("native failure"))
            )
            with patch.object(core_bridge, "_py_is_garbled", return_value=True) as fallback:
                with self.assertLogs(core_bridge._LOGGER, level="WARNING"):
                    self.assertTrue(core_bridge.is_garbled_text("sample"))
                fallback.assert_called_once_with("sample")
        finally:
            core_bridge.HAS_RUST_CORE = original_has_rust
            core_bridge._rs = original_rs


if __name__ == "__main__":
    unittest.main()
