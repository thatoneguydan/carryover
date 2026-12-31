import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from main import Plugin


class ReportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, DECKY_USER_HOME=str(self.home)))
        self.uid = self.enterContext(patch.object(os, "geteuid", return_value=1000, create=True))
        self.profile = self.home / ".config" / "Carryover Paired"
        self.profile.mkdir(parents=True)
        self.path = self.profile / "steam-status.json"
        self.plugin = Plugin()

    async def test_fixed_path_and_atomic_refresh(self):
        self.assertEqual(await self.plugin.read_status(), "")
        with self.assertRaises(TypeError):
            await self.plugin.read_status("other.json")
        report = '{"version":1,"games":[],"updatedAt":"2026-12-31T01:23:45Z"}'
        self.path.write_bytes(report.encode())
        self.assertEqual(await self.plugin.read_status(), report)
        updated = report.replace("[]", '[{"name":"Café"}]')
        new = self.profile / "new"
        new.write_bytes(updated.encode("utf-8"))
        new.replace(self.path)
        self.assertEqual(await self.plugin.read_status(), updated)

    async def test_no_privileged_user_or_home_fallback(self):
        self.path.write_bytes(b"sample")
        self.uid.return_value = 0
        self.assertEqual(await self.plugin.read_status(), "")
        self.uid.return_value = 1000
        os.environ["HOME"] = str(self.home)
        del os.environ["DECKY_USER_HOME"]
        self.assertEqual(await self.plugin.read_status(), "")

    async def test_byte_limit_and_utf8(self):
        self.path.write_bytes(b"x" * (512 * 1024))
        self.assertEqual(len(await self.plugin.read_status()), 512 * 1024)
        self.path.write_bytes(b"x" * (512 * 1024 + 1))
        self.assertEqual(await self.plugin.read_status(), "")
        self.path.write_bytes(b"\xff")
        self.assertEqual(await self.plugin.read_status(), "")

    async def test_rejects_replacement_during_open(self):
        self.path.write_bytes(b"initial")
        other = self.home / "replaced"
        other.write_bytes(b"other")
        with patch("main.os.fstat", return_value=other.stat()):
            self.assertEqual(await self.plugin.read_status(), "")
        self.assertEqual(await self.plugin.read_status(), "initial")

    async def test_rejects_directory(self):
        self.path.mkdir()
        self.assertEqual(await self.plugin.read_status(), "")

    async def test_rejects_hard_link(self):
        target = self.profile / "other"
        target.write_bytes(b"unrelated")
        try:
            self.path.hardlink_to(target)
        except PermissionError as exc:
            if getattr(exc, "winerror", None) == 5:
                self.skipTest("Hard links disabled in this Windows sandbox")
            raise
        self.assertEqual(await self.plugin.read_status(), "")

    async def test_rejects_symlinks(self):
        target = self.home / "unrelated"
        target.write_bytes(b"unrelated")
        try:
            self.path.symlink_to(target)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Symlink privilege unavailable")
            raise
        self.assertEqual(await self.plugin.read_status(), "")
        self.path.unlink()
        self.path.write_bytes(b"unrelated")
        other = self.profile.rename(self.home / "other")
        self.profile.symlink_to(other, target_is_directory=True)
        self.assertEqual(await self.plugin.read_status(), "")

    @unittest.skipUnless(hasattr(os, "mkfifo"), "Requires a POSIX FIFO")
    async def test_rejects_pipe(self):
        os.mkfifo(self.path)
        self.assertEqual(await self.plugin.read_status(), "")


if __name__ == "__main__":
    unittest.main()
