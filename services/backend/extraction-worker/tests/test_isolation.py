"""Verify extraction_worker has zero Supabase, database, or network dependencies."""

import ast
import unittest
from pathlib import Path

FORBIDDEN_MODULES = frozenset({
    "supabase",
    "postgrest",
    "psycopg",
    "psycopg2",
    "asyncpg",
    "requests",
    "httpx",
    "aiohttp",
    "urllib",
    "urllib3",
    "socket",
})

FORBIDDEN_ENV_PREFIXES = ("SUPABASE_", "DATABASE_URL", "RESEND_", "TELEGRAM_")


class IsolationTests(unittest.TestCase):
    def test_no_forbidden_imports_or_env_access(self) -> None:
        pkg_dir = Path(__file__).resolve().parent.parent / "extraction_worker"
        py_files = list(pkg_dir.rglob("*.py"))
        self.assertGreater(len(py_files), 0)

        for py_file in py_files:
            source = py_file.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        self.assertNotIn(top, FORBIDDEN_MODULES, f"Forbidden import {top} in {py_file.name}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    top = node.module.split(".")[0]
                    self.assertNotIn(top, FORBIDDEN_MODULES, f"Forbidden import {top} in {py_file.name}")

            for prefix in FORBIDDEN_ENV_PREFIXES:
                self.assertNotIn(prefix, source, f"Forbidden env prefix {prefix} in {py_file.name}")


if __name__ == "__main__":
    unittest.main()
