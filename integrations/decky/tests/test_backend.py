from datetime import datetime, timedelta, timezone
import json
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
        uid = os.getuid() if hasattr(os, "getuid") else 1000
        self.uid = self.enterContext(patch.object(os, "geteuid", return_value=uid, create=True))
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


class AnswerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, DECKY_USER_HOME=str(home)))
        self.profile = home / ".config" / "Carryover Paired"
        self.profile.mkdir(parents=True)
        self.status = self.profile / "steam-status.json"
        self.session = self.profile / "steam-session.json"
        self.plugin = Plugin()
        self.app = "4294967295"
        self.id = "6423afcc-e3b2-4a1f-99bc-75f0d5c052eb"
        self.answer = self.profile / ("steam-answer-" + self.id + ".txt")
        self.game = {"appId": self.app, "name": "Test title", "gameId": "test"}
        self.enroll(self.game)
        self.ask()

    @staticmethod
    def stamp(seconds=0):
        stamp = datetime.now(timezone.utc) + timedelta(seconds=seconds)
        return stamp.isoformat(timespec="microseconds").replace("+00:00", "123Z")

    def enroll(self, *games):
        self.status.write_text(json.dumps({"version": 1, "games": games, "updatedAt": self.stamp()}))

    def ask(self, kind="lock", state="pending", before=True, age=0, lifetime=110, **override):
        prompt = {"id": self.id, "kind": kind, "beforePlay": before,
                  "expiresAt": self.stamp(lifetime), **override}
        data = {"appId": self.app, "state": state, "updatedAt": self.stamp(-age), "prompt": prompt}
        self.session.write_text(json.dumps(data))

    async def send(self, answer):
        return await self.plugin.answer_prompt(self.app, self.id, answer)

    async def test_answer_bytes_permissions_and_replay(self):
        self.assertEqual(await self.plugin.read_session(), self.session.read_text())
        self.assertTrue(await self.send("yes"))
        self.assertFalse(await self.send("no"))
        self.assertEqual(self.answer.read_bytes(), b"yes")
        if os.name != "nt":
            self.assertEqual(self.answer.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.answer.stat().st_uid, os.geteuid())

    async def test_decision_kinds_and_sides(self):
        for kind, state, before, choice in [
            ("syncError", "error", True, "no"), ("lock", "pending", True, "no"),
            ("conflict", "conflict", True, "skip"), ("conflict", "conflict", True, "local"),
            ("conflict", "conflict", False, "cloud"),
        ]:
            with self.subTest(kind=kind, choice=choice):
                self.ask(kind, state, before)
                self.assertFalse(await self.send("yes" if kind == "conflict" else "cloud"))
                self.assertTrue(await self.send(choice))
                self.assertEqual(self.answer.read_bytes(), choice.encode("ascii"))
                self.answer.unlink()

    async def test_requires_live_verified_request(self):
        for args in ({"age": 91}, {"age": -10}, {"lifetime": -1}, {"lifetime": 140},
                     {"before": False}, {"before": "true"}, {"id": self.id.upper()},
                     {"kind": "conflict"}, {"kind": "syncError", "state": "error", "before": False},
                     {"kind": "syncError", "state": "offline"}, {"state": "playing"}):
            with self.subTest(args=args):
                self.ask(**args)
                self.assertFalse(await self.send("yes"))
        self.session.write_bytes(b"x" * 16_385)
        self.assertEqual(await self.plugin.read_session(), "")
        self.assertFalse(await self.send("yes"))
        self.assertFalse(self.answer.exists())

    async def test_recheck_enrollment_and_identity(self):
        self.assertFalse(await self.plugin.answer_prompt("1", self.id, "yes"))
        self.assertFalse(await self.plugin.answer_prompt(self.app, self.id[:-1] + "d", "yes"))
        for request in (self.id.upper(), "../other", None,
                        "00000000-0000-0000-0000-000000000000"):
            self.ask(id=request)
            self.assertFalse(await self.plugin.answer_prompt(self.app, request, "yes"))
        self.ask()
        for answer in ("yes\n", "NO", "local", "", None, 1, "skip"):
            self.assertFalse(await self.send(answer))
        for games in ([], [self.game, {**self.game, "appId": -1}], [{**self.game, "name": ""}]):
            self.enroll(*games)
            self.assertFalse(await self.send("yes"))
        self.assertFalse(self.answer.exists())

    async def test_never_overwrites_or_follows_an_existing_target(self):
        target = self.profile / "other"
        target.write_bytes(b"original")
        if os.name == "nt":
            self.answer.write_bytes(b"no")
        else:
            self.answer.symlink_to(target)
        self.assertFalse(await self.send("yes"))
        self.assertEqual(target.read_bytes(), b"original")
        self.assertEqual(self.answer.read_bytes(), b"no" if os.name == "nt" else b"original")


if __name__ == "__main__":
    unittest.main()
