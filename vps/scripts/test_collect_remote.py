"""Offline regression checks using synthetic credentials only.

Run from the repository root: python3 -B -m unittest discover -s vps/scripts -p 'test_*.py'
"""
import importlib.util
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "collect_remote", pathlib.Path(__file__).with_name("collect-remote.py"))
collector = importlib.util.module_from_spec(spec)
# Importing helpers must not start an inventory or contact the metadata endpoint.
with patch("subprocess.run", side_effect=AssertionError("Unexpected command during import")), \
        patch("urllib.request.urlopen", side_effect=AssertionError("Unexpected network during import")):
    spec.loader.exec_module(collector)


class RedactionTests(unittest.TestCase):
    def test_sensitive_headers_and_assignments_do_not_keep_padding_prefix(self):
        sentinel = "SYNTHETIC_REVIEW_CREDENTIAL"
        cases = [
            f'header_up Authorization "Basic {sentinel}=="',
            f'header_up Authorization "Bearer {sentinel}="',
            f'Authorization: Bearer {sentinel}',
            f'Environment=SHEET_TEAM_KEY={sentinel}==',
            f'API_KEY={sentinel}=suffix',
            f'password {sentinel}=suffix',
            f'{{"token": "{sentinel}=="}}',
        ]
        for source in cases:
            with self.subTest(source=source.split(" ", 1)[0]):
                self.assertNotIn(sentinel, collector.redact(source))

    def test_caddy_auth_blocks_remove_username_and_hash_keep_next_directive(self):
        for directive in ["basic_auth", "basicauth"]:
            source = (
                "example.invalid {\n"
                f"    {directive} {{\n"
                "        SYNTHETIC_USER $2a$14$SYNTHETIC_HASH\n"
                "    }\n"
                "    reverse_proxy 127.0.0.1:7101\n"
                "}\n"
            )
            result = collector.redact(source)
            with self.subTest(directive=directive):
                self.assertNotIn("SYNTHETIC_USER", result)
                self.assertNotIn("SYNTHETIC_HASH", result)
                self.assertIn("reverse_proxy 127.0.0.1:7101", result)

    def test_inline_and_unclosed_auth_blocks_do_not_expose_entries(self):
        for source in [
            "basic_auth { SYNTHETIC_USER SYNTHETIC_HASH }\nencode gzip",
            "basic_auth\n{\nSYNTHETIC_USER SYNTHETIC_HASH\n}\nencode gzip",
            "basic_auth {\nSYNTHETIC_USER SYNTHETIC_HASH",
        ]:
            result = collector.redact(source)
            self.assertNotIn("SYNTHETIC_USER", result)
            self.assertNotIn("SYNTHETIC_HASH", result)
        self.assertIn("encode gzip", collector.redact(
            "basic_auth { SYNTHETIC_USER SYNTHETIC_HASH }\nencode gzip"))

    def test_url_userinfo_is_removed(self):
        result = collector.redact("upstream https://SYNTHETIC_USER:SYNTHETIC_PASSWORD@example.invalid")
        self.assertNotIn("SYNTHETIC_USER", result)
        self.assertNotIn("SYNTHETIC_PASSWORD", result)
        self.assertIn("example.invalid", result)

    def test_command_output_and_file_content_use_redaction(self):
        sentinel = "SYNTHETIC_OUTPUT_CREDENTIAL"
        result = subprocess.CompletedProcess([], 0,
                                             stdout=f"Authorization: Bearer {sentinel}==",
                                             stderr=f"API_KEY={sentinel}")
        with patch.object(collector.subprocess, "run", return_value=result):
            self.assertNotIn(sentinel, str(collector.run("synthetic-command")))
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "example.caddy")
            path.write_text(f"basic_auth {{\nuser {sentinel}\n}}\nencode gzip\n")
            result = collector.read(path)
            self.assertNotIn(sentinel, str(result))
            self.assertIn("encode gzip", result["content"])

    def test_nonsecret_configuration_survives(self):
        source = "SHEET_CLOUD_PORT=7101\nreverse_proxy 127.0.0.1:7101\nencode gzip zstd"
        self.assertEqual(source, collector.redact(source))


if __name__ == "__main__":
    unittest.main()
