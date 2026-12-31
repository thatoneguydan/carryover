"""Decky bridge for two fixed Carryover reports and one active prompt."""

import asyncio
from contextlib import contextmanager, ExitStack
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat


_STATUS = "steam-status.json"
_SESSION = "steam-session.json"
_LIMITS = {_STATUS: 512 * 1024, _SESSION: 16_384}
_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_STAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)")


@contextmanager
def _profile():
    home = Path(os.environ.get("DECKY_USER_HOME", ""))
    if not home.is_absolute() or (hasattr(os, "geteuid") and os.geteuid() == 0):
        raise PermissionError
    profile = home / ".config" / "Carryover Paired"
    if os.name == "nt":  # Portable tests on the desktop build host.
        if not all(stat.S_ISDIR(d.lstat().st_mode) for d in (profile.parent, profile)):
            raise PermissionError
        yield profile, None
        return

    # Pin the directory across validation and answer creation. A directory link
    # swap must never redirect a reply into another profile.
    with ExitStack() as stack:
        fd = None
        for name in (home, ".config", "Carryover Paired"):
            fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            stack.callback(os.close, fd)
        if os.fstat(fd).st_uid != os.geteuid():
            raise PermissionError
        yield Path("."), fd


def _safe_file(info, limit):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit
            and (os.name == "nt" or info.st_uid == os.geteuid()))


def _read(profile, fd, name):
    path = profile / name
    limit = _LIMITS[name]
    before = os.stat(path, dir_fd=fd, follow_symlinks=False)
    if not _safe_file(before, limit):
        return ""

    def open_report(path, flags):
        return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=fd)

    with open(path, "rb", opener=open_report) as report:
        opened = os.fstat(report.fileno())
        if not _safe_file(opened, limit) or not os.path.samestat(before, opened):
            return ""
        data = report.read(limit + 1)
    return data.decode("utf-8") if len(data) <= limit else ""


def _read_report(name):
    try:
        with _profile() as (profile, fd):
            return _read(profile, fd, name)
    except (OSError, UnicodeError):
        return ""


def _time(value):
    if not isinstance(value, str) or not _STAMP.fullmatch(value):
        raise ValueError
    # RFC3339Nano from the launcher, including on Python versions before 3.11.
    value = re.sub(r"\.(\d+)", lambda m: "." + m[1][:6].ljust(6, "0"), value)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _steam_id(value):
    if type(value) not in (str, int) or not re.fullmatch(r"-?[1-9][0-9]{0,9}", str(value)):
        return None
    n = int(value)
    return str(n & 0xffffffff) if -(2**31) <= n <= 0xffffffff else None


def _approved(report, app_id):
    if not isinstance(report, dict) or report.get("version") != 1 or not isinstance(report.get("games"), list):
        return False
    _time(report["updatedAt"])
    games = [g for g in report["games"] if isinstance(g, dict) and _steam_id(g.get("appId")) == app_id]
    return len(games) == 1 and all(isinstance(games[0].get(k), str) and games[0][k].strip()
                                   for k in ("name", "gameId"))


def _valid(session, app_id, request_id, answer):
    if not isinstance(session, dict) or session.get("appId") != app_id:
        return False
    prompt = session.get("prompt")
    if not isinstance(prompt, dict) or prompt.get("id") != request_id or type(prompt.get("beforePlay")) is not bool:
        return False
    now = datetime.now(timezone.utc)
    age = (now - _time(session["updatedAt"])).total_seconds()
    lifetime = (_time(prompt["expiresAt"]) - now).total_seconds()
    if not (-5 <= age < 90 and 0 < lifetime <= 122):
        return False
    kind, state = prompt.get("kind"), session.get("state")
    if kind == "conflict":
        return state == "conflict" and answer in ("local", "cloud", "skip")
    return (prompt["beforePlay"] and answer in ("yes", "no")
            and ((kind == "lock" and state == "pending") or
                 (kind == "syncError" and state == "error")))


def _answer(app_id, request_id, answer):
    if (not isinstance(app_id, str) or _steam_id(app_id) != app_id or
            not isinstance(request_id, str) or not _UUID.fullmatch(request_id) or
            request_id == "00000000-0000-0000-0000-000000000000" or not isinstance(answer, str)):
        return False
    try:
        with _profile() as (profile, fd):
            # Re-read both files at click time. The launcher may have moved on
            # while Steam was showing the dialog, including over sleep/resume.
            if not _approved(json.loads(_read(profile, fd, _STATUS)), app_id):
                return False
            if not _valid(json.loads(_read(profile, fd, _SESSION)), app_id, request_id, answer):
                return False
            target = profile / ("steam-answer-" + request_id + ".txt")
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
            handle = os.open(target, flags, 0o600, dir_fd=fd)
            try:
                return os.write(handle, answer.encode("ascii")) == len(answer)
            finally:
                os.close(handle)
    except (OSError, ValueError, KeyError, OverflowError, RecursionError):
        return False


class Plugin:
    async def read_status(self) -> str:
        return await asyncio.to_thread(_read_report, _STATUS)

    async def read_session(self) -> str:
        return await asyncio.to_thread(_read_report, _SESSION)

    async def answer_prompt(self, app_id: str, request_id: str, answer: str) -> bool:
        return await asyncio.to_thread(_answer, app_id, request_id, answer)
