"""Read Carryover's local Steam report. Only the user service talks to Drive."""

import asyncio
import os
from pathlib import Path
import stat


_LIMIT = 512 * 1024


def _open_report(path, flags):
    # The Deck kernel rejects a link swapped in after lstat. Never block on a FIFO.
    return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))


def _safe_file(info: os.stat_result) -> bool:
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= _LIMIT


def _read_report() -> str:
    home = Path(os.environ.get("DECKY_USER_HOME", ""))
    if not home.is_absolute() or (hasattr(os, "geteuid") and os.geteuid() == 0):
        return ""

    profile = home / ".config" / "Carryover Paired"
    path = profile / "steam-status.json"
    try:
        if not all(stat.S_ISDIR(d.lstat().st_mode) for d in (profile.parent, profile)):
            return ""
        before = path.lstat()
        if not _safe_file(before):
            return ""
        with open(path, "rb", opener=_open_report) as report:
            opened = os.fstat(report.fileno())
            # A new report can arrive by atomic replacement. Retry on the next poll.
            if not _safe_file(opened) or not os.path.samestat(before, opened):
                return ""
            data = report.read(_LIMIT + 1)
        return data.decode("utf-8") if len(data) <= _LIMIT else ""
    except (OSError, UnicodeError):
        return ""


class Plugin:
    async def read_status(self) -> str:
        return await asyncio.to_thread(_read_report)
