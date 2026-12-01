#!/usr/bin/env python3
"""Synchronously notify the run-local Storyline capture sidecar after a tool call."""

from __future__ import annotations

import json
import os
import secrets
import stat
import sys
import time
from pathlib import Path
from typing import BinaryIO, Mapping, NamedTuple, TextIO


SCHEMA_VERSION = 1
DEFAULT_TIMEOUT_MS = 5_000
MIN_TIMEOUT_MS = 50
MAX_TIMEOUT_MS = 30_000
POLL_INTERVAL_SECONDS = 0.01
MAX_STDIN_BYTES = 4 * 1024 * 1024
MAX_WIRE_BYTES = 16 * 1024
MAX_ACK_BYTES = 8 * 1024
MAX_TOKEN_LENGTH = 1_024
FORWARDED_EVENT_FIELDS = (
    "hook_event_name",
    "session_id",
    "turn_id",
    "cwd",
    "tool_name",
    "tool_use_id",
    "model",
    "permission_mode",
)


class HookClientError(RuntimeError):
    """A safely reportable fail-open hook error."""

    def __init__(self, diagnostic: str) -> None:
        super().__init__(diagnostic)
        self.diagnostic = diagnostic


class MailboxConfig(NamedTuple):
    mailbox: Path
    token: str
    timeout_seconds: float


def _required_environment(environ: Mapping[str, str], name: str) -> str:
    value = environ.get(name)
    if value is None or not value or value.strip() != value:
        raise HookClientError("skipped: invalid mailbox configuration")
    return value


def read_config(environ: Mapping[str, str]) -> MailboxConfig:
    mailbox_text = _required_environment(environ, "STORYLINE_CAPTURE_MAILBOX")
    token = _required_environment(environ, "STORYLINE_CAPTURE_TOKEN")
    timeout_text = environ.get("STORYLINE_CAPTURE_TIMEOUT_MS", str(DEFAULT_TIMEOUT_MS))
    mailbox = Path(mailbox_text)

    if not mailbox.is_absolute():
        raise HookClientError("skipped: capture mailbox must be absolute")
    try:
        mailbox_status = mailbox.lstat()
    except OSError as error:
        raise HookClientError("skipped: capture mailbox unavailable") from error
    if stat.S_ISLNK(mailbox_status.st_mode) or not stat.S_ISDIR(mailbox_status.st_mode):
        raise HookClientError("skipped: invalid mailbox configuration")

    if len(token) > MAX_TOKEN_LENGTH or any(ord(character) < 0x20 for character in token):
        raise HookClientError("skipped: invalid mailbox configuration")

    if not timeout_text.isdecimal():
        raise HookClientError("skipped: invalid mailbox configuration")
    timeout_ms = int(timeout_text)
    if not MIN_TIMEOUT_MS <= timeout_ms <= MAX_TIMEOUT_MS:
        raise HookClientError("skipped: invalid mailbox configuration")

    return MailboxConfig(mailbox, token, timeout_ms / 1_000)


def read_post_tool_use(stdin: BinaryIO) -> dict[str, str]:
    raw = stdin.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        raise HookClientError("skipped: PostToolUse payload is too large")
    try:
        event = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise HookClientError("skipped: invalid PostToolUse payload") from error
    if not isinstance(event, dict) or event.get("hook_event_name") != "PostToolUse":
        raise HookClientError("skipped: invalid PostToolUse payload")

    # Tool input and response can contain source, command output, and secrets. The
    # sidecar only needs stable lifecycle identifiers to establish the barrier.
    return {
        field: value
        for field in FORWARDED_EVENT_FIELDS
        if isinstance((value := event.get(field)), str)
    }


def encode_request(
    config: MailboxConfig,
    request_id: str,
    event: dict[str, str],
    *,
    deadline_unix_ms: int,
    hook_pid: int,
) -> bytes:
    request = {
        "schema_version": SCHEMA_VERSION,
        "kind": "post_tool_use",
        "request_id": request_id,
        "deadline_unix_ms": deadline_unix_ms,
        "hook_pid": hook_pid,
        "token": config.token,
        "event": event,
    }
    encoded = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_WIRE_BYTES:
        raise HookClientError("skipped: capture request is too large")
    return encoded


def remaining_timeout(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise HookClientError("skipped: capture mailbox timed out")
    return remaining


def _directory_flags() -> int:
    return os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)


def _open_directory(path: Path) -> int:
    try:
        descriptor = os.open(path, _directory_flags())
    except OSError as error:
        raise HookClientError("skipped: capture mailbox unavailable") from error
    if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise HookClientError("skipped: invalid mailbox configuration")
    return descriptor


def _open_child_directory(parent: int, name: str) -> int:
    try:
        child_status = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent)
        except FileExistsError:
            pass
        except OSError as error:
            raise HookClientError("skipped: capture mailbox unavailable") from error
    except OSError as error:
        raise HookClientError("skipped: capture mailbox unavailable") from error
    else:
        if stat.S_ISLNK(child_status.st_mode) or not stat.S_ISDIR(child_status.st_mode):
            raise HookClientError("skipped: unsafe capture mailbox path")

    try:
        descriptor = os.open(name, _directory_flags(), dir_fd=parent)
    except OSError as error:
        raise HookClientError("skipped: unsafe capture mailbox path") from error
    if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise HookClientError("skipped: unsafe capture mailbox path")
    return descriptor


def open_mailbox(config: MailboxConfig) -> tuple[int, int, int]:
    mailbox = _open_directory(config.mailbox)
    requests = -1
    acks = -1
    try:
        requests = _open_child_directory(mailbox, "requests")
        acks = _open_child_directory(mailbox, "acks")
        return mailbox, requests, acks
    except BaseException:
        if acks >= 0:
            os.close(acks)
        if requests >= 0:
            os.close(requests)
        os.close(mailbox)
        raise


def _write_all(descriptor: int, payload: bytes) -> None:
    written = 0
    while written < len(payload):
        count = os.write(descriptor, payload[written:])
        if count <= 0:
            raise OSError("short mailbox write")
        written += count


def _read_bounded(descriptor: int, limit: int) -> bytes:
    received = bytearray()
    while True:
        chunk = os.read(descriptor, min(4_096, limit + 1 - len(received)))
        if not chunk:
            return bytes(received)
        received.extend(chunk)
        if len(received) > limit:
            raise HookClientError("skipped: capture acknowledgement is too large")


def publish_request(requests: int, request_id: str, payload: bytes) -> str:
    filename = f"{request_id}.json"
    temporary = f".{request_id}.{secrets.token_hex(8)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    descriptor = -1
    try:
        descriptor = os.open(temporary, flags, 0o600, dir_fd=requests)
        _write_all(descriptor, payload)
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = -1
        os.replace(temporary, filename, src_dir_fd=requests, dst_dir_fd=requests)
        return filename
    except OSError as error:
        raise HookClientError("skipped: capture mailbox unavailable") from error
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        try:
            os.unlink(temporary, dir_fd=requests)
        except OSError:
            pass


def read_ack(acks: int, filename: str, request_id: str, deadline: float) -> None:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    while True:
        remaining_timeout(deadline)
        try:
            descriptor = os.open(filename, flags, dir_fd=acks)
        except FileNotFoundError:
            time.sleep(min(POLL_INTERVAL_SECONDS, remaining_timeout(deadline)))
            continue
        except OSError as error:
            raise HookClientError("skipped: unsafe capture acknowledgement") from error

        try:
            ack_status = os.fstat(descriptor)
            if not stat.S_ISREG(ack_status.st_mode) or ack_status.st_size > MAX_ACK_BYTES:
                raise HookClientError("skipped: invalid capture acknowledgement")
            raw = _read_bounded(descriptor, MAX_ACK_BYTES)
        finally:
            os.close(descriptor)
        try:
            acknowledgement = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise HookClientError("skipped: invalid capture acknowledgement") from error
        if not isinstance(acknowledgement, dict):
            raise HookClientError("skipped: invalid capture acknowledgement")
        if acknowledgement.get("request_id") != request_id:
            raise HookClientError("skipped: mismatched capture acknowledgement")
        if (
            acknowledgement.get("schema_version") != SCHEMA_VERSION
            or acknowledgement.get("ok") is not True
        ):
            raise HookClientError("skipped: capture sidecar rejected the request")
        return


def _best_effort_unlink(directory: int, filename: str) -> None:
    try:
        os.unlink(filename, dir_fd=directory)
    except OSError:
        pass


def notify_sidecar(config: MailboxConfig, event: dict[str, str]) -> None:
    request_id = secrets.token_hex(16)
    filename = f"{request_id}.json"
    deadline = time.monotonic() + config.timeout_seconds
    deadline_unix_ms = time.time_ns() // 1_000_000 + round(config.timeout_seconds * 1_000)
    payload = encode_request(
        config,
        request_id,
        event,
        deadline_unix_ms=deadline_unix_ms,
        hook_pid=os.getpid(),
    )
    mailbox = requests = acks = -1
    try:
        mailbox, requests, acks = open_mailbox(config)
        publish_request(requests, request_id, payload)
        read_ack(acks, filename, request_id, deadline)
    finally:
        if requests >= 0:
            _best_effort_unlink(requests, filename)
        if acks >= 0:
            _best_effort_unlink(acks, filename)
        if acks >= 0:
            os.close(acks)
        if requests >= 0:
            os.close(requests)
        if mailbox >= 0:
            os.close(mailbox)


def main(
    *,
    stdin: BinaryIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    environ: Mapping[str, str] | None = None,
) -> int:
    input_stream = stdin if stdin is not None else sys.stdin.buffer
    # Keep stdout injectable so tests can prove the success path remains silent.
    _ = stdout if stdout is not None else sys.stdout
    error_stream = stderr if stderr is not None else sys.stderr
    environment = environ if environ is not None else os.environ

    try:
        config = read_config(environment)
        notify_sidecar(config, read_post_tool_use(input_stream))
    except HookClientError as error:
        print(f"storyline-capture-hook: {error.diagnostic}", file=error_stream)
    except Exception:  # pragma: no cover - final fail-open boundary
        print("storyline-capture-hook: skipped: capture mailbox unavailable", file=error_stream)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
