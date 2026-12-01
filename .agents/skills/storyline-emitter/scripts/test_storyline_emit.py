#!/usr/bin/env python3
"""Self-contained tests for the repository Storyline Skeleton emitter."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name("storyline_emit.py")
sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location("storyline_emit", MODULE_PATH)
assert SPEC and SPEC.loader
emitter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(emitter)

SLOTS = json.dumps([
    {"slot_id": "source-review", "label": "Source review", "purpose": "Establish trustworthy inputs."},
    {"slot_id": "evidence", "label": "Decision evidence", "purpose": "Develop answer-relevant evidence."},
    {"slot_id": "delivery", "label": "Reviewable delivery", "purpose": "Package an inspectable result."},
])


class StorylineEmitterTests(unittest.TestCase):
    def invoke(self, root: Path, *args: str) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        log_path = root / "custom-run" / "emits.jsonl"
        with (
            patch.dict(os.environ, {"STORYLINE_EMIT_LOG": str(log_path)}),
            patch("sys.argv", ["storyline_emit.py", *args]),
            patch("sys.stdout", stdout),
            patch("sys.stderr", stderr),
        ):
            return emitter.main(), stdout.getvalue(), stderr.getvalue()

    def test_initialize_mark_and_check(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            code, _, error = self.invoke(root, "initialize", "--slots-json", SLOTS, "--reason", "Initial delivery structure")
            self.assertEqual((code, error), (0, ""))
            code, _, error = self.invoke(root, "mark-slot", "--slot-id", "evidence", "--status", "in_progress", "--note", "Exploring alternatives")
            self.assertEqual((code, error), (0, ""))
            code, output, error = self.invoke(root, "check", "--require-skeleton")
            self.assertEqual((code, error), (0, ""))
            self.assertEqual(json.loads(output)["slot_count"], 3)
            events = [json.loads(line) for line in (root / "custom-run" / "emits.jsonl").read_text().splitlines()]
            self.assertTrue(all(event["kind"] == "skeleton_op" for event in events))
            self.assertTrue(all("intents" not in event["operation"] for event in events))

    def test_rejects_body_content_and_invalid_slot_count(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            too_small = json.dumps([{"slot_id": "one", "label": "One", "purpose": "Only one."}])
            code, _, error = self.invoke(root, "initialize", "--slots-json", too_small, "--reason", "Too small")
            self.assertEqual(code, 2)
            self.assertIn("3-9", error)

    def test_claimed_done_is_status_only(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.invoke(root, "initialize", "--slots-json", SLOTS, "--reason", "Initial structure")
            code, _, error = self.invoke(root, "mark-slot", "--slot-id", "delivery", "--status", "claimed_done")
            self.assertEqual((code, error), (0, ""))
            event = json.loads((root / "custom-run" / "emits.jsonl").read_text().splitlines()[-1])
            self.assertEqual(set(event["operation"]), {"op", "slot_id", "status"})


if __name__ == "__main__":
    unittest.main()
