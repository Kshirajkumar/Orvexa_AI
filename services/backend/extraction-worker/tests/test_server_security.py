import tempfile
import unittest
from pathlib import Path

from extraction_worker import server


class _Handler:
    def __init__(self, token: str = "") -> None:
        self.headers = {"X-ORVEXA-Worker-Token": token}


class WorkerServerSecurityTests(unittest.TestCase):
    def test_worker_token_is_required_and_compared_safely(self) -> None:
        original_token = server._WORKER_TOKEN
        try:
            server._WORKER_TOKEN = "secret-token"
            self.assertTrue(server._is_authorized(_Handler("secret-token")))
            self.assertFalse(server._is_authorized(_Handler("wrong-token")))
            self.assertFalse(server._is_authorized(_Handler("sécret-token")))
            server._WORKER_TOKEN = ""
            self.assertFalse(server._is_authorized(_Handler("secret-token")))
        finally:
            server._WORKER_TOKEN = original_token

    def test_input_paths_must_be_existing_files_under_the_private_root(self) -> None:
        original_root = server._ALLOWED_ROOT
        try:
            with tempfile.TemporaryDirectory() as allowed_dir, tempfile.TemporaryDirectory() as outside_dir:
                root = Path(allowed_dir).resolve()
                allowed_file = root / "input.json"
                allowed_file.write_text("{}", encoding="utf-8")
                outside_file = Path(outside_dir) / "input.json"
                outside_file.write_text("{}", encoding="utf-8")

                server._ALLOWED_ROOT = root
                self.assertTrue(server._is_allowed_input_path(str(allowed_file)))
                self.assertFalse(server._is_allowed_input_path(str(outside_file)))
                self.assertFalse(server._is_allowed_input_path(str(root / "missing.json")))
            server._ALLOWED_ROOT = None
            self.assertFalse(server._is_allowed_input_path(str(allowed_file)))
        finally:
            server._ALLOWED_ROOT = original_root

    def test_content_length_rejects_malformed_and_oversized_values(self) -> None:
        self.assertEqual(server._validated_content_length("128"), 128)
        self.assertIsNone(server._validated_content_length(None))
        self.assertIsNone(server._validated_content_length("not-a-number"))
        self.assertIsNone(server._validated_content_length("0"))
        self.assertIsNone(server._validated_content_length(str(server.MAX_REQUEST_BYTES + 1)))


if __name__ == "__main__":
    unittest.main()
