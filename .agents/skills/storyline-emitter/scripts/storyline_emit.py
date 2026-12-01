#!/usr/bin/env python3
"""Append validated Skeleton operations for a live Progressive Storyline run."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, TextIO

try:
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None


SCHEMA_VERSION = 4
ID_PATTERN = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
TIMESTAMP_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
STATUSES = ("planned", "in_progress", "claimed_done", "blocked", "abandoned")
STRUCTURAL = {"declare_slot", "split_slot", "merge_slots", "retire_slot"}
MIN_SLOTS = 3
MAX_SLOTS = 5


class EmitError(ValueError):
    """A user-correctable emitter validation error."""


def resolve_log_path() -> Path:
    configured = os.environ.get("STORYLINE_EMIT_LOG")
    return Path(configured).expanduser().resolve() if configured else Path.cwd() / "run" / "storyline-emits.jsonl"


def clean_text(value: str, label: str, limit: int) -> str:
    cleaned = " ".join(value.split())
    if not cleaned:
        raise EmitError(f"{label} must not be empty")
    if len(cleaned) > limit:
        raise EmitError(f"{label} must be at most {limit} characters")
    return cleaned


def validate_id(value: str, label: str) -> str:
    if not ID_PATTERN.fullmatch(value):
        raise EmitError(f"{label} must be lowercase kebab-case: {value!r}")
    return value


def parse_timestamp(value: Any, label: str) -> datetime:
    if not isinstance(value, str) or not TIMESTAMP_PATTERN.fullmatch(value):
        raise EmitError(f"{label} must be a UTC timestamp with millisecond precision")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError as error:
        raise EmitError(f"invalid {label}: {value!r}") from error


def next_timestamp(events: list[dict[str, Any]]) -> str:
    candidate = datetime.now(timezone.utc)
    if events:
        candidate = max(candidate, parse_timestamp(events[-1]["timestamp"], "previous timestamp") + timedelta(milliseconds=1))
    return candidate.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_events(handle: TextIO) -> list[dict[str, Any]]:
    handle.seek(0)
    events: list[dict[str, Any]] = []
    for line_number, raw_line in enumerate(handle, start=1):
        if not raw_line.strip():
            raise EmitError(f"blank line in event log at line {line_number}")
        try:
            event = json.loads(raw_line)
        except json.JSONDecodeError as error:
            raise EmitError(f"invalid JSON on log line {line_number}: {error}") from error
        if not isinstance(event, dict):
            raise EmitError(f"log line {line_number} is not a JSON object")
        events.append(event)
    return events


def parse_json_array(value: str, label: str) -> list[dict[str, Any]]:
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as error:
        raise EmitError(f"{label} must be valid JSON: {error}") from error
    if not isinstance(parsed, list) or not all(isinstance(item, dict) for item in parsed):
        raise EmitError(f"{label} must be a JSON array of objects")
    return parsed


def validate_stub(value: dict[str, Any]) -> dict[str, str]:
    if set(value) != {"slot_id", "label", "purpose"}:
        raise EmitError("slot objects require exactly slot_id, label, and purpose")
    slot_id = validate_id(str(value["slot_id"]), "slot ID")
    label = clean_text(str(value["label"]), f"{slot_id} label", 80)
    if len(re.findall(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*", label)) > 8:
        raise EmitError(f"{slot_id} label must contain at most 8 words")
    purpose = clean_text(str(value["purpose"]), f"{slot_id} purpose", 140)
    return {"slot_id": slot_id, "label": label, "purpose": purpose}


def validate_operation(operation: dict[str, Any], slots: list[dict[str, Any]]) -> list[dict[str, Any]]:
    op = operation.get("op")
    by_id = {slot["slot_id"]: slot for slot in slots}
    if op == "initialize_skeleton":
        if slots:
            raise EmitError("Skeleton has already been initialized")
        proposed = [validate_stub(item) for item in operation.get("slots", [])]
        if not MIN_SLOTS <= len(proposed) <= MAX_SLOTS:
            raise EmitError(f"initial Skeleton requires {MIN_SLOTS}-{MAX_SLOTS} slots")
        require_unique(proposed)
        clean_text(str(operation.get("reason", "")), "reason", 140)
        return [{**slot, "status": "planned"} for slot in proposed]
    if not slots:
        raise EmitError("initialize the Skeleton before applying another operation")
    if op == "declare_slot":
        stub = validate_stub({key: operation.get(key) for key in ("slot_id", "label", "purpose")})
        clean_text(str(operation.get("reason", "")), "reason", 140)
        if stub["slot_id"] in by_id:
            raise EmitError(f"slot already exists: {stub['slot_id']}")
        after = operation.get("after")
        if after is not None and after not in by_id:
            raise EmitError(f"after slot does not exist: {after}")
        index = len(slots) if after is None else next(i for i, slot in enumerate(slots) if slot["slot_id"] == after) + 1
        result = [*slots]
        result.insert(index, {**stub, "status": "planned"})
    elif op == "rename_slot":
        slot_id = validate_id(str(operation.get("slot_id", "")), "slot ID")
        if slot_id not in by_id:
            raise EmitError(f"slot does not exist: {slot_id}")
        if "label" not in operation and "purpose" not in operation:
            raise EmitError("rename_slot must change label or purpose")
        clean_text(str(operation.get("reason", "")), "reason", 140)
        replacement = {**validate_stub({
            "slot_id": slot_id,
            "label": operation.get("label", by_id[slot_id]["label"]),
            "purpose": operation.get("purpose", by_id[slot_id]["purpose"]),
        }), "status": by_id[slot_id]["status"]}
        result = [replacement if slot["slot_id"] == slot_id else slot for slot in slots]
    elif op == "split_slot":
        slot_id = validate_id(str(operation.get("slot_id", "")), "slot ID")
        if slot_id not in by_id:
            raise EmitError(f"slot does not exist: {slot_id}")
        into = [validate_stub(item) for item in operation.get("into", [])]
        if len(into) < 2:
            raise EmitError("split_slot requires at least two target slots")
        require_unique(into)
        clean_text(str(operation.get("reason", "")), "reason", 140)
        index = next(i for i, slot in enumerate(slots) if slot["slot_id"] == slot_id)
        result = [
            *slots[:index],
            *[{**slot, "status": "planned"} for slot in into],
            *slots[index + 1 :],
        ]
    elif op == "merge_slots":
        slot_ids = operation.get("slot_ids", [])
        if not isinstance(slot_ids, list) or len(set(slot_ids)) < 2:
            raise EmitError("merge_slots requires at least two distinct source slots")
        if any(slot_id not in by_id for slot_id in slot_ids):
            raise EmitError("merge_slots references an unknown source slot")
        into = validate_stub(operation.get("into", {}))
        clean_text(str(operation.get("reason", "")), "reason", 140)
        index = min(i for i, slot in enumerate(slots) if slot["slot_id"] in slot_ids)
        result = [slot for slot in slots if slot["slot_id"] not in slot_ids]
        result.insert(index, {**into, "status": "planned"})
    elif op == "reorder_slots":
        order = operation.get("order", [])
        if not isinstance(order, list) or set(order) != set(by_id) or len(order) != len(by_id):
            raise EmitError("reorder_slots order must contain every live slot exactly once")
        clean_text(str(operation.get("reason", "")), "reason", 140)
        result = [by_id[slot_id] for slot_id in order]
    elif op == "retire_slot":
        slot_id = validate_id(str(operation.get("slot_id", "")), "slot ID")
        if slot_id not in by_id:
            raise EmitError(f"slot does not exist: {slot_id}")
        clean_text(str(operation.get("reason", "")), "reason", 140)
        result = [slot for slot in slots if slot["slot_id"] != slot_id]
    elif op == "mark_slot":
        slot_id = validate_id(str(operation.get("slot_id", "")), "slot ID")
        if slot_id not in by_id:
            raise EmitError(f"slot does not exist: {slot_id}")
        if operation.get("status") not in STATUSES:
            raise EmitError("invalid slot status")
        if "note" in operation:
            clean_text(str(operation["note"]), "note", 200)
        result = [
            {**slot, "status": operation["status"]}
            if slot["slot_id"] == slot_id else slot
            for slot in slots
        ]
    else:
        raise EmitError(f"unknown Skeleton operation: {op!r}")
    if not MIN_SLOTS <= len(result) <= MAX_SLOTS:
        raise EmitError(f"Skeleton must retain {MIN_SLOTS}-{MAX_SLOTS} live slots")
    return result


def require_unique(slots: list[dict[str, Any]]) -> None:
    ids = [slot["slot_id"] for slot in slots]
    if len(ids) != len(set(ids)):
        raise EmitError("slot IDs must be unique")


def analyze(events: list[dict[str, Any]]) -> dict[str, Any]:
    slots: list[dict[str, Any]] = []
    previous: datetime | None = None
    structural_times: list[datetime] = []
    for index, event in enumerate(events, start=1):
        if set(event) != {"schema_version", "event_id", "timestamp", "kind", "agent_id", "operation"}:
            raise EmitError(f"event {index} has invalid fields")
        if event["schema_version"] != SCHEMA_VERSION or event["kind"] != "skeleton_op" or event["agent_id"] != "main":
            raise EmitError(f"event {index} has invalid protocol fields")
        expected = f"emit-{index:04d}"
        if event["event_id"] != expected:
            raise EmitError(f"event {index} must have event_id {expected!r}")
        timestamp = parse_timestamp(event["timestamp"], f"event {index} timestamp")
        if previous is not None and timestamp <= previous:
            raise EmitError(f"timestamps must increase strictly at event {index}")
        previous = timestamp
        operation = event["operation"]
        if not isinstance(operation, dict):
            raise EmitError(f"event {index} operation must be an object")
        if "intents" in operation or "content" in operation or "body" in operation:
            raise EmitError(f"event {index} cannot contain intent or slot body content")
        if operation.get("op") in STRUCTURAL:
            structural_times.append(timestamp)
            if len(structural_times) > 12:
                raise EmitError("at most 12 structural changes are allowed per run")
            if sum(timestamp - moment <= timedelta(minutes=5) for moment in structural_times) > 3:
                raise EmitError("at most 3 structural changes are allowed per 5 minutes")
        slots = validate_operation(operation, slots)
    return {
        "event_count": len(events),
        "skeleton_revision": len(events),
        "slot_count": len(slots),
        "slot_ids": [slot["slot_id"] for slot in slots],
        "slot_statuses": {slot["slot_id"]: slot["status"] for slot in slots},
        "initialized": bool(slots),
    }


def operation_from_args(args: argparse.Namespace) -> dict[str, Any]:
    command = args.command.replace("-", "_")
    if command == "initialize":
        return {"op": "initialize_skeleton", "slots": [validate_stub(item) for item in parse_json_array(args.slots_json, "slots-json")], "reason": clean_text(args.reason, "reason", 140)}
    if command == "declare_slot":
        value = {"op": command, "slot_id": args.slot_id, "label": args.label, "purpose": args.purpose, "reason": args.reason}
        if args.after: value["after"] = args.after
        return value
    if command == "rename_slot":
        value = {"op": command, "slot_id": args.slot_id, "reason": args.reason}
        if args.label: value["label"] = args.label
        if args.purpose: value["purpose"] = args.purpose
        return value
    if command == "split_slot":
        return {"op": command, "slot_id": args.slot_id, "into": [validate_stub(item) for item in parse_json_array(args.into_json, "into-json")], "reason": args.reason}
    if command == "merge_slots":
        return {"op": command, "slot_ids": args.slot_ids, "into": validate_stub(parse_json_array(args.into_json, "into-json")[0]), "reason": args.reason}
    if command == "reorder_slots":
        return {"op": command, "order": args.order, "reason": args.reason}
    if command == "retire_slot":
        return {"op": command, "slot_id": args.slot_id, "reason": args.reason}
    value = {"op": "mark_slot", "slot_id": args.slot_id, "status": args.status}
    if args.note: value["note"] = args.note
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    initialize = commands.add_parser("initialize")
    initialize.add_argument("--slots-json", required=True)
    initialize.add_argument("--reason", required=True)
    declare = commands.add_parser("declare-slot")
    for argument in ("slot-id", "label", "purpose", "reason"):
        declare.add_argument(f"--{argument}", required=True)
    declare.add_argument("--after")
    rename = commands.add_parser("rename-slot")
    rename.add_argument("--slot-id", required=True)
    rename.add_argument("--label")
    rename.add_argument("--purpose")
    rename.add_argument("--reason", required=True)
    split = commands.add_parser("split-slot")
    split.add_argument("--slot-id", required=True)
    split.add_argument("--into-json", required=True)
    split.add_argument("--reason", required=True)
    merge = commands.add_parser("merge-slots")
    merge.add_argument("--slot-ids", nargs="+", required=True)
    merge.add_argument("--into-json", required=True, help="JSON array containing one target slot")
    merge.add_argument("--reason", required=True)
    reorder = commands.add_parser("reorder-slots")
    reorder.add_argument("--order", nargs="+", required=True)
    reorder.add_argument("--reason", required=True)
    retire = commands.add_parser("retire-slot")
    retire.add_argument("--slot-id", required=True)
    retire.add_argument("--reason", required=True)
    mark = commands.add_parser("mark-slot")
    mark.add_argument("--slot-id", required=True)
    mark.add_argument("--status", required=True, choices=STATUSES)
    mark.add_argument("--note")
    check = commands.add_parser("check")
    check.add_argument("--require-skeleton", action="store_true")
    check.add_argument("--require-terminal", action="store_true")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    log_path = resolve_log_path()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with log_path.open("a+", encoding="utf-8") as handle:
            if fcntl is not None:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            events = read_events(handle)
            state = analyze(events)
            if args.command == "check":
                if args.require_skeleton and not state["initialized"]:
                    raise EmitError("Skeleton has not been initialized")
                if args.require_terminal:
                    nonterminal = [
                        slot_id for slot_id, status in state["slot_statuses"].items()
                        if status in {"planned", "in_progress"}
                    ]
                    if nonterminal:
                        raise EmitError(
                            "Skeleton has non-terminal slots: " + ", ".join(nonterminal)
                        )
                print(json.dumps({"ok": True, **state}, sort_keys=True))
                return 0
            operation = operation_from_args(args)
            event = {
                "schema_version": SCHEMA_VERSION,
                "event_id": f"emit-{len(events) + 1:04d}",
                "timestamp": next_timestamp(events),
                "kind": "skeleton_op",
                "agent_id": "main",
                "operation": operation,
            }
            analyze([*events, event])
            handle.seek(0, os.SEEK_END)
            handle.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
            print(json.dumps(event, ensure_ascii=False, sort_keys=True))
            return 0
    except (EmitError, OSError) as error:
        print(f"storyline-emitter: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
