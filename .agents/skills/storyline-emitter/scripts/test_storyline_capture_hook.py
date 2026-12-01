#!/usr/bin/env python3
"""Self-contained tests for the repository Storyline capture hook client."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any


MODULE_PATH = Path(__file__).with_name("storyline_capture_hook.py")
sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location("storyline_capture_hook", MODULE_PATH)
assert SPEC and SPEC.loader
hook = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hook)


def post_tool_event(**updates: Any) -> dict[str, Any]:
    event: dict[str, Any] = {
        "session_id": "session-001",
        "turn_id": "turn-001",
        "transcript_path": "/not/forwarded/transcript.jsonl",
        "cwd": "/workspace",
        "hook_event_name": "PostToolUse",
        "model": "test-model",
        "permission_mode": "dontAsk",
        "tool_name": "apply_patch",
        "tool_use_id": "tool-001",
        "tool_input": {"command": "secret source text"},
        "tool_response": {"output": "secret command output"},
        "future_field": "not forwarded",
    }
    event.update(updates)
    return event


class MailboxSidecar:
    def __init__(
        self,
        mailbox: Path,
        *,
        ok: bool = True,
        mismatched_id: bool = False,
    ) -> None:
        self.mailbox = mailbox
        self.ok = ok
        self.mismatched_id = mismatched_id
        self.request: dict[str, Any] | None = None
        self.error: BaseException | None = None
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def __enter__(self) -> "MailboxSidecar":
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._thread.join(timeout=3)
        if self._thread.is_alive():
            raise AssertionError("mailbox test sidecar did not stop")
        if self.error is not None:
            raise self.error

    def _serve(self) -> None:
        try:
            requests = self.mailbox / "requests"
            deadline = time.monotonic() + 2
            request_path: Path | None = None
            while time.monotonic() < deadline:
                candidates = list(requests.glob("*.json")) if requests.exists() else []
                if candidates:
                    request_path = candidates[0]
                    break
                time.sleep(0.005)
            if request_path is None:
                raise AssertionError("hook did not publish a mailbox request")

            self.request = json.loads(request_path.read_text(encoding="utf-8"))
            request_id = self.request["request_id"]
            acknowledgement = {
                "schema_version": 1,
                "request_id": "0" * 32 if self.mismatched_id else request_id,
                "ok": self.ok,
                "captured_path_count": 2,
            }
            acks = self.mailbox / "acks"
            temporary = acks / f".{request_id}.tmp"
            final = acks / f"{request_id}.json"
            temporary.write_text(json.dumps(acknowledgement), encoding="utf-8")
            os.replace(temporary, final)
        except BaseException as error:  # surfaced by __exit__ in the test thread
            self.error = error


class StorylineCaptureHookTests(unittest.TestCase):
    def invoke(
        self,
        event_bytes: bytes,
        environment: dict[str, str],
    ) -> tuple[int, str, str]:
        stdout = io.StringIO()
        stderr = io.StringIO()
        code = hook.main(
            stdin=io.BytesIO(event_bytes),
            stdout=stdout,
            stderr=stderr,
            environ=environment,
        )
        return code, stdout.getvalue(), stderr.getvalue()

    @staticmethod
    def environment(mailbox: Path, *, token: str = "local-test-token") -> dict[str, str]:
        return {
            "STORYLINE_CAPTURE_MAILBOX": str(mailbox),
            "STORYLINE_CAPTURE_TOKEN": token,
            "STORYLINE_CAPTURE_TIMEOUT_MS": "1000",
        }

    def test_publishes_minimized_authenticated_request_and_waits_for_ack(self) -> None:
        event = post_tool_event()
        with tempfile.TemporaryDirectory() as directory:
            mailbox = Path(directory) / "run" / "capture-mailbox"
            mailbox.mkdir(parents=True)
            before_invoke_ms = time.time_ns() // 1_000_000
            with MailboxSidecar(mailbox) as sidecar:
                code, output, error = self.invoke(
                    json.dumps(event).encode("utf-8"), self.environment(mailbox)
                )
            after_invoke_ms = time.time_ns() // 1_000_000

            self.assertEqual((code, output, error), (0, "", ""))
            assert sidecar.request is not None
            request = sidecar.request
            self.assertEqual(request["schema_version"], 1)
            self.assertEqual(request["kind"], "post_tool_use")
            self.assertEqual(request["token"], "local-test-token")
            self.assertRegex(request["request_id"], r"^[0-9a-f]{32}$")
            self.assertEqual(request["hook_pid"], os.getpid())
            self.assertIsInstance(request["deadline_unix_ms"], int)
            self.assertGreaterEqual(request["deadline_unix_ms"], before_invoke_ms + 1_000)
            self.assertLessEqual(request["deadline_unix_ms"], after_invoke_ms + 1_000)
            self.assertEqual(
                set(request["event"]),
                {
                    "session_id",
                    "turn_id",
                    "cwd",
                    "hook_event_name",
                    "model",
                    "permission_mode",
                    "tool_name",
                    "tool_use_id",
                },
            )
            self.assertNotIn("tool_input", request["event"])
            self.assertNotIn("tool_response", request["event"])
            self.assertNotIn("transcript_path", request["event"])
            self.assertEqual(list((mailbox / "requests").iterdir()), [])
            self.assertEqual(list((mailbox / "acks").iterdir()), [])

    def test_only_forwards_present_string_identifier_fields(self) -> None:
        event = post_tool_event(model=None, permission_mode={"unexpected": True})
        with tempfile.TemporaryDirectory() as directory:
            mailbox = Path(directory) / "mailbox"
            mailbox.mkdir()
            with MailboxSidecar(mailbox) as sidecar:
                code, output, error = self.invoke(
                    json.dumps(event).encode("utf-8"), self.environment(mailbox)
                )

        self.assertEqual((code, output, error), (0, "", ""))
        assert sidecar.request is not None
        self.assertNotIn("model", sidecar.request["event"])
        self.assertNotIn("permission_mode", sidecar.request["event"])

    def test_rejects_multiple_json_objects_but_fails_open(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            mailbox = Path(directory)
            first = json.dumps(post_tool_event()).encode("utf-8")
            second = json.dumps(post_tool_event(tool_use_id="tool-002")).encode("utf-8")
            code, output, error = self.invoke(
                first + b"\n" + second,
                self.environment(mailbox),
            )
        self.assertEqual((code, output), (0, ""))
        self.assertEqual(error, "storyline-capture-hook: skipped: invalid PostToolUse payload\n")

    def test_missing_configuration_fails_open_without_disclosing_secret(self) -> None:
        secret = "do-not-print-this-token"
        code, output, error = self.invoke(
            json.dumps(post_tool_event()).encode("utf-8"),
            {"STORYLINE_CAPTURE_TOKEN": secret},
        )
        self.assertEqual((code, output), (0, ""))
        self.assertIn("invalid mailbox configuration", error)
        self.assertNotIn(secret, error)

    def test_relative_and_symlink_mailboxes_are_rejected(self) -> None:
        event = json.dumps(post_tool_event()).encode("utf-8")
        code, output, error = self.invoke(event, self.environment(Path("relative-mailbox")))
        self.assertEqual((code, output), (0, ""))
        self.assertIn("must be absolute", error)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "target"
            target.mkdir()
            link = root / "mailbox"
            link.symlink_to(target, target_is_directory=True)
            code, output, error = self.invoke(event, self.environment(link))
        self.assertEqual((code, output), (0, ""))
        self.assertIn("invalid mailbox configuration", error)

    def test_symlink_child_directory_is_rejected_without_external_write(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            mailbox = root / "mailbox"
            outside = root / "outside"
            mailbox.mkdir()
            outside.mkdir()
            (mailbox / "requests").symlink_to(outside, target_is_directory=True)
            code, output, error = self.invoke(
                json.dumps(post_tool_event()).encode("utf-8"), self.environment(mailbox)
            )
            self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual((code, output), (0, ""))
        self.assertIn("unsafe capture mailbox path", error)

    def test_timeout_is_bounded_and_cleans_up_request(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            mailbox = Path(directory)
            environment = self.environment(mailbox)
            environment["STORYLINE_CAPTURE_TIMEOUT_MS"] = "50"
            started = time.monotonic()
            code, output, error = self.invoke(
                json.dumps(post_tool_event()).encode("utf-8"), environment
            )
            elapsed = time.monotonic() - started
            self.assertEqual(list((mailbox / "requests").iterdir()), [])
        self.assertEqual((code, output), (0, ""))
        self.assertIn("timed out", error)
        self.assertLess(elapsed, 0.5)

    def test_rejected_and_mismatched_acknowledgements_fail_open(self) -> None:
        event = json.dumps(post_tool_event()).encode("utf-8")
        for sidecar_options, expected in (
            ({"ok": False}, "sidecar rejected"),
            ({"mismatched_id": True}, "mismatched"),
        ):
            with self.subTest(sidecar_options=sidecar_options):
                with tempfile.TemporaryDirectory() as directory:
                    mailbox = Path(directory)
                    with MailboxSidecar(mailbox, **sidecar_options):
                        code, output, error = self.invoke(event, self.environment(mailbox))
                self.assertEqual((code, output), (0, ""))
                self.assertIn(expected, error)

    def test_timeout_is_defaulted_and_bounded_by_configuration(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            environment = {
                "STORYLINE_CAPTURE_MAILBOX": directory,
                "STORYLINE_CAPTURE_TOKEN": "local-test-token",
            }
            self.assertEqual(hook.read_config(environment).timeout_seconds, 5.0)
            environment["STORYLINE_CAPTURE_TIMEOUT_MS"] = "30001"
            with self.assertRaises(hook.HookClientError):
                hook.read_config(environment)


if __name__ == "__main__":
    unittest.main()
