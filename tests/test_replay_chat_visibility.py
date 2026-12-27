"""Stored table chat is for the players of that game; the result itself is public."""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import select
from starlette.websockets import WebSocketDisconnect

from app import main
from app.auth import create_user, issue_session_for_user
from app.database import configure_database, session_scope, upgrade_database
from app.game_history import import_legacy_leaderboards
from app.game_results import finalize_and_log_results
from app.leaderboard_storage import LeaderboardFiles
from app.models import AccountMergeOperation, AccountProgressOrigin, CompletedGame, GameParticipant, User
from tests.support import GameStateTestCase

PLAYER_TEXT = "bleibt bitte am Tisch"
GUEST_TEXT = "Gastnachricht am Tisch"
SYSTEM_TEXT = "Spieler Anna hat den Superadmin-Modus aktiviert."
STAMP = "2026-12-20T18:45:00+00:00"
ROW_FIELDS = {"ts", "finished_at", "game_id", "name", "points", "hardcore", "entry_players"}


def system_line(text: str = SYSTEM_TEXT) -> dict:
    return {"from_id": None, "sender": "System", "text": text, "ts": STAMP, "kind": "system"}


def player_line(text: str, *, from_id: str = "p1", sender: str = "Anna", user_id: int | None = None) -> dict:
    line = {"from_id": from_id, "sender": sender, "text": text, "ts": STAMP, "kind": "chat"}
    if user_id is not None:
        line["user_id"] = user_id
    return line


class ReplayChatVisibilityTestCase(GameStateTestCase):
    def setUp(self):
        super().setUp()
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.environment = patch.dict(os.environ, {
            "ROLLTHEDICE_DATABASE_URL": f"sqlite:///{self.root / 'replay-chat.sqlite3'}",
            "ROLLTHEDICE_COOKIE_DOMAIN": "",
            "ROLLTHEDICE_COOKIE_SECURE": "0",
        })
        self.environment.start()
        configure_database(self.root)
        upgrade_database(main.BASE)
        self.files = LeaderboardFiles.in_directory(self.root / "leaderboards")

    def tearDown(self):
        self.environment.stop()
        configure_database(main.DATA_DIR)
        self.directory.cleanup()
        super().tearDown()

    def _user(self, username: str, *, role: str = "user") -> User:
        return create_user(username, "secure-test-password-123", role=role, must_change_password=False)

    def _finish(self, chat: list[dict], *, owner: User | None, hardcore: bool = False) -> str:
        """Finish a two-player game: seat p1 is the account, seat p2 a guest."""
        game = self.make_game(mode=2, hardcore=hardcore, players=[("p1", "Anna"), ("p2", "Gast")])
        if owner is not None:
            game["_players"][0]["user_id"] = owner.id
        game["_scoreboards"]["p1"] = self.high_scoreboard()
        game["_scoreboards"]["p2"] = self.low_scoreboard()
        game["_chat_history"] = chat
        finalize_and_log_results(self.files, game)
        return game["_id"]

    def _session(self, user: User) -> str:
        with session_scope() as db:
            _, raw_session = issue_session_for_user(db, db.get(User, user.id))
        return raw_session

    def _get(self, path: str, *, viewer: User | None = None, raw_session: str | None = None):
        client = TestClient(main.app)
        try:
            if viewer is not None:
                raw_session = self._session(viewer)
            if raw_session is not None:
                client.cookies.set("rollthedice_session", raw_session)
            with patch.object(main, "LEADERBOARD_FILES", self.files):
                response = client.get(path)
        finally:
            client.close()
        self.assertEqual(response.status_code, 200, response.text)
        return response

    def _replay(self, game_id: str, **viewer):
        return self._get(f"/api/game_from_leaderboard/{game_id}", **viewer)

    def assertOnlySystemLines(self, response, *hidden_texts: str):
        payload = response.json()
        self.assertEqual([line["text"] for line in payload["chat_history"]], [SYSTEM_TEXT])
        self.assertIs(payload["chat_messages_hidden"], True)
        for text in hidden_texts or (PLAYER_TEXT, GUEST_TEXT):
            self.assertNotIn(text, response.text)
        # The public result is untouched by the chat rule.
        self.assertEqual([player["name"] for player in payload["players"]][-1], "Gast")
        self.assertTrue(payload["scoreboards"])

    def test_visitor_without_account_reads_system_lines_only(self):
        owner = self._user("SeatOwner")
        game_id = self._finish(
            [player_line(PLAYER_TEXT, user_id=owner.id), system_line(), player_line(GUEST_TEXT, from_id="p2", sender="Gast")],
            owner=owner,
        )

        self.assertOnlySystemLines(self._replay(game_id))

    def test_seated_account_reads_the_whole_history(self):
        owner = self._user("SeatOwner")
        game_id = self._finish(
            [player_line(PLAYER_TEXT, user_id=owner.id), system_line(), player_line(GUEST_TEXT, from_id="p2", sender="Gast")],
            owner=owner,
        )

        payload = self._replay(game_id, viewer=owner).json()

        self.assertEqual([line["text"] for line in payload["chat_history"]], [PLAYER_TEXT, SYSTEM_TEXT, GUEST_TEXT])
        self.assertEqual(payload["chat_history"][0]["sender"], "SeatOwner")
        self.assertEqual(payload["chat_history"][0]["user_id"], owner.id)
        self.assertIs(payload["chat_messages_hidden"], False)

    def test_other_accounts_and_admins_get_no_player_messages(self):
        owner = self._user("SeatOwner")
        stranger = self._user("OtherPlayer")
        admin = self._user("SiteAdmin", role="admin")
        game_id = self._finish([player_line(PLAYER_TEXT, user_id=owner.id), system_line()], owner=owner)

        self.assertOnlySystemLines(self._replay(game_id, viewer=stranger))
        self.assertOnlySystemLines(self._replay(game_id, viewer=admin))

    def test_guest_only_game_shows_its_messages_to_no_account(self):
        visitor = self._user("JustLooking")
        game_id = self._finish([player_line(GUEST_TEXT, sender="Anna"), system_line()], owner=None)

        self.assertOnlySystemLines(self._replay(game_id, viewer=visitor))
        self.assertOnlySystemLines(self._replay(game_id))

    def test_unmarked_and_sender_bound_lines_count_as_player_messages(self):
        owner = self._user("SeatOwner")
        unmarked = {"sender": "System", "text": "alte Zeile ohne Kennzeichnung"}
        sender_bound = {"from_id": "p2", "sender": "System", "text": "Systemzeile mit Absender", "ts": STAMP, "kind": "system"}
        senderless = {"sender": "System", "text": "Systemzeile ohne Absenderfeld", "ts": STAMP, "kind": "system"}
        game_id = self._finish([unmarked, sender_bound, senderless, system_line()], owner=owner)

        self.assertOnlySystemLines(self._replay(game_id), unmarked["text"], sender_bound["text"], senderless["text"])
        seated = self._replay(game_id, viewer=owner).json()
        self.assertEqual(len(seated["chat_history"]), 4)
        self.assertIs(seated["chat_messages_hidden"], False)

    def test_rule_also_guards_the_snapshot_kept_in_the_database(self):
        owner = self._user("SeatOwner")
        game_id = self._finish([player_line(PLAYER_TEXT, user_id=owner.id), system_line()], owner=owner)
        for path in (self.files.recent, self.files.alltime, self.files.shame, self.files.last_games):
            path.write_text("[]", encoding="utf-8")

        self.assertOnlySystemLines(self._replay(game_id))
        seated = self._replay(game_id, viewer=owner).json()
        self.assertEqual([line["text"] for line in seated["chat_history"]], [PLAYER_TEXT, SYSTEM_TEXT])

    def test_seat_assignment_decides_not_the_account_id_inside_the_snapshot(self):
        owner = self._user("SeatOwner")
        game_id = self._finish([player_line(PLAYER_TEXT, user_id=owner.id), system_line()], owner=owner)
        with session_scope() as db:
            seat = db.scalar(select(GameParticipant).where(GameParticipant.user_id == owner.id))
            seat.user_id = None

        # Snapshot and chat line still name the account; the seat no longer does.
        self.assertOnlySystemLines(self._replay(game_id, viewer=owner))

    def test_later_seat_assignment_grants_the_chat_to_exactly_that_account(self):
        claimed = self._user("LateAssignment")
        bystander = self._user("StillOutside")
        game_id = self._finish([player_line(GUEST_TEXT, sender="Anna"), system_line()], owner=None)
        self.assertOnlySystemLines(self._replay(game_id, viewer=claimed))
        with session_scope() as db:
            seat = db.scalar(select(GameParticipant).where(GameParticipant.player_key == "p1"))
            seat.user_id = claimed.id

        assigned = self._replay(game_id, viewer=claimed).json()
        self.assertEqual([line["text"] for line in assigned["chat_history"]], [GUEST_TEXT, SYSTEM_TEXT])
        self.assertIs(assigned["chat_messages_hidden"], False)
        self.assertOnlySystemLines(self._replay(game_id, viewer=bystander))

        with session_scope() as db:
            seat = db.scalar(select(GameParticipant).where(GameParticipant.player_key == "p1"))
            seat.user_id = bystander.id
        self.assertOnlySystemLines(self._replay(game_id, viewer=claimed))
        moved = self._replay(game_id, viewer=bystander).json()
        self.assertEqual([line["text"] for line in moved["chat_history"]], [GUEST_TEXT, SYSTEM_TEXT])

    def test_imported_legacy_game_never_trusts_account_ids_from_its_json(self):
        account = self._user("SameNumber")
        entry = {
            "ts": STAMP,
            "finished_at": STAMP,
            "points": 410,
            "name": "Anna",
            "game_id": "legacy-with-chat",
            "gamename": "Altbestand",
            "mode": "2",
            "players": [{"id": "p1", "name": "Anna", "user_id": account.id}, {"id": "p2", "name": "Gast"}],
            "scoreboards": {"p1": {"reihen": [{"index": 1, "rows": {"1": 3}}]}, "p2": {"reihen": []}},
            "chat_history": [player_line(PLAYER_TEXT, user_id=account.id), system_line()],
        }
        source = self.root / "legacy.json"
        source.write_text(json.dumps({"normal": [entry]}), encoding="utf-8")
        self.assertEqual(import_legacy_leaderboards([source]), 1)
        with session_scope() as db:
            self.assertTrue(db.scalar(select(CompletedGame.imported_from_legacy)))

        self.assertOnlySystemLines(self._replay("legacy-with-chat", viewer=account))

        # Only a seat assigned in this database opens the imported chat. Its
        # account IDs stay untrusted, so the line keeps the recorded sender.
        with session_scope() as db:
            seat = db.scalar(select(GameParticipant).where(GameParticipant.player_key == "p1"))
            seat.user_id = account.id
        assigned = self._replay("legacy-with-chat", viewer=account).json()
        self.assertEqual([line["text"] for line in assigned["chat_history"]], [PLAYER_TEXT, SYSTEM_TEXT])
        self.assertEqual(assigned["chat_history"][0]["sender"], "Anna")
        self.assertNotIn("user_id", assigned["chat_history"][0])

    def test_account_merged_into_another_keeps_access_through_its_owner(self):
        former = self._user("FormerSeat")
        owner = self._user("MergedOwner")
        game_id = self._finish([player_line(PLAYER_TEXT, user_id=former.id), system_line()], owner=former)
        retired_session = self._session(former)
        with session_scope() as db:
            db.add(AccountMergeOperation(
                id="c" * 32, actor_user_id=owner.id, source_user_id=former.id, target_user_id=owner.id,
                idempotency_key="replay-chat", preview_fingerprint="d" * 64,
                created_at=datetime.now(timezone.utc), summary_json="{}",
            ))
            db.flush()
            db.get(User, former.id).is_active = False
            db.add(AccountProgressOrigin(origin_user_id=former.id, owner_user_id=owner.id, operation_id="c" * 32))

        merged = self._replay(game_id, viewer=owner).json()
        self.assertEqual([line["text"] for line in merged["chat_history"]], [PLAYER_TEXT, SYSTEM_TEXT])
        self.assertIs(merged["chat_messages_hidden"], False)
        # The retired login is no identity any more, so it reads like a visitor.
        self.assertOnlySystemLines(self._replay(game_id, raw_session=retired_session))

    def test_nothing_is_reported_hidden_when_no_player_wrote(self):
        owner = self._user("SeatOwner")
        quiet = self._finish([], owner=owner)
        audited = self._finish([system_line()], owner=owner)

        quiet_payload = self._replay(quiet).json()
        self.assertEqual(quiet_payload["chat_history"], [])
        self.assertIs(quiet_payload["chat_messages_hidden"], False)
        audited_payload = self._replay(audited).json()
        self.assertEqual([line["text"] for line in audited_payload["chat_history"]], [SYSTEM_TEXT])
        self.assertIs(audited_payload["chat_messages_hidden"], False)

    def _spectate(self, game_id: str, *, viewer: User | None = None, until_board: bool = False) -> list[dict]:
        """Open the room socket like a late visitor and collect everything it sends."""
        client = TestClient(main.app)
        frames: list[dict] = []
        try:
            if viewer is not None:
                client.cookies.set("rollthedice_session", self._session(viewer))
            with client.websocket_connect(f"/ws/{game_id}") as socket:
                frames.append(socket.receive_json())
                socket.send_json({"action": "spectate_game", "name": "Zaungast"})
                try:
                    # A rejected visitor is read until the server hangs up.
                    while not (until_board and "scoreboard" in frames[-1]):
                        frames.append(socket.receive_json())
                except WebSocketDisconnect:
                    pass
        finally:
            client.close()
        return frames

    def test_finished_room_no_longer_hands_its_chat_to_late_spectators(self):
        owner = self._user("SeatOwner")
        stranger = self._user("NotAtTable")
        admin = self._user("Supervisor", role="admin")
        game_id = self._finish([player_line(PLAYER_TEXT, user_id=owner.id), system_line()], owner=owner)
        room = main.games[game_id]
        # The engine marks the room with its last entry; it then stays in memory.
        room["_finished"] = True

        # ``stored`` says whether the result is saved, i.e. the game view exists.
        for stored, code in ((True, "game_result_available"), (False, "game_finished")):
            room["_completion_persisted"] = stored
            for viewer in (None, stranger, admin, owner):
                frames = self._spectate(game_id, viewer=viewer)
                self.assertIs(frames[0]["auth"]["authenticated"], viewer is not None)
                self.assertEqual(
                    frames[1:],
                    [{"error": "Spiel ist bereits beendet", "fatal": True, "error_code": code}],
                )
                self.assertNotIn(PLAYER_TEXT, json.dumps(frames))

    def test_running_room_keeps_its_chat_for_spectators(self):
        game = self.make_game(mode=2, players=[("p1", "Anna"), ("p2", "Gast")])
        game["_chat_history"] = [player_line(PLAYER_TEXT)]

        frames = self._spectate(game["_id"], until_board=True)
        self.assertTrue(any(frame.get("spectator") is True for frame in frames))
        self.assertEqual([line["text"] for line in frames[-1]["scoreboard"]["_chat_history"]], [PLAYER_TEXT])

    def test_leaderboard_rows_carry_only_what_the_lobby_renders(self):
        owner = self._user("SeatOwner")
        chat = [player_line(PLAYER_TEXT, user_id=owner.id), system_line()]
        game_id = self._finish(chat, owner=owner)
        hardcore_id = self._finish(chat, owner=owner, hardcore=True)

        for viewer in (None, owner):
            response = self._get("/api/leaderboard", viewer=viewer)
            payload = response.json()
            buckets = {
                "recent.normal": payload["recent"]["normal"], "recent.hc": payload["recent"]["hc"],
                "alltime.normal": payload["alltime"]["normal"], "alltime.hc": payload["alltime"]["hc"],
                "shame.recent": payload["shame"]["recent"], "shame.alltime": payload["shame"]["alltime"],
                "last_games": payload["last_games"],
            }
            for name, rows in buckets.items():
                self.assertTrue(rows, name)
                for row in rows:
                    self.assertEqual(set(row), ROW_FIELDS, name)
                    self.assertIn(row["game_id"], {game_id, hardcore_id})
                    for player in row["entry_players"]:
                        self.assertEqual(set(player), {"name", "username", "user_id", "is_active", "achievement_rank"})
            self.assertEqual({row["game_id"] for row in buckets["last_games"]}, {game_id, hardcore_id})
            for name, expected in (("recent.normal", game_id), ("alltime.normal", game_id),
                                   ("recent.hc", hardcore_id), ("alltime.hc", hardcore_id)):
                winner = buckets[name][0]
                self.assertEqual((winner["game_id"], winner["name"], winner["points"]), (expected, "SeatOwner", 410))
                self.assertIs(winner["hardcore"], expected == hardcore_id)
                self.assertEqual(winner["entry_players"][0]["user_id"], owner.id)
            # The Hall of Shame lists the losing guest of normal games only.
            self.assertEqual({row["game_id"] for row in buckets["shame.alltime"]}, {game_id})
            self.assertEqual(buckets["shame.alltime"][0]["name"], "Gast")
            self.assertIsNone(buckets["shame.alltime"][0]["entry_players"][0]["user_id"])
            for withheld in (PLAYER_TEXT, SYSTEM_TEXT, "chat_history", "scoreboards", "admin_edits"):
                self.assertNotIn(withheld, response.text)

        # Trimming the response must not trim what is stored for the replay.
        stored = json.loads(self.files.alltime.read_text(encoding="utf-8"))["normal"][0]
        self.assertEqual([line["text"] for line in stored["chat_history"]], [PLAYER_TEXT, SYSTEM_TEXT])
        self.assertTrue(stored["scoreboards"])
        self.assertEqual(stored["opponent"], "Gast")
