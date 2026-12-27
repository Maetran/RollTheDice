"""Connection lifecycle and player/spectator session actions for game sockets."""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket

from .admin_help_navigation import clear_admin_away_on_rejoin
from .analytics import record_game_action
from .auth import AuthIdentity, resolve_session, username_is_registered
from .friend_activity import publish_friend_game_start
from .game_lifecycle import AdmissionError, admit_player, room_lock, verify_exact_account
from .game_realtime import broadcast, send_game_message
from .game_snapshot import snapshot
from .game_state import (
    GameDict,
    _clear_correction,
    _join_block_reason,
    _offline_players,
    _passphrase_matches,
    multiplayer_pause_reason,
    touch,
)
from .game_types import DEFAULT_GAME_TYPE, HAUSDEPP_GAME_TYPE, ZILCH_GAME_TYPE, game_type_from_state
from .moderation import user_play_banned
from .zilch_state import (
    pause_zilch_solo_timer,
    resume_zilch_solo_timer,
    zilch_human_join_error,
    zilch_is_configured_solo_game,
    zilch_spectating_available,
)

logger = logging.getLogger(__name__)

SESSION_ACTIONS = frozenset({"join_game", "spectate_game", "rejoin_game", "leave_waiting_game", "hausdepp_leave_game"})
# Stable codes let the client localize; block reasons keep their own text.
_ADMISSION_MESSAGES = {
    "account_retired_or_inactive": "Dieses Konto ist nicht mehr aktiv.",
    "admission_storage_unavailable": "Der Beitritt konnte nicht gespeichert werden. Bitte erneut versuchen.",
    "admission_room_changed": "Die Partie ist nicht mehr verfügbar.",
    "admission_room_missing": "Die Partie ist nicht mehr verfügbar.",
    "admission_room_unbound": "Die Partie ist nicht mehr verfügbar.",
}


@dataclass
class GameSocketSession:
    """Mutable identity attached to one game WebSocket connection."""

    websocket: WebSocket
    game: GameDict
    auth_identity: AuthIdentity | None
    player_id: str | None = None
    spectator_id: str | None = None
    is_spectator: bool = False
    is_admin_help_spectator: bool = False


async def close_with_error(
    websocket: WebSocket,
    error: str,
    *,
    fatal: bool = False,
    code: int = 1008,
    error_code: str | None = None,
) -> None:
    """Send a final structured error before closing a game socket."""
    try:
        payload: dict[str, Any] = {"error": error}
        if fatal:
            payload["fatal"] = True
        if error_code:
            payload["error_code"] = error_code
        await websocket.send_json(payload)
    except Exception:
        logger.debug("Could not send final WebSocket error payload", exc_info=True)
    await websocket.close(code=code)


def _player_passphrase_matches(session: GameSocketSession, data: dict) -> bool:
    if game_type_from_state(session.game) == HAUSDEPP_GAME_TYPE and session.auth_identity:
        from .hausdepp_rematch import rematch_private_consent

        if rematch_private_consent(session.game, session.auth_identity.user_id):
            return True
    return _passphrase_matches(session.game, data)


async def handle_session_action(
    session: GameSocketSession,
    action: str,
    data: dict[str, Any],
    *,
    finalize_game=None,
) -> bool:
    """Handle join/rejoin actions; return true when the socket should close."""
    if action == "hausdepp_leave_game":
        from .hausdepp_departure import leave_hausdepp_session

        return await leave_hausdepp_session(session, data, finalize_game=finalize_game)
    if action == "leave_waiting_game":
        from .hausdepp_voice import voice_socket_disconnected
        from .hausdepp_waiting import leave_waiting_session

        left = await leave_waiting_session(session)
        if left:
            await voice_socket_disconnected(session, revoke=True)
        return left
    if session.player_id or (session.spectator_id and action != "rejoin_game"):
        await session.websocket.send_json({"error": "Bereits beigetreten"})
        return False
    if action == "join_game":
        return await _join_game(session, data, finalize_game=finalize_game)
    if action == "spectate_game":
        return await _spectate_game(session, data)
    if action == "rejoin_game":
        return await _rejoin_game(session, data, finalize_game=finalize_game)
    raise ValueError(f"Unsupported session action: {action}")


async def _join_game(session: GameSocketSession, data: dict[str, Any], *, finalize_game=None) -> bool:
    g = session.game
    websocket = session.websocket
    if not _player_passphrase_matches(session, data):
        await close_with_error(websocket, "Falsche Passphrase")
        return True

    identity = session.auth_identity
    if identity:
        account_player = next(
            (p for p in g.get("_players", []) if p.get("user_id") == identity.user_id),
            None,
        )
        if account_player:
            # A shared link on a new device has no local player ID or token.
            # Recover the authenticated seat before checking capacity/start;
            # this is a reconnect, even when the room is already full.
            return await _rejoin_game(
                session,
                {**data, "player_id": account_player["id"]},
                finalize_game=finalize_game,
            )
    if game_type_from_state(g) == ZILCH_GAME_TYPE:
        cpu_join_error = zilch_human_join_error(
            g,
            user_id=identity.user_id if identity else None,
            host_token=data.get("host_token"),
        )
        if cpu_join_error:
            await close_with_error(websocket, cpu_join_error, fatal=True)
            return True
    if blocked_reason := _join_block_reason(g):
        await close_with_error(websocket, blocked_reason, fatal=True)
        return True

    requested_name = (str(data.get("name") or "Gast").strip() or "Gast")[:64]
    if identity:
        requested_name = identity.username
    elif username_is_registered(requested_name):
        await close_with_error(
            websocket,
            "Dieser Spielername ist registriert. Bitte anmelden oder einen anderen Gastnamen verwenden.",
            fatal=True,
        )
        return True

    player_id = str(uuid.uuid4())[:6]
    player = {
        "id": player_id,
        "name": requested_name,
        "user_id": identity.user_id if identity else None,
        "ws": websocket,
        "resume_token": uuid.uuid4().hex,
    }
    if game_type_from_state(g) == ZILCH_GAME_TYPE and not identity and data.get("host_token") is not None:
        # ``join_zilch_player`` removes this one-use transport field before the
        # player enters durable state. It is never included in a snapshot.
        player["_zilch_host_token"] = data.get("host_token")
    if identity:
        player["achievement_rank"] = identity.achievement_rank
    # Player identity, lifecycle and connection handling stay common.  The
    # adapter owns only the game-specific board shape and start metadata.
    # The native join/start runs on a staged candidate; only after its strict
    # commit (checkpoint + exact-account membership) is it installed into this
    # same room object. Nothing is awaited inside that synchronous fence.
    was_started = bool(g.get("_started"))
    try:
        admit_player(g, player)
    except AdmissionError as exc:
        await close_with_error(websocket, _ADMISSION_MESSAGES.get(exc.code, exc.code),
                               fatal=True, error_code=exc.code if exc.code in _ADMISSION_MESSAGES else None)
        return True
    except ValueError as exc:
        # A Zilch CPU seat is a durable participant, not a shared transport
        # player.  Keep a race or direct adapter call from becoming an
        # unhandled WebSocket exception.
        await close_with_error(websocket, str(exc), fatal=True)
        return True
    if game_type_from_state(g) == HAUSDEPP_GAME_TYPE:
        record_game_action("hausdepp", "join_game", g.get("_mode"))
        if not was_started and g.get("_started"):
            record_game_action("hausdepp", "start_game", g.get("_mode"))
    session.player_id = player_id
    session.spectator_id = None
    session.is_spectator = False

    await websocket.send_json({"player_id": player_id, "resume_token": player["resume_token"]})
    if game_type_from_state(g) in {DEFAULT_GAME_TYPE, HAUSDEPP_GAME_TYPE}:
        from .hausdepp_voice import refresh_voice_game

        await refresh_voice_game(g)
    await broadcast(g, {"scoreboard": snapshot(g)})
    if not was_started and g.get("_started"):
        await publish_friend_game_start(g)
    if game_type_from_state(g) == ZILCH_GAME_TYPE:
        from .zilch_cpu_runner import maybe_schedule_cpu_turn

        maybe_schedule_cpu_turn(g, finalize_game=finalize_game)
    if game_type_from_state(g) == HAUSDEPP_GAME_TYPE:
        from .hausdepp_cpu_runner import maybe_schedule_cpu_turn

        maybe_schedule_cpu_turn(g, finalize_game=finalize_game)
    return False


async def _spectate_game(session: GameSocketSession, data: dict[str, Any]) -> bool:
    g = session.game
    websocket = session.websocket
    from .admin_help import has_active_help_claim

    identity = session.auth_identity
    helping = bool(identity and has_active_help_claim(identity.user_id, g["_id"]))
    if helping:
        current_identity = resolve_session(websocket)
        if not current_identity or current_identity.user_id != identity.user_id or not current_identity.is_admin:
            await close_with_error(websocket, "Der Admin-Einsatz ist beendet.", fatal=True)
            return True
        session.auth_identity = identity = current_identity
    # A finished ZDWA room stays in memory with its complete table chat, and
    # its ID is the public result ID. Whoever arrives after the end reads the
    # stored game view, whose access rule decides who may see what players
    # wrote; seated players still resume their own seat with ``rejoin_game``.
    # The code tells the page whether that stored view already exists.
    if game_type_from_state(g) == DEFAULT_GAME_TYPE and g.get("_finished"):
        await close_with_error(
            websocket,
            "Spiel ist bereits beendet",
            fatal=True,
            error_code="game_result_available" if g.get("_completion_persisted") else "game_finished",
        )
        return True
    if game_type_from_state(g) == ZILCH_GAME_TYPE and not zilch_spectating_available(g) and not helping:
        await close_with_error(
            websocket,
            "Zuschauen ist nur bei laufenden Zilch-Partien zu zweit möglich.",
            fatal=True,
        )
        return True
    if not helping and not _passphrase_matches(g, data):
        await close_with_error(websocket, "Falsche Passphrase")
        return True

    identity = session.auth_identity
    requested_name = (str(data.get("name") or "Gast").strip() or "Gast")[:64]
    if not identity and username_is_registered(requested_name):
        await close_with_error(
            websocket,
            "Dieser Spielername ist registriert. Bitte anmelden oder einen anderen Gastnamen verwenden.",
            fatal=True,
        )
        return True
    spectator_id = str(uuid.uuid4())[:6]
    spectator = {
        "id": spectator_id,
        "name": identity.username if identity else requested_name,
        "user_id": identity.user_id if identity else None,
        "ws": websocket,
        "_admin_help": helping,
    }
    if identity:
        spectator["achievement_rank"] = identity.achievement_rank
    session.player_id = None
    session.spectator_id = spectator_id
    session.is_spectator = True
    session.is_admin_help_spectator = helping
    g.setdefault("_spectators", []).append(spectator)

    await websocket.send_json({"spectator_id": spectator_id, "spectator": True})
    touch(g)
    try:
        notice = {"event": "joined", "name": spectator["name"]}
        if identity:
            notice["achievement_rank"] = identity.achievement_rank
        await broadcast(g, {"spectator": notice})
    except Exception:
        logger.debug("Could not broadcast spectator join", exc_info=True)
    await broadcast(g, {"scoreboard": snapshot(g)})
    return False


async def _rejoin_game(session: GameSocketSession, data: dict[str, Any], *, finalize_game=None) -> bool:
    g = session.game
    websocket = session.websocket
    if not _player_passphrase_matches(session, data):
        await close_with_error(websocket, "Falsche Passphrase")
        return True
    if g.get("_aborted"):
        await close_with_error(websocket, "Spiel ist bereits beendet", fatal=True)
        return True

    requested_id = str(data.get("player_id") or "")
    player = next(
        (p for p in g.get("_players", []) if str(p.get("id")) == requested_id),
        None,
    )
    if not player:
        await close_with_error(
            websocket,
            "Spieler-Sitzung nicht gefunden. Bitte der Partie neu beitreten oder zuschauen.",
            fatal=True,
        )
        return True

    if user_play_banned(player.get("user_id")):
        await close_with_error(websocket, "Dein Konto ist für das Spielen gesperrt. Details findest du im Konto.",
                               fatal=True, error_code="account_play_banned")
        return True

    expected_token = str(player.get("resume_token") or "")
    provided_token = str(data.get("resume_token") or "")
    identity = session.auth_identity
    account_matches = bool(
        identity and player.get("user_id") is not None and int(player["user_id"]) == identity.user_id
    )
    if not account_matches and (not expected_token or provided_token != expected_token):
        await close_with_error(
            websocket,
            "Wiederaufnahme abgelehnt. Die gespeicherte Spieler-Sitzung passt nicht.",
            fatal=True,
        )
        return True

    # The seat's exact account (never a historical progress owner) must still
    # be active; the check and the seat binding share the room fence.
    try:
        with room_lock(g):
            if g.get("_aborted") or not any(seat is player for seat in g.get("_players", [])):
                raise AdmissionError("admission_room_changed")
            verify_exact_account(g, player.get("user_id"))
            old_websocket = player.get("ws")
            if session.spectator_id:
                spectator_id = session.spectator_id
                g["_spectators"] = [
                    spectator
                    for spectator in g.get("_spectators", [])
                    if not (str(spectator.get("id")) == str(spectator_id) and spectator.get("ws") is websocket)
                ]
            player["ws"] = websocket
            clear_admin_away_on_rejoin(g, player.get("user_id"))
            if identity:
                player["achievement_rank"] = identity.achievement_rank
    except AdmissionError as exc:
        await close_with_error(websocket, _ADMISSION_MESSAGES.get(exc.code, exc.code), fatal=True,
                               error_code=exc.code)
        return True
    session.player_id = requested_id
    session.spectator_id = None
    session.is_spectator = False
    if old_websocket and old_websocket is not websocket:
        if game_type_from_state(g) in {DEFAULT_GAME_TYPE, HAUSDEPP_GAME_TYPE}:
            from .hausdepp_voice import voice_socket_disconnected

            await voice_socket_disconnected(GameSocketSession(old_websocket, g, identity), revoke=True)
        try:
            # Stop the previous device's auto-reconnect before closing it;
            # otherwise both browsers repeatedly reclaim the same seat.
            await close_with_error(
                old_websocket,
                "Das Spiel wurde auf einem anderen Gerät fortgesetzt.",
                fatal=True,
                code=1000,
                error_code="session_replaced",
            )
        except Exception:
            logger.debug("Could not close replaced WebSocket", exc_info=True)

    g["_manual_pause"] = False
    g["_manual_pause_by"] = None
    g["_manual_pause_by_name"] = None
    g["_manual_pause_at"] = None
    if not _offline_players(g):
        g["_resume_required"] = False
    if game_type_from_state(g) == ZILCH_GAME_TYPE and zilch_is_configured_solo_game(g):
        # A recovered/disconnected Solo run has no second connection to
        # release its pause. Its active-duration clock resumes only when its
        # authenticated human seat returns.
        resume_zilch_solo_timer(g)
    if not player.get("resume_token"):
        player["resume_token"] = uuid.uuid4().hex
    await websocket.send_json(
        {
            "player_id": requested_id,
            "resume_token": player["resume_token"],
            "resumed": True,
        }
    )
    if g.get("_finished"):
        # A client can reconnect in the short window between the immediate
        # terminal board snapshot and the later achievement synchronization.
        # The result is already final, but the authenticated/valid resume
        # session still deserves that terminal payload rather than a fatal
        # "Spiel ist bereits beendet" response.
        completion = g.get("_final_completion")
        await send_game_message(
            websocket,
            {
                "scoreboard": snapshot(g, requested_id),
                "achievement_unlocks": (
                    completion.get("achievement_unlocks", {}) if isinstance(completion, dict) else {}
                ),
                "achievement_rank_ups": (
                    completion.get("achievement_rank_ups", {}) if isinstance(completion, dict) else {}
                ),
                "finalization_pending": bool(g.get("_finalization_pending")),
            }
        )
        return False
    touch(g)
    await broadcast(g, {"scoreboard": snapshot(g)})
    if game_type_from_state(g) == ZILCH_GAME_TYPE:
        from .zilch_cpu_runner import maybe_schedule_cpu_turn

        maybe_schedule_cpu_turn(g, finalize_game=finalize_game)
    if game_type_from_state(g) == HAUSDEPP_GAME_TYPE:
        from .hausdepp_cpu_runner import maybe_schedule_cpu_turn

        maybe_schedule_cpu_turn(g, finalize_game=finalize_game)
    return False


async def disconnect_session(session: GameSocketSession) -> None:
    """Detach one player/spectator and publish resumable connection state."""
    g = session.game
    if game_type_from_state(g) in {DEFAULT_GAME_TYPE, HAUSDEPP_GAME_TYPE}:
        from .hausdepp_voice import voice_socket_disconnected

        await voice_socket_disconnected(session, revoke=bool(g.get("_aborted")))
    player_id = session.player_id
    spectator_id = session.spectator_id
    # The timeout lifecycle has already sent the one final room frame before
    # retiring an aborted game. Connections may close after that frame, but
    # their local cleanup must never emit a second scoreboard or spectator
    # notice into the otherwise terminal room.
    terminal_abort = bool(g.get("_aborted"))
    correction_cancelled = False
    superadmin_cancelled = False

    if player_id:
        owns_player_socket = False
        for player in g.get("_players", []):
            if player.get("id") == player_id:
                if player.get("ws") is session.websocket:
                    player["ws"] = None
                    owns_player_socket = True
                break
        if terminal_abort:
            return
        # A rejoin replaces the old socket before closing it. The old handler
        # must not pause or alter the newly attached player session.
        if owns_player_socket and player_id in g.get("_superadmins", {}):
            g.setdefault("_superadmins", {}).pop(player_id, None)
            touch(g)
            superadmin_cancelled = True
        if (
            owns_player_socket
            and g.get("_correction", {}).get("active")
            and g.get("_correction", {}).get("player_id") == player_id
        ):
            _clear_correction(g)
            touch(g)
            correction_cancelled = True
    elif spectator_id:
        spectators = g.get("_spectators", [])
        left_name = None
        left_spectator = None
        for index, spectator in enumerate(list(spectators)):
            if spectator.get("id") == spectator_id:
                left_name = spectator.get("name")
                left_spectator = spectator
                spectators.pop(index)
                break
        if terminal_abort:
            return
        try:
            if left_name:
                notice = {"event": "left", "name": left_name}
                if left_spectator and left_spectator.get("achievement_rank"):
                    notice["achievement_rank"] = left_spectator["achievement_rank"]
                await broadcast(g, {"spectator": notice})
        except Exception:
            logger.debug("Could not broadcast spectator departure", exc_info=True)

    if player_id and owns_player_socket and g.get("_started") and not g.get("_finished") and not g.get("_aborted"):
        if game_type_from_state(g) == ZILCH_GAME_TYPE and zilch_is_configured_solo_game(g):
            pause_zilch_solo_timer(g)
        g["_resume_required"] = True
        if game_type_from_state(g) == HAUSDEPP_GAME_TYPE and multiplayer_pause_reason(g):
            from .hausdepp_cpu_runner import stop_cpu_runner

            await stop_cpu_runner(str(g["_id"]))
        touch(g)
    if correction_cancelled or superadmin_cancelled or (player_id and owns_player_socket):
        try:
            await broadcast(g, {"scoreboard": snapshot(g)})
        except Exception:
            logger.debug("Could not broadcast disconnect snapshot", exc_info=True)
