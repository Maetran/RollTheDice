"""FastAPI application assembly, page routes and thin HTTP adapters."""

from __future__ import annotations

import asyncio
import logging
import os
import posixpath
import secrets
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, PlainTextResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from .abandoned_games import persist_abandoned_game
from .achievement_feed import AchievementDifficulty, list_zilch_achievement_feed
from .achievements import sync_achievements_for_users
from .active_games import delete_active_game, load_active_games, save_active_game
from .analytics import (
    configure_analytics_runtime,
    record_game_action,
    record_hausdepp_abort,
    record_http_request,
    request_agent_family,
    request_channel,
    request_traffic_excluded,
    start_analytics,
    stop_analytics,
)
from .api_account_merges import router as account_merges_router
from .api_admin_help import router as admin_help_router
from .api_allowlist import router as allowlist_router
from .api_analytics import require_analytics, trusted_country
from .api_analytics import router as analytics_router
from .api_auth import router as auth_router
from .api_avatars import router as avatars_router
from .api_engagement import router as engagement_router
from .api_features import router as features_router
from .api_friend_activity import router as friend_activity_router
from .api_game_activity import router as game_activity_router
from .api_hausdepp_favourite import router as hausdepp_favourite_router
from .api_moderation import router as moderation_router
from .api_observation import router as observation_router
from .api_passkeys import router as passkeys_router
from .api_releases import router as releases_router
from .api_users import abandonment_statistics_for_user
from .api_users import router as users_router
from .auth import (
    ensure_bootstrap_admin,
    promote_legacy_session_cookie,
    require_admin,
    require_csrf,
    require_user,
    resolve_session,
    validate_session_cookie_config,
    websocket_origin_allowed,
)
from .auth_protection import enforce_game_creation_rate_limit, validate_auth_protection_config
from .database import configure_database, database_schema_ready, session_scope, upgrade_database
from .deployment_notice import read_notice
from .email_delivery import validate_account_email_config
from .engagement import record_request_engagement
from .friend_activity import serve_friend_activity_websocket, shutdown_friend_activity
from .game_access import can_access_game, can_access_hausdepp, can_access_zilch_preview
from .game_history import (
    completed_game_type_for_id,
    delete_completed_game,
    import_legacy_leaderboards,
)
from .game_lifecycle import bound_revision
from .game_presentation import game_manifest_response
from .game_realtime import broadcast
from .game_registry import create_game_state, finalize_completed_game, project_game_progress
from .game_results import remove_deleted_game_from_files
from .game_snapshot import public_player_payload, refresh_game_achievement_ranks, snapshot
from .game_state import (
    TIMEOUT_SWEEP_INTERVAL_SECONDS,
    GameDict,
    _format_duration_hm,
    _offline_players,
    _passphrase_matches,
    _player_connected,
    games,
    multiplayer_pause_reason,
    pause_remaining_seconds,
    sweep_timeouts,
    timeout_seconds,
)
from .game_state import (
    new_game as _new_game,
)
from .game_types import (
    DEFAULT_GAME_TYPE,
    HAUSDEPP_GAME_TYPE,
    ZILCH_GAME_TYPE,
    game_type_from_state,
    normalize_game_type,
)
from .game_websocket import serve_game_websocket
from .http_cache import apply_cache_policy, read_static_asset_version
from .leaderboard_service import (
    build_leaderboard,
    game_from_leaderboard,
)
from .leaderboard_storage import LeaderboardFiles
from .lobby_chat import (
    LOBBY_CHAT_PURGE_INTERVAL_SECONDS,
    LobbyChatHub,
    lobby_chat_context,
    purge_expired_lobby_chat_messages,
    serve_lobby_chat_websocket,
)
from .models import User
from .passkey_reminders import router as passkey_reminders_router
from .passkeys import validate_passkey_config
from .product_hosts import (
    hausdepp_url,
    is_hausdepp_host,
    is_site_host,
    is_watten_host,
    is_zilch_host,
    safe_hausdepp_path,
    safe_zilch_path,
    site_origin,
    validate_product_host_config,
    zilch_origin,
    zilch_url,
)
from .public_discovery import public_rank_guide, public_suite_markup
from .public_roles import active_admin_user_ids, hydrate_admin_status
from .push_reminders import run_daily_reminder_scheduler
from .release_push import run_release_push_scheduler
from .security import normalize_username
from .site_seo import (
    HAUSDEPP_ORIGIN,
    PUBLIC_HAUSDEPP_IMAGE_PATHS,
    PUBLIC_SEO_PAGES,
    PUBLIC_WATTEN_DOCUMENTS,
    PUBLIC_WATTEN_IMAGE_PATHS,
    PUBLIC_ZILCH_IMAGE_PATHS,
    SITE_ORIGIN,
    WATTEN_ORIGIN,
    hausdepp_page_is_indexable,
    robots_document,
    sitemap_document,
    zilch_page_is_indexable,
)
from .versioning import current_version
from .watten_accounts import router as watten_accounts_router
from .watten_accounts import watten_account_action_page
from .watten_favorite_pages import router as watten_favorite_router
from .watten_invitations import router as watten_invitations_router
from .watten_pages import router as watten_pages_router
from .watten_progress_pages import router as watten_progress_router
from .watten_pwa import router as watten_pwa_router
from .watten_readiness import WattenReadinessMiddleware, watten_public_beta_enabled
from .watten_rematch import router as watten_rematch_router
from .web_push import (
    GAME_INVITE_PUSH_ACCOUNT_COOLDOWN_SECONDS,
    claim_game_invite_push,
    dispatch_game_invite_push,
    game_invite_account_cooldown_remaining,
    game_invite_cooldown_remaining,
    game_invite_push_recipients,
    mark_game_invite_push_sent,
    open_seat_invitation_error,
    validate_web_push_config,
    web_push_available,
)
from .zdwa_design import MODE_OWNER as ZDWA_DESIGN_MODE_OWNER
from .zdwa_design import configured_zdwa_design_mode, zdwa_design_available
from .zilch_achievements import (
    ZilchAchievementError,
    ZilchAchievementSyncError,
    acknowledge_zilch_award,
    acknowledge_zilch_rank_upgrade,
    get_zilch_achievement_profile,
    hydrate_zilch_achievement_ranks,
    pending_zilch_awards,
    recover_deleted_zilch_achievement_sources,
    recover_pending_zilch_achievement_evaluations,
    remove_zilch_result_from_achievements,
    resync_zilch_achievement_catalog,
    sync_zilch_cross_game_achievements_for_users,
    zilch_achievement_rank_legend_payload,
)
from .zilch_cpu_strategy import (
    ZILCH_CPU_BASELINE_POLICY,
    ZILCH_CPU_CONTINUATION_POLICY,
    ZILCH_CPU_EXPERIENCE_THRESHOLD,
    ZilchCpuStrategyError,
    validate_zilch_cpu_strategy,
)
from .zilch_engine import (
    ZILCH_BANK_MINIMUM,
    ZILCH_CONFIRMATION_MINIMUM,
    ZILCH_DICE_COUNT,
    ZILCH_RULESET_VERSION,
    ZILCH_TARGET_SCORE,
    ZILCH_THIRD_ROLL_MINIMUM,
    ZILCH_ZILCH_STREAK_PENALTY,
)
from .zilch_results import list_zilch_results_for_user, load_zilch_result_for_user
from .zilch_solo_objective import (
    ZILCH_SOLO_SPRINT_OBJECTIVE_ID,
    ZILCH_SOLO_SPRINT_OBJECTIVE_VERSION,
    validate_zilch_solo_objective_definition,
)
from .zilch_state import (
    ZILCH_CPU_MODE,
    ZILCH_SOLO_MODE,
    configure_zilch_cpu_game,
    configure_zilch_solo_game,
    repair_overcounted_zilch_solo_terminal_duration,
    validate_zilch_hvh_mode,
    zilch_expected_connection_count,
    zilch_expected_participant_count,
    zilch_participants,
    zilch_solo_objective_projection,
    zilch_spectating_available,
)
from .zilch_statistics import (
    ZilchStatisticsInputError,
    get_zilch_leaderboard,
    get_zilch_personal_statistics,
    list_zilch_leaderboard_categories,
    zilch_cpu_completed_experience,
)

# Retained as a small backwards-compatible module export for existing focused
# logic tests and integrations that historically imported ``app.main.new_game``.
new_game = _new_game

logger = logging.getLogger(__name__)


async def _close_terminal_connections(game: GameDict) -> None:
    """Close every live room socket after its terminal frame.

    A terminal room has no resumable room behind it. Leaving a ``receive_json``
    loop open would otherwise retain its session, connection reservation and a
    client-side reconnect loop after the game has left the registry.
    """
    from .hausdepp_voice import refresh_voice_game

    await refresh_voice_game(game)
    closed: set[int] = set()
    sockets: list[object] = []
    for participant in [*game.get("_players", []), *game.get("_spectators", [])]:
        websocket = participant.get("ws")
        # Break the game-to-socket reference even if a broken peer takes too
        # long to acknowledge the close frame. The session's terminal cleanup
        # deliberately avoids any follow-up room broadcast.
        participant["ws"] = None
        if websocket is not None:
            sockets.append(websocket)
    # An accepted connection only appears here until its first join/rejoin/
    # spectate action. It must be closed too, but never receives a scoreboard
    # because it has not yet earned room-state visibility.
    live_sockets = game.pop("_live_sockets", [])
    if isinstance(live_sockets, list):
        sockets.extend(live_sockets)
    for websocket in sockets:
        if id(websocket) in closed:
            continue
        closed.add(id(websocket))
        try:
            # The terminal scoreboard already carries the human-readable
            # reason. A normal close lets every receive loop detach through
            # its ordinary ``finally`` block without another room broadcast.
            await websocket.close(code=1000)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("Could not close terminal socket for game %s", game.get("_id"), exc_info=True)


async def _stop_retired_cpu_runner(game_id: str) -> None:
    """Cancel a delayed CPU turn before discarding its terminal room."""
    try:
        from .zilch_cpu_runner import stop_cpu_runner

        await stop_cpu_runner(game_id)
        from .hausdepp_cpu_runner import stop_cpu_runner as stop_hausdepp_cpu_runner

        await stop_hausdepp_cpu_runner(game_id)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception("Could not stop CPU runner for retired game %s", game_id)


def _persist_abandonment(game: GameDict) -> bool:
    """Write terminal abandonment accounting and retain failures for retry."""
    result = persist_abandoned_game(
        game,
        aborted_by_player_id=game.get("_aborted_by_player_id"),
    )
    if result.succeeded or result.status == "skipped":
        # ``skipped`` is terminally safe for cancelled lobbies and guest-only
        # rooms. A started account table has a durable aggregate at this point.
        game["_abandonment_accounted"] = True
        return True
    # Preserve the complete terminal room snapshot for startup recovery. This
    # makes a transient accounting error retriable instead of silently losing a
    # public statistic when the in-memory room is retired.
    save_active_game(game)
    logger.error("Could not persist abandoned game %s: %s", result.game_id, result.reason or result.status)
    return False


async def _retire_manual_abort(game: GameDict) -> None:
    """Close and remove any manually abandoned room after its terminal frame."""
    record_hausdepp_abort(game)
    game_id = str(game.get("_id") or "")
    accounted = _persist_abandonment(game)
    try:
        await _stop_retired_cpu_runner(game_id)
    finally:
        await _close_terminal_connections(game)
        if accounted and not game.get("_hausdepp_rematch_source_pending"):
            # Fenced to this retired object's own row revision.
            delete_active_game(game_id, expected_revision=bound_revision(game))
        if game_id and games.get(game_id) is game:
            games.pop(game_id, None)


async def _retire_manual_zilch_abort(game: GameDict) -> None:
    """Compatibility entry point for existing Zilch lifecycle callers."""
    await _retire_manual_abort(game)


async def _publish_timeout_abort(game: GameDict) -> None:
    """Deliver one terminal timeout frame, then retire the transient room."""
    record_hausdepp_abort(game)
    game_id = str(game.get("_id") or "")
    # Claim publication before the first await. A synchronous HTTP sweep or a
    # direct snapshot may already have changed the state, but must not leave it
    # pending forever or duplicate the terminal frame.
    game["_timeout_abort_pending"] = False
    # An automatic expiry never attributes an active abandonment to anyone.
    game["_abandonment_accounted"] = True
    # CPU moves are guarded against terminal state too, but an already sleeping
    # runner should not remain around until its presentation delay elapses.
    await _stop_retired_cpu_runner(game_id)
    try:
        await broadcast(game, {"scoreboard": snapshot(game)})
    except Exception:
        # Transport failure never revives the terminal room in memory.
        logger.exception("Could not publish inactivity timeout for game %s", game_id)
    finally:
        await _close_terminal_connections(game)
        if not game.get("_hausdepp_rematch_source_pending"):
            delete_active_game(game_id, expected_revision=bound_revision(game))
        # Existing sockets retain their object long enough to render the final
        # frame, then their normal disconnect cleanup releases transport
        # state. New joins must not revive a room whose one-hour lifetime has
        # ended, and the in-memory registry must not grow with stale games.
        if game_id and games.get(game_id) is game:
            games.pop(game_id, None)


async def _sweep_timeout_aborts() -> int:
    """Apply due timeouts and publish every newly terminal room once."""
    expired = sweep_timeouts()
    for game in expired:
        await _publish_timeout_abort(game)
    from .watten_websocket import sweep_watten_games

    return len(expired) + await sweep_watten_games()


async def _run_timeout_sweeper(
    stop_event: asyncio.Event,
    *,
    interval_seconds: float = TIMEOUT_SWEEP_INTERVAL_SECONDS,
) -> None:
    """Expire rooms and revoked editor locks without relying on browser traffic."""
    from .game_ws_admin import release_revoked_superadmin_locks

    interval = max(1.0, float(interval_seconds))
    while not stop_event.is_set():
        try:
            await _sweep_timeout_aborts()
            for game in list(games.values()):
                if game.get("_superadmins"):
                    await release_revoked_superadmin_locks(game)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Could not sweep inactive games")
        if stop_event.is_set():
            return
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval)
        except asyncio.TimeoutError:
            continue


async def _run_lobby_chat_history_purger(
    stop_event: asyncio.Event,
    *,
    interval_seconds: float = LOBBY_CHAT_PURGE_INTERVAL_SECONDS,
) -> None:
    """Permanently remove lobby-chat rows as soon as their three days expire."""
    interval = max(1.0, float(interval_seconds))
    while not stop_event.is_set():
        try:
            deleted = purge_expired_lobby_chat_messages()
            if deleted:
                logger.info("Deleted %s expired lobby-chat events", deleted)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Could not purge expired lobby-chat events")
        if stop_event.is_set():
            return
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval)
        except asyncio.TimeoutError:
            continue


async def _run_observation_purger(stop_event: asyncio.Event) -> None:
    """Expire recordings even when nobody visits the admin interface."""
    from .observation import prune_recordings

    while not stop_event.is_set():
        try:
            with session_scope() as db:
                prune_recordings(db)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Could not purge expired game observations")
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=3600)
        except asyncio.TimeoutError:
            continue

# ---------------- Pfade robust auflösen (static/ und data/) ----------------
HERE = Path(__file__).resolve().parent  # .../RollTheDice/app
BASE = HERE.parent  # .../RollTheDice

# Kandidaten für 'static'
STATIC_CANDIDATES = [
    BASE / "static",  # .../RollTheDice/static  (Repo-Root)
    HERE / "static",  # .../RollTheDice/app/static
    Path.cwd() / "static",  # aktuelles Arbeitsverzeichnis
]
STATIC_DIR = next((p for p in STATIC_CANDIDATES if p.exists()), None)
if not STATIC_DIR:
    raise RuntimeError("Kein 'static' Ordner gefunden. Erwartete Orte: " + ", ".join(str(p) for p in STATIC_CANDIDATES))

STATIC_ASSET_VERSION = read_static_asset_version(STATIC_DIR)
APPLE_TOUCH_ICON_PATHS = frozenset({"/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"})

# Kandidaten für 'data' (Leaderboard/Stats)
DATA_CANDIDATES = [
    BASE / "data",  # .../RollTheDice/data  (empfohlen)
    HERE / "data",  # .../RollTheDice/app/data
]
DATA_DIR = next((p for p in DATA_CANDIDATES if p.exists()), HERE)
DATA_DIR.mkdir(parents=True, exist_ok=True)

LEADERBOARD_FILES = LeaderboardFiles.in_directory(DATA_DIR)

# Neue persistente Benutzer- und Spieldatenbank. Die eigentliche Migration
# läuft beim App-Start, damit reine Logiktests weiterhin ohne Startup-Hook
# ausgeführt werden können.
configure_database(DATA_DIR)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    upgrade_database(BASE)
    purge_expired_lobby_chat_messages()
    validate_auth_protection_config()
    validate_account_email_config()
    validate_session_cookie_config()
    validate_product_host_config()
    validate_passkey_config()
    validate_web_push_config()
    ensure_bootstrap_admin()
    from .owner_bootstrap import ensure_configured_founder
    ensure_configured_founder()
    import_legacy_leaderboards(LEADERBOARD_FILES.legacy_paths())
    games.update(load_active_games())
    # Expire recovered rooms before any CPU runner can resume a turn.  Without
    # this ordering a stale state could be touched by a newly scheduled task
    # before the one-hour timeout was evaluated.
    await _sweep_timeout_aborts()
    _recover_terminal_completed_games()
    # This is deliberately not a historical CompletedGame scan.  It retries
    # only work rows registered by a post-rollout Zilch finalizer after a
    # transient achievement-storage failure.
    try:
        recovery = recover_pending_zilch_achievement_evaluations()
        if recovery.get("failed"):
            logger.warning("Some pending Zilch achievement evaluations remain: %s", recovery["failed"])
        # A result may have been durably written just before shutdown while
        # its award evaluation was still pending.  The first terminal pass
        # above leaves that active terminal in place; this second pass can now
        # complete its idempotent finalizer in the same startup.
        if recovery.get("completed"):
            _recover_terminal_completed_games()
    except ZilchAchievementSyncError:
        logger.exception("Could not recover pending Zilch achievement evaluations")
    # This is a tombstone-only repair pass.  It cannot discover or award a
    # historic result: it merely removes stale private evidence after a
    # completed Zilch result was already administratively deleted.
    try:
        tombstone_recovery = recover_deleted_zilch_achievement_sources()
        if tombstone_recovery.get("failed"):
            logger.warning("Some deleted Zilch achievement sources remain: %s", tombstone_recovery["failed"])
    except ZilchAchievementSyncError:
        logger.exception("Could not recover deleted Zilch achievement sources")
    # Catalog changes are projected once from the explicit evidence boundary.
    # This startup gate is atomic and never scans the general result table, so
    # every account sees the same points/rank rollout before requests are served.
    catalog_resync = resync_zilch_achievement_catalog()
    if catalog_resync.get("status") == "resynchronized":
        logger.info("Resynchronized Zilch achievement catalog: %s", catalog_resync)
    # CPU tasks are deliberately process-local.  Their eligibility is derived
    # from the recovered authoritative state, never serialized alongside a
    # timer or a fake connection.
    from .zilch_cpu_runner import resume_cpu_games, stop_cpu_runners

    await resume_cpu_games(games, finalize_game=_finalize_and_log_results)
    from .hausdepp_cpu_runner import resume_cpu_games as resume_hausdepp
    from .hausdepp_cpu_runner import stop_cpu_runners as stop_hausdepp

    await resume_hausdepp(games, finalize_game=_finalize_and_log_results)
    from .watten_cpu_runtime import resume_cpu_games as resume_watten
    from .watten_cpu_runtime import stop_cpu_runners as stop_watten

    await resume_watten(games)
    timeout_sweeper_stop = asyncio.Event()
    timeout_sweeper = asyncio.create_task(
        _run_timeout_sweeper(timeout_sweeper_stop),
        name="active-game-timeout-sweeper",
    )
    lobby_chat_purger_stop = asyncio.Event()
    lobby_chat_purger = asyncio.create_task(
        _run_lobby_chat_history_purger(lobby_chat_purger_stop),
        name="lobby-chat-history-purger",
    )
    observation_purger = asyncio.create_task(_run_observation_purger(lobby_chat_purger_stop),
                                             name="game-observation-purger")
    reminder_stop = asyncio.Event()
    reminder_scheduler = asyncio.create_task(run_daily_reminder_scheduler(reminder_stop), name="daily-push-reminders")
    release_scheduler = asyncio.create_task(run_release_push_scheduler(reminder_stop), name="release-push-notifications")
    from .admin_help import run_admin_help_scheduler

    admin_help_scheduler = asyncio.create_task(run_admin_help_scheduler(reminder_stop), name="admin-help")
    owns_analytics = await start_analytics()
    try:
        yield
    finally:
        timeout_sweeper_stop.set()
        lobby_chat_purger_stop.set()
        reminder_stop.set()
        timeout_sweeper.cancel()
        lobby_chat_purger.cancel()
        observation_purger.cancel()
        reminder_scheduler.cancel()
        release_scheduler.cancel()
        admin_help_scheduler.cancel()
        await stop_watten()
        await asyncio.gather(timeout_sweeper, lobby_chat_purger, observation_purger, reminder_scheduler, release_scheduler,
                             admin_help_scheduler, return_exceptions=True)
        await stop_cpu_runners()
        await stop_hausdepp()
        from .hausdepp_voice import stop_voice

        await stop_voice()
        await shutdown_friend_activity()
        if owns_analytics:
            await stop_analytics()


app = FastAPI(lifespan=lifespan, version=current_version())


app.include_router(auth_router)
app.include_router(features_router)
app.include_router(observation_router)
app.include_router(passkeys_router)
app.include_router(passkey_reminders_router)
app.include_router(releases_router)
app.include_router(account_merges_router)
app.include_router(allowlist_router)
app.include_router(avatars_router)
app.include_router(engagement_router)
app.include_router(friend_activity_router)
app.include_router(game_activity_router)
app.include_router(hausdepp_favourite_router)
app.include_router(users_router)
app.include_router(admin_help_router)
app.include_router(moderation_router)
app.include_router(analytics_router)
app.include_router(watten_accounts_router)
app.include_router(watten_pwa_router)
app.include_router(watten_pages_router)
app.include_router(watten_progress_router)
app.include_router(watten_favorite_router)
app.include_router(watten_rematch_router)
app.include_router(watten_invitations_router)

LEGACY_PAGE_PATHS = {
    "/static/index.html": "/",
    "/static/rules.html": "/regeln",
    "/static/players.html": "/spieler",
    "/static/ranks.html": "/rangabzeichen",
    "/static/account.html": "/konto",
    "/static/admin.html": "/admin",
    "/static/dashboard.html": "/admin/dashboard",
    "/static/offline.html": "/offline",
}


def _legacy_page_target(request: Request) -> str | None:
    """Map old static HTML links to their public page routes."""
    path = request.url.path
    target = LEGACY_PAGE_PATHS.get(path)
    consumed: set[str] = set()
    if path == "/static/room.html":
        game_id = str(request.query_params.get("game_id") or "").strip()
        if not game_id:
            return "/"
        spectator = request.query_params.get("spectator") == "1"
        target = f"/spiel/{quote(game_id, safe='')}" + ("/zuschauen" if spectator else "")
        consumed.update({"game_id", "spectator"})
    elif path == "/static/profile.html":
        username = str(request.query_params.get("user") or "").strip()
        target = f"/spieler/{quote(username, safe='')}" if username else "/spieler"
        consumed.add("user")
    elif path == "/static/game_view.html":
        game_id = str(request.query_params.get("id") or "").strip()
        target = f"/ergebnis/{quote(game_id, safe='')}" if game_id else "/ergebnis"
        consumed.add("id")
    if not target:
        return None
    remaining = [(key, value) for key, value in request.query_params.multi_items() if key not in consumed]
    return f"{target}?{urlencode(remaining)}" if remaining else target


@app.middleware("http")
async def response_cache_policy(request: Request, call_next):
    """Redirect legacy pages and apply the shared HTTP cache contract."""
    zilch_host = is_zilch_host(request)
    if zilch_host and (request.url.path == "/zilch" or request.url.path.startswith("/zilch/")):
        clean_path = request.url.path.removeprefix("/zilch") or "/"
        candidate = clean_path + (f"?{request.url.query}" if request.url.query else "")
        target = safe_zilch_path(candidate)
        response = RedirectResponse(
            target,
            status_code=308,
            headers={
                "Cache-Control": "no-store",
                "X-Robots-Tag": "noindex, nofollow",
            },
        )
        return response
    # ``zilch.html`` is an implementation artifact used by the protected
    # routes below.  Unlike public static assets, it must never become a
    # second, unauthenticated page entry point through the static mount.
    # StaticFiles resolves decoded dot segments and repeated separators before
    # looking up a file. Match that canonical path so aliases cannot bypass
    # private document guards, including on case-insensitive filesystems.
    static_guard_path = posixpath.normpath(request.url.path).casefold()
    if static_guard_path == "/static/dashboard.html":
        return RedirectResponse(
            "/admin/dashboard", status_code=308,
            headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"},
        )
    if static_guard_path in {
        "/static/hausdepp.html",
        "/static/hausdepp-lobby.html",
        "/static/hausdepp-rules.html",
        "/static/hausdepp-account.html",
        "/static/hausdepp-login.html",
        "/static/hausdepp-settings.html",
        "/static/hausdepp-email-action.html",
        "/static/hausdepp-leaderboard.html",
        "/static/zilch.html",
        "/static/zilch-login.html",
        "/static/zilch-lobby.html",
        "/static/zilch-rules.html",
        "/static/offline-play.html",
        "/static/dashboard-denied.html",
        "/static/watten-account.html",
        "/static/watten-game.html",
        "/static/watten-lobby.html",
        "/static/watten-public-rules.html",
        "/static/watten-rules.html",
        "/static/watten-progress.html",
        "/static/watten-email-action.html",
        "/static/watten-manifest.webmanifest",
        "/static/watten-manifest-en.webmanifest",
        "/static/watten-sw.js",
    }:
        headers = {"Cache-Control": "no-store"}
        if zilch_host or static_guard_path.startswith(("/static/hausdepp", "/static/watten")):
            headers["X-Robots-Tag"] = "noindex, nofollow"
        return Response(status_code=404, headers=headers)
    legacy_target = _legacy_page_target(request)
    if legacy_target:
        response = RedirectResponse(legacy_target, status_code=308)
    else:
        response = await call_next(request)
    apply_cache_policy(request, response, asset_version=STATIC_ASSET_VERSION)
    if (request.url.path == "/hausdepp" or request.url.path.startswith("/hausdepp/")
            or request.url.path.startswith("/api/hausdepp/")
            or (is_hausdepp_host(request) and not request.url.path.startswith("/static/")
                and request.url.path not in APPLE_TOUCH_ICON_PATHS)
            or request.url.path in {"/hausdepp-manifest.webmanifest", "/hausdepp-manifest-en.webmanifest", "/hausdepp-sw.js"}):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
    public_zilch_document = bool(
        zilch_host
        and can_access_zilch_preview(None)
        and zilch_page_is_indexable(request.url.path)
    )
    public_zilch_image = bool(
        zilch_host
        and can_access_zilch_preview(None)
        and request.url.path in PUBLIC_ZILCH_IMAGE_PATHS
        and (
            response.status_code == 304
            or (
                response.status_code in {200, 206}
                and response.headers.get("content-type", "").startswith("image/")
            )
        )
    )
    if (
        zilch_host
        and request.url.path not in {"/robots.txt", "/sitemap.xml"}
        and not public_zilch_document
        and not public_zilch_image
    ):
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
    if public_zilch_document:
        # The Zilch origin owns its two indexable documents. A response-level
        # canonical also keeps the SPA shell honest when a crawler reaches the
        # clean subdomain route directly rather than through its HTML head.
        response.headers["Link"] = f'<{zilch_url(request.url.path)}>; rel="canonical"'
    elif not zilch_host and not is_hausdepp_host(request) and not is_watten_host(request) and response.status_code == 200:
        public_page = next((page for page in PUBLIC_SEO_PAGES
                            if page.origin == SITE_ORIGIN and page.path == request.url.path), None)
        if public_page is not None:
            response.headers["Link"] = f'<{public_page.canonical_url}>; rel="canonical"'
    public_hausdepp_document = bool(
        hausdepp_page_is_indexable(request.url.path) and not is_watten_host(request) and response.status_code == 200
        and response.headers.get("content-type", "").startswith("text/html")
    )
    public_hausdepp_image = bool(
        is_hausdepp_host(request) and request.url.path in PUBLIC_HAUSDEPP_IMAGE_PATHS
        and (response.status_code == 304 or (response.status_code in {200, 206}
             and response.headers.get("content-type", "").startswith("image/")))
    )
    if public_hausdepp_document or public_hausdepp_image:
        if "X-Robots-Tag" in response.headers:
            del response.headers["X-Robots-Tag"]
        if public_hausdepp_document:
            response.headers["Link"] = f'<{HAUSDEPP_ORIGIN}{request.url.path}>; rel="canonical"'
    if is_watten_host(request):
        public_document = (watten_public_beta_enabled(request) and request.url.path in PUBLIC_WATTEN_DOCUMENTS
                           and response.status_code == 200
                           and response.headers.get("content-type", "").startswith("text/html"))
        public_image = (watten_public_beta_enabled(request) and request.url.path in PUBLIC_WATTEN_IMAGE_PATHS
                        and (response.status_code == 304 or (response.status_code in {200, 206}
                             and response.headers.get("content-type", "").startswith("image/"))))
        if public_document or public_image:
            if "X-Robots-Tag" in response.headers:
                del response.headers["X-Robots-Tag"]
        elif request.url.path not in {"/robots.txt", "/sitemap.xml"}:
            response.headers["X-Robots-Tag"] = "noindex, nofollow"
    return response


def _record_request_traffic(request: Request, status_code: int) -> None:
    """Only bounded aggregate categories reach the nonblocking counter."""
    try:
        if not request_traffic_excluded(request.url.path):
            record_http_request(
                trusted_country(request), status_code,
                agent_family=request_agent_family(request.headers.get("user-agent", "")),
                channel=request_channel(request.url.path),
            )
    except Exception:
        # Telemetry cannot break a response, even during startup or shutdown.
        logger.debug("Could not record aggregate request traffic", exc_info=True)


@app.middleware("http")
async def response_request_traffic(request: Request, call_next):
    """Wrap cache/redirect handling so all application HTTP responses count."""
    try:
        response = await call_next(request)
    except Exception:
        _record_request_traffic(request, 500)
        raise
    _record_request_traffic(request, response.status_code)
    return response


# Close the staged host before HTTP-only redirects, static aliases and sockets.
app.add_middleware(WattenReadinessMiddleware)


# Static korrekt mounten – jetzt existiert app
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


# Manifest (am Root-Pfad) mit korrektem MIME-Type ausliefern
@app.get("/manifest.webmanifest", include_in_schema=False)
def manifest(request: Request):
    if is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    # liegt im Repo-Root neben Dockerfile / README
    return game_manifest_response(BASE / "manifest.webmanifest", "zdwa")


@app.get("/manifest-en.webmanifest", include_in_schema=False)
def manifest_en(request: Request):
    if is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return game_manifest_response(BASE / "manifest-en.webmanifest", "zdwa")


@app.get("/zilch-manifest.webmanifest", include_in_schema=False)
def zilch_manifest(request: Request):
    if not is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return game_manifest_response(BASE / "zilch-manifest.webmanifest", "zilch")


@app.get("/zilch-manifest-en.webmanifest", include_in_schema=False)
def zilch_manifest_en(request: Request):
    if not is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return game_manifest_response(BASE / "zilch-manifest-en.webmanifest", "zilch")


@app.get("/hausdepp-manifest.webmanifest", include_in_schema=False)
@app.get("/hausdepp-manifest-en.webmanifest", include_in_schema=False)
def hausdepp_manifest(request: Request):
    """Public installation metadata contains no account or game information."""
    filename = "hausdepp-manifest-en.webmanifest" if request.url.path.endswith("-en.webmanifest") else "hausdepp-manifest.webmanifest"
    return game_manifest_response(BASE / filename, "hausdepp", headers={"X-Robots-Tag": "noindex, nofollow"})


@app.get("/hausdepp-sw.js", include_in_schema=False)
def hausdepp_service_worker(request: Request):
    """The worker may control Hausdepp paths, never another game's root."""
    return FileResponse(str(STATIC_DIR / "hausdepp-sw.js"), media_type="text/javascript",
                        headers={"Cache-Control": "no-cache, no-store, must-revalidate",
                                 "Service-Worker-Allowed": "/hausdepp", "X-Robots-Tag": "noindex, nofollow"})


# Service Worker (Root-Scope) ausliefern
@app.get("/sw.js", include_in_schema=False)
def service_worker(request: Request):
    if is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return FileResponse(
        str(STATIC_DIR / "sw.js"),
        media_type="text/javascript",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.get("/zilch-sw.js", include_in_schema=False)
def zilch_service_worker(request: Request):
    """Serve Zilch's isolated, network-only root-scoped worker."""
    if not is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return FileResponse(
        str(STATIC_DIR / "zilch-sw.js"),
        media_type="text/javascript",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.get("/favicon.ico", include_in_schema=False)
def favicon(request: Request):
    """Use the product-specific favicon on each canonical origin."""
    if is_watten_host(request):
        icon = STATIC_DIR / "watten" / "icons" / "watten-icon-32.png"
    elif is_hausdepp_host(request):
        icon = STATIC_DIR / "icons" / "hausdepp-icon-32.png"
    else:
        icon = STATIC_DIR / "icons" / "zilch-icon-32.png" if is_zilch_host(request) else STATIC_DIR / "favicon.png"
    return FileResponse(str(icon), media_type="image/png")


@app.api_route("/apple-touch-icon.png", methods=["GET", "HEAD"], include_in_schema=False)
@app.api_route("/apple-touch-icon-precomposed.png", methods=["GET", "HEAD"], include_in_schema=False)
def apple_touch_icon(request: Request):
    """Serve Apple's anonymous root discovery aliases with fixed product art."""
    if is_watten_host(request):
        return FileResponse(str(STATIC_DIR / "watten" / "icons" / "watten-icon-180.png"),
                            media_type="image/png", headers={"Cache-Control": "no-cache, must-revalidate"})
    filename = ("hausdepp-apple-touch-icon-180-v2.png" if is_hausdepp_host(request)
                else "zilch-apple-touch-icon-180.png" if is_zilch_host(request)
                else "apple-touch-icon-180.png")
    return FileResponse(str(STATIC_DIR / "icons" / filename), media_type="image/png",
                        headers={"Cache-Control": "no-cache, must-revalidate", "X-Robots-Tag": "noindex, nofollow"})


@app.get("/robots.txt", include_in_schema=False, response_class=PlainTextResponse)
def robots_txt(request: Request) -> str:
    """Expose crawler rules and the canonical sitemap location."""
    if is_watten_host(request):
        return robots_document(origin=WATTEN_ORIGIN) if watten_public_beta_enabled(request) else "User-agent: *\nDisallow: /\n"
    if is_hausdepp_host(request):
        return robots_document(origin=HAUSDEPP_ORIGIN)
    if is_zilch_host(request):
        # A preview rollback must not accidentally advertise a sitemap that
        # contains the future public Zilch documents. Once public access is
        # explicitly enabled, the same origin owns its canonical crawl surface.
        if not can_access_zilch_preview(None):
            return "User-agent: *\nDisallow: /\n"
        return robots_document(origin=zilch_origin())
    return robots_document()


@app.get("/sitemap.xml", include_in_schema=False)
def sitemap_xml(request: Request) -> Response:
    """List the stable public pages that are useful in search results."""
    if is_watten_host(request):
        if not watten_public_beta_enabled(request):
            return Response(status_code=404, headers={"Cache-Control": "no-store"})
        return Response(content=sitemap_document(origin=WATTEN_ORIGIN), media_type="application/xml")
    if is_hausdepp_host(request):
        return Response(content=sitemap_document(origin=HAUSDEPP_ORIGIN), media_type="application/xml")
    if is_zilch_host(request):
        if not can_access_zilch_preview(None):
            return Response(status_code=404, headers={"Cache-Control": "no-store"})
        return Response(content=sitemap_document(origin=zilch_origin()), media_type="application/xml")
    return Response(content=sitemap_document(origin=site_origin()), media_type="application/xml")


def _page(filename: str, request: Request | None = None) -> Response:
    if request is not None:
        content = (STATIC_DIR / filename).read_text(encoding="utf-8")
        if filename == "ranks.html":
            content = public_rank_guide(content)
        return Response(public_suite_markup(content, request), media_type="text/html",
                        headers={"Cache-Control": "no-cache, must-revalidate"})
    return FileResponse(
        str(STATIC_DIR / filename),
        headers={"Cache-Control": "no-cache, must-revalidate"},
    )


def _private_account_action_page(request: Request, filename: str) -> Response:
    """Serve a short-lived account-action page only from the fixed apex.

    These pages load no shell and never ask ``/api/auth/me``, so the document
    itself says whether the ZDWA 2026 design may be shown. Their inline head
    script combines that with the choice remembered in this browser before the
    first paint. Only ``owner`` mode needs the session to decide.
    """
    if "watten" in request.query_params.getlist("app"):
        action = {"registration-confirm.html": "registration", "password-forgot.html": "forgot",
                  "password-reset.html": "reset", "email-confirm.html": "confirm-email"}[filename]
        return watten_account_action_page(request, action)
    if is_hausdepp_host(request) or ((is_site_host(request) or is_zilch_host(request)) and request.query_params.get("app") == "hausdepp"):
        action = {"registration-confirm.html": "registration", "password-forgot.html": "forgot",
                  "password-reset.html": "reset", "email-confirm.html": "confirm-email"}[filename]
        content = (STATIC_DIR / "hausdepp-email-action.html").read_text(encoding="utf-8").replace("{action}", action)
        return Response(content, media_type="text/html", headers={
            "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer",
        })
    if not is_site_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    identity = resolve_session(request) if configured_zdwa_design_mode() == ZDWA_DESIGN_MODE_OWNER else None
    available = "true" if zdwa_design_available(identity) else "false"
    content = (STATIC_DIR / filename).read_text(encoding="utf-8")
    content = content.replace("<html ", f'<html data-design-available="{available}" ', 1)
    return Response(
        content,
        media_type="text/html",
        headers={
            "Cache-Control": "no-store",
            "X-Robots-Tag": "noindex, nofollow",
            "Referrer-Policy": "no-referrer",
        },
    )


ZDWA_PWA_BRIDGE_PREFIX = "/zdwa"
_GAME_SWITCH_QUERY_KEY = "game_switch_from"


def _consume_game_switch_marker(request: Request, *, target: str) -> RedirectResponse | None:
    """Award a completed game switch only on its matching destination route."""
    expected_source = {"zdwa": "zilch", "zilch": "zdwa"}.get(target)
    # Starlette always supplies ``query_string`` for real ASGI requests.  The
    # explicit guard also keeps direct route callers with a minimal request
    # scope on the ordinary, no-marker path.
    if not request.scope.get("query_string"):
        return None
    query_params = request.query_params
    if query_params.get(_GAME_SWITCH_QUERY_KEY) != expected_source:
        return None
    record_request_engagement(request, "game_switcher_used")
    query = [
        (key, value)
        for key, value in query_params.multi_items()
        if key != _GAME_SWITCH_QUERY_KEY
    ]
    destination = request.url.path
    if query:
        destination = f"{destination}?{urlencode(query)}"
    return RedirectResponse(
        destination,
        status_code=303,
        headers={"Cache-Control": "no-store"},
    )


def _embedded_zdwa_pwa_page(filename: str, *, product: str = "zilch") -> Response:
    """Serve a ZDWA document inside the installed Zilch PWA's origin.

    iOS turns a cross-subdomain navigation from an installed PWA into a
    browser sheet. The narrow, noindex bridge keeps normal ZDWA navigation on
    the established Apex but gives the installed Zilch app an equivalent
    same-origin document route. It deliberately retains the Zilch manifest
    and Zilch worker, whose online pages stay network-only, rather than
    attempting to register the Apex worker on the wrong host.
    """
    content = (STATIC_DIR / filename).read_text(encoding="utf-8")
    if filename == "dashboard.html":
        # Mission Control deliberately has no shell bundle/link observer.
        # Its two document exits still need the same-origin bridge paths.
        content = content.replace('href="/"', 'href="/zdwa"').replace('href="/konto"', 'href="/zdwa/konto"')
    if filename == "ranks.html":
        content = public_rank_guide(content)
    content = content.replace(
        "<html ",
        '<html data-zdwa-pwa-bridge="true" ',
        1,
    )
    if product == "hausdepp":
        # Apple uses this explicit link before manifest icons, including when
        # an installed Hausdepp app visits its same-origin suite bridge.
        content = content.replace("/static/icons/apple-touch-icon-180.png",
                                  "/static/icons/hausdepp-apple-touch-icon-180-v2.png")
        if filename == "zilch-login.html":
            content = content.replace("/static/icons/zilch-apple-touch-icon-180.png",
                                      "/static/icons/hausdepp-apple-touch-icon-180-v2.png")
        content = content.replace('rel="apple-touch-icon"', 'rel="apple-touch-icon" type="image/png"', 1)
        content = content.replace("</head>", '<link rel="preload" as="image" type="image/png" '
                                  f'href="/static/icons/hausdepp-apple-touch-icon-180-v2.png?v={STATIC_ASSET_VERSION}">\n</head>', 1)
    credentials = 'crossorigin="use-credentials" ' if product == "hausdepp" else ""
    content = content.replace(
        '<link rel="manifest" href="/manifest.webmanifest',
        f'<link rel="manifest" data-pwa-product="{product}" {credentials}href="/{product}-manifest.webmanifest',
        1,
    )
    if filename in {"dashboard.html", "dashboard-denied.html", "zilch-login.html"}:
        content = content.replace("</head>", f'<link rel="manifest" data-pwa-product="{product}" {credentials}'
                                  f'href="/{product}-manifest.webmanifest?v={STATIC_ASSET_VERSION}">\n</head>', 1)
    content = content.replace(
        "</head>",
        '  <meta name="robots" content="noindex, nofollow">\n</head>',
        1,
    )
    return Response(
        content=content,
        media_type="text/html",
        headers={"Cache-Control": "no-cache, must-revalidate"},
    )


def _bridge_path_segment(path: str, prefix: str, *, suffix: str = "") -> str | None:
    """Return one decoded bridge path segment, rejecting nested routes."""
    if not path.startswith(prefix):
        return None
    segment = path.removeprefix(prefix)
    if suffix and segment.endswith(suffix):
        segment = segment.removesuffix(suffix)
    return segment if segment and "/" not in segment else None


def _serve_zilch_pwa_zdwa_bridge(request: Request, path: str = "") -> Response:
    """Map the finite ZDWA document surface onto Zilch's PWA origin."""
    hausdepp_host = is_hausdepp_host(request)
    watten_host = is_watten_host(request) and watten_public_beta_enabled(request)
    if not is_zilch_host(request) and not hausdepp_host and not watten_host:
        raise HTTPException(status_code=404, detail="not_found")

    product = "watten" if watten_host else "hausdepp" if hausdepp_host else "zilch"

    def bridge_page(filename: str) -> Response:
        return _embedded_zdwa_pwa_page(filename, product=product)

    route = f"/{path}".rstrip("/") or "/"
    if route == "/":
        return bridge_page("index.html")
    if route == "/regeln":
        record_request_engagement(request, "rules_viewed")
        return bridge_page("rules.html")
    if route == "/spieler":
        record_request_engagement(request, "leaderboard_viewed")
        return bridge_page("players.html")
    if _bridge_path_segment(route, "/spieler/") is not None:
        return bridge_page("profile.html")
    if route == "/rangabzeichen":
        return bridge_page("ranks.html")
    if route == "/konto":
        return bridge_page("account.html")
    if route == "/admin":
        return bridge_page("admin.html")
    if route == "/admin/dashboard":
        return _analytics_dashboard_response(request, bridge_product=product)
    if route == "/anmelden":
        destination = "/zdwa/admin/dashboard"
        private_headers = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"}
        if list(request.query_params.multi_items()) != [("return_to", destination)]:
            return RedirectResponse(f"/zdwa/anmelden?{urlencode({'return_to': destination})}",
                                    status_code=303, headers=private_headers)
        response = bridge_page("zilch-login.html")
        response.headers.update(private_headers)
        return response
    if route == "/offline":
        return bridge_page("offline.html")
    if route == "/offline-spielen":
        return _offline_play_page("zdwa", home="/zdwa", zilch_manifest=True)

    game_id = _bridge_path_segment(route, "/spiel/", suffix="/zuschauen")
    if game_id is not None:
        game = games.get(game_id)
        if game and game_type_from_state(game) != DEFAULT_GAME_TYPE:
            raise HTTPException(status_code=404, detail="game_not_found")
        return bridge_page("room.html")

    if route == "/ergebnis":
        return bridge_page("game_view.html")
    result_id = _bridge_path_segment(route, "/ergebnis/")
    if result_id is not None:
        stored_type = completed_game_type_for_id(result_id)
        if stored_type is not None and stored_type != DEFAULT_GAME_TYPE:
            raise HTTPException(status_code=404, detail="result_not_found")
        return bridge_page("game_view.html")

    raise HTTPException(status_code=404, detail="not_found")


@app.get(ZDWA_PWA_BRIDGE_PREFIX, include_in_schema=False)
@app.get(f"{ZDWA_PWA_BRIDGE_PREFIX}/{{path:path}}", include_in_schema=False)
def zilch_pwa_zdwa_bridge_page(request: Request, path: str = "") -> Response:
    """Keep an installed Zilch PWA inside its own origin during a ZDWA handoff."""
    redirect = _consume_game_switch_marker(request, target="zdwa")
    if redirect:
        return redirect
    return _serve_zilch_pwa_zdwa_bridge(request, path)


@app.get("/regeln", include_in_schema=False)
def rules_page(request: Request):
    if is_watten_host(request) and watten_public_beta_enabled(request):
        return RedirectResponse("/watten/regeln" + (f"?{request.url.query}" if request.url.query else ""), status_code=308)
    if is_zilch_host(request):
        return _serve_zilch_shell(request, engagement_event="rules_viewed")
    record_request_engagement(request, "rules_viewed")
    return _page("rules.html", request)


@app.get("/spieler", include_in_schema=False)
def players_page(request: Request):
    if is_zilch_host(request):
        return zilch_player_search_page(request)
    record_request_engagement(request, "leaderboard_viewed")
    return _page("players.html", request)


@app.get("/spieler/{username}", include_in_schema=False)
def player_profile_page(username: str, request: Request):
    if is_zilch_host(request):
        return _serve_zilch_shell(request)
    return _page("profile.html")


@app.get("/rangabzeichen", include_in_schema=False)
def achievement_rank_legend_page(request: Request):
    """Serve the public explanation of achievement rank badges."""
    if is_zilch_host(request):
        return RedirectResponse("/konto#achievements", status_code=308)
    return _page("ranks.html", request)


@app.get("/konto", include_in_schema=False)
def account_page(request: Request):
    if is_hausdepp_host(request):
        return RedirectResponse("/hausdepp/konto", status_code=308,
                                headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    if is_zilch_host(request):
        return _serve_zilch_account_shell(request)
    return _page("account.html")


@app.get("/registrierung/bestaetigen", include_in_schema=False)
def registration_confirmation_page(request: Request):
    return _private_account_action_page(request, "registration-confirm.html")


@app.get("/passwort-vergessen", include_in_schema=False)
def password_forgot_page(request: Request):
    return _private_account_action_page(request, "password-forgot.html")


@app.get("/passwort-zuruecksetzen", include_in_schema=False)
def password_reset_page(request: Request):
    return _private_account_action_page(request, "password-reset.html")


@app.get("/email-bestaetigen", include_in_schema=False)
def email_confirmation_page(request: Request):
    return _private_account_action_page(request, "email-confirm.html")


@app.get("/admin", include_in_schema=False)
def admin_page(request: Request):
    if is_zilch_host(request):
        return RedirectResponse(f"{site_origin()}/admin", status_code=308)
    return _page("admin.html")


@app.get("/admin/dashboard", include_in_schema=False)
def analytics_dashboard_page(request: Request):
    private_headers = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"}
    if is_zilch_host(request):
        return RedirectResponse(f"{site_origin()}/admin/dashboard", status_code=308, headers=private_headers)
    return _analytics_dashboard_response(request)


def _analytics_dashboard_response(request: Request, *, bridge_product: str | None = None) -> Response:
    """The shared reader guard also protects its finite same-origin PWA alias."""
    private_headers = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"}
    destination = "/zdwa/admin/dashboard" if bridge_product else "/admin/dashboard"
    login_path = "/zdwa/anmelden" if bridge_product else "/zilch/anmelden"
    if resolve_session(request) is None:
        return RedirectResponse(
            f"{login_path}?{urlencode({'return_to': destination})}", status_code=303, headers=private_headers,
        )
    filename, status = "dashboard.html", 200
    try:
        require_analytics(request)
    except HTTPException as exc:
        if exc.status_code != 403:
            raise
        filename, status = "dashboard-denied.html", 403
    if bridge_product:
        response = _embedded_zdwa_pwa_page(filename, product=bridge_product)
        response.status_code = status
        response.headers.update(private_headers)
        return response
    return FileResponse(STATIC_DIR / filename, status_code=status, headers=private_headers)


@app.get("/spiel/{game_id}", include_in_schema=False)
@app.get("/spiel/{game_id}/zuschauen", include_in_schema=False)
def room_page(game_id: str, request: Request):
    # A known Zilch game never mounts the ZDWA room.  The dedicated page has a
    # second server-side check, while the 404 here avoids revealing it to an
    # unauthorized caller who guessed an ID.
    game = games.get(game_id)
    if game and game_type_from_state(game) == HAUSDEPP_GAME_TYPE:
        if not can_access_game(resolve_session(request), game):
            raise HTTPException(status_code=404, detail="game_not_found")
        spectator_suffix = "/zuschauen" if request.url.path.rstrip("/").endswith("/zuschauen") else ""
        return RedirectResponse(f"/hausdepp/spiel/{quote(game_id, safe='')}{spectator_suffix}", status_code=307)
    if is_zilch_host(request):
        return zilch_room_page(game_id, request)
    if game and game_type_from_state(game) == ZILCH_GAME_TYPE:
        if not can_access_game(resolve_session(request), game):
            raise HTTPException(status_code=404, detail="game_not_found")
        spectator_suffix = "/zuschauen" if request.url.path.rstrip("/").endswith("/zuschauen") else ""
        return RedirectResponse(f"/zilch/spiel/{quote(game_id, safe='')}{spectator_suffix}", status_code=307)
    return _page("room.html")


def _require_hausdepp_access(request: Request):
    identity = require_user(request)
    return identity


def _serve_hausdepp_page(request: Request, filename: str, *, public: bool = False):
    if not public and resolve_session(request) is None:
        destination = request.url.path + (f"?{request.url.query}" if request.url.query else "")
        login_base = "/hausdepp/anmelden"
        return RedirectResponse(f"{login_base}?{urlencode({'return_to': destination})}", status_code=303,
                                headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    if not public:
        identity = _require_hausdepp_access(request)
        if filename == "hausdepp-account.html" and identity.must_change_password:
            return RedirectResponse("/hausdepp/konto/einstellungen#passwort", status_code=303,
                                    headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    else:
        content = (STATIC_DIR / filename).read_text(encoding="utf-8")
        return Response(public_suite_markup(content, request), media_type="text/html",
                        headers={"Cache-Control": "no-store"})
    return FileResponse(str(STATIC_DIR / filename), media_type="text/html",
                        headers={"Cache-Control": "no-store", **({} if public else {"X-Robots-Tag": "noindex, nofollow"})})


@app.get("/hausdepp", include_in_schema=False)
def hausdepp_lobby_page(request: Request):
    return _serve_hausdepp_page(request, "hausdepp-lobby.html", public=True)


@app.get("/hausdepp/spiel/{game_id}", include_in_schema=False)
@app.get("/hausdepp/spiel/{game_id}/zuschauen", include_in_schema=False)
def hausdepp_room_page(game_id: str, request: Request):
    if resolve_session(request) is None:
        return _serve_hausdepp_page(request, "hausdepp.html")
    identity = _require_hausdepp_access(request)
    game = games.get(game_id)
    if not game or game_type_from_state(game) != HAUSDEPP_GAME_TYPE or not can_access_game(identity, game):
        raise HTTPException(status_code=404, detail="game_not_found")
    return _serve_hausdepp_page(request, "hausdepp.html")


@app.get("/hausdepp/regeln", include_in_schema=False)
def hausdepp_rules_page(request: Request):
    return _serve_hausdepp_page(request, "hausdepp-rules.html", public=True)


@app.get("/hausdepp/konto", include_in_schema=False)
def hausdepp_account_page(request: Request):
    return _serve_hausdepp_page(request, "hausdepp-account.html")


@app.get("/hausdepp/rangliste", include_in_schema=False)
def hausdepp_leaderboard_page(request: Request):
    return _serve_hausdepp_page(request, "hausdepp-leaderboard.html")


def _require_zilch_preview(request: Request):
    """Require an account for personal Zilch data and account actions."""
    identity = resolve_session(request)
    if not identity:
        raise HTTPException(status_code=401, detail="authentication_required")
    if not can_access_zilch_preview(identity):
        raise HTTPException(status_code=403, detail="zilch_preview_required")
    return identity


def _require_zilch_access(request: Request):
    """Apply public/private Zilch audience policy without requiring an account."""
    identity = resolve_session(request)
    if not can_access_zilch_preview(identity):
        if identity is None:
            raise HTTPException(status_code=401, detail="authentication_required")
        raise HTTPException(status_code=403, detail="zilch_preview_required")
    return identity


def _clean_zilch_request_path(request: Request) -> str:
    path = request.url.path
    if path == "/zilch" or path.startswith("/zilch/"):
        path = path.removeprefix("/zilch") or "/"
    if request.url.query:
        path = f"{path}?{request.url.query}"
    return safe_zilch_path(path)


def _zilch_handoff_url(request: Request) -> str:
    query = urlencode({"app": "zilch", "path": _clean_zilch_request_path(request)})
    return f"{site_origin()}/auth/continue?{query}"


def _resolve_zilch_access(request: Request):
    identity = resolve_session(request)
    if can_access_zilch_preview(identity):
        return identity, None
    if not identity:
        if is_zilch_host(request):
            return None, RedirectResponse(_zilch_handoff_url(request), status_code=303)
        raise HTTPException(status_code=401, detail="authentication_required")
    if is_zilch_host(request):
        return None, RedirectResponse(f"{site_origin()}/zilch/anmelden", status_code=303)
    raise HTTPException(status_code=403, detail="zilch_preview_required")


def _serve_zilch_shell(request: Request, *, engagement_event: str | None = None):
    """Serve the public Zilch shell or enforce a configured private rollout."""
    _identity, redirect = _resolve_zilch_access(request)
    if redirect:
        return redirect
    if engagement_event:
        record_request_engagement(request, engagement_event)
    # The implementation shell stays noindex so every account, room and legacy
    # route is private by default. Only the two dedicated public documents on
    # the actual Zilch origin carry canonical and Open Graph markup.
    filename = "zilch.html"
    public_access = can_access_zilch_preview(None)
    if (
        is_zilch_host(request)
        and public_access
        and zilch_page_is_indexable(request.url.path)
    ):
        filename = "zilch-rules.html" if request.url.path == "/regeln" else "zilch-lobby.html"
    if public_access and request.url.path in {"/", "/zilch"}:
        # This is only a public-rendering hint, never an account capability.
        # Keep it out of the generic artifact so private rollouts and personal
        # routes still wait for their server-confirmed identity in the client.
        html = (STATIC_DIR / filename).read_text(encoding="utf-8").replace(
            "data-zilch-root>", 'data-zilch-root data-zilch-public-lobby="true">', 1,
        )
        if filename == "zilch.html":
            # Reuse the public document's real hero on the legacy lobby too,
            # without sharing its canonical/SEO policy with private routes.
            public_template = (STATIC_DIR / "zilch-lobby.html").read_text(encoding="utf-8")
            public_intro = public_template.split("<!-- zilch-public-intro:start -->", 1)[1].split(
                "<!-- zilch-public-intro:end -->", 1,
            )[0]
            public_intro = public_intro.replace('href="/regeln"', 'href="/zilch/regeln"')
            html = html.replace("<h1>Zilch wird geladen …</h1>", public_intro, 1)
        return Response(
            public_suite_markup(html, request) if filename != "zilch.html" else html,
            media_type="text/html",
            headers={"Cache-Control": "no-cache, must-revalidate"},
        )
    return _page(filename, request if filename != "zilch.html" else None)


def _zilch_account_login_redirect(request: Request) -> RedirectResponse | None:
    """Keep private browser bookmarks useful after a session expires."""
    if "text/html" not in request.headers.get("accept", "").lower() or resolve_session(request):
        return None
    prefix = "" if is_zilch_host(request) else "/zilch"
    destination = f"{prefix}{_clean_zilch_request_path(request)}"
    return RedirectResponse(
        f"{prefix}/anmelden?{urlencode({'return_to': destination})}",
        status_code=303,
        headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"},
    )


def _serve_zilch_account_shell(request: Request, *, engagement_event: str | None = None):
    """Serve an account-only Zilch page while public lobby pages stay open."""
    redirect = _zilch_account_login_redirect(request)
    if redirect:
        return redirect
    _require_zilch_preview(request)
    if engagement_event:
        record_request_engagement(request, engagement_event)
    return _page("zilch.html")


def _redirect_zilch_account_tab(
    request: Request,
    tab: str,
    *,
    engagement_event: str | None = None,
) -> RedirectResponse:
    """Canonicalize private legacy pages to their matching Konto tab.

    The legacy paths stay allowlisted for old bookmarks and login handoffs,
    but no longer render a second version of the same personal information.
    Check access before returning the redirect so these aliases retain the
    account protection of the old pages.
    """
    redirect = _zilch_account_login_redirect(request)
    if redirect:
        return redirect
    _require_zilch_preview(request)
    if engagement_event:
        record_request_engagement(request, engagement_event)
    prefix = "" if is_zilch_host(request) else "/zilch"
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(
        f"{prefix}/konto{query}#{tab}",
        status_code=308,
        headers={"Cache-Control": "no-store"},
    )


@app.get("/zilch", include_in_schema=False)
def zilch_preview_page(request: Request):
    """Serve the Zilch lobby according to the central audience policy."""
    redirect = _consume_game_switch_marker(request, target="zilch")
    if redirect:
        return redirect
    return _serve_zilch_shell(request)


def _hausdepp_login_page(request: Request) -> Response:
    requested = request.query_params.get("return_to")
    if requested is not None and safe_hausdepp_path(requested) != requested:
        return RedirectResponse(f"/hausdepp/anmelden?{urlencode({'return_to': '/hausdepp'})}", status_code=303,
                                headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    return Response((STATIC_DIR / "hausdepp-login.html").read_text(encoding="utf-8"), media_type="text/html",
                    headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})


@app.get("/hausdepp/anmelden", include_in_schema=False)
def hausdepp_login_page(request: Request):
    return _hausdepp_login_page(request)


@app.get("/hausdepp/konto/einstellungen", include_in_schema=False)
def hausdepp_settings_page(request: Request):
    return _serve_hausdepp_page(request, "hausdepp-settings.html")


@app.get("/zilch/anmelden", include_in_schema=False)
def zilch_login_page(request: Request):
    """Retain old sign-in URLs without changing their shared account identity."""
    if is_hausdepp_host(request) or request.query_params.get("return_to", "").startswith("/hausdepp"):
        return _hausdepp_login_page(request)
    # Existing apex handoff links keep their validated continuation while also
    # receiving the Hausdepp document. New navigation uses its direct entry.
    candidate = request.query_params.get("return_to", "")
    if is_site_host(request) and len(candidate) <= 2048 and candidate.startswith("/auth/continue?"):
        continuation = urlsplit(candidate)
        if not continuation.scheme and not continuation.netloc and parse_qs(continuation.query).get("app") == ["hausdepp"]:
            return Response((STATIC_DIR / "hausdepp-login.html").read_text(encoding="utf-8"), media_type="text/html",
                            headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    return _page("zilch-login.html")


def _zilch_unavailable_page(request: Request, detail: str, *, signed_in: bool) -> Response:
    """Give document visitors a way back without disclosing private game IDs."""
    if "text/html" not in request.headers.get("accept", "").lower():
        raise HTTPException(status_code=404, detail=detail)
    prefix = "" if is_zilch_host(request) else "/zilch"
    html = (STATIC_DIR / "zilch-unavailable.html").read_text(encoding="utf-8")
    html = html.replace('href="/zilch"', f'href="{prefix or "/"}"')
    recovery = "historie" if signed_in else "anmelden"
    label = "Deine Historie" if signed_in else "Anmelden"
    html = html.replace(
        'href="/zilch/anmelden">Anmelden</a>',
        f'href="{prefix}/{recovery}">{label}</a>',
    )
    return Response(
        html,
        status_code=404,
        media_type="text/html",
        headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"},
    )


@app.get("/zilch/spiel/{game_id}", include_in_schema=False)
@app.get("/zilch/spiel/{game_id}/zuschauen", include_in_schema=False)
def zilch_room_page(game_id: str, request: Request):
    """Serve a Zilch room only after both policy and type checks pass."""
    from .admin_help import has_active_help_claim

    helper = resolve_session(request)
    if (request.url.path.rstrip("/").endswith("/zuschauen") and helper
            and game_type_from_state(games.get(game_id, {})) == ZILCH_GAME_TYPE
            and has_active_help_claim(helper.user_id, game_id)):
        return _page("zilch.html")
    identity, redirect = _resolve_zilch_access(request)
    if redirect:
        return redirect
    game = games.get(game_id)
    if not game or game.get("_completion_persisted"):
        # A regular terminal Zilch room remains in the in-memory registry
        # until its normal cleanup, even though its private report is already
        # durable. Treat that archived state like a retired room so reloads
        # and old room bookmarks lead participants straight back to their
        # result, without exposing it to another signed-in account.
        if identity is not None and load_zilch_result_for_user(game_id, identity.user_id) is not None:
            prefix = "" if is_zilch_host(request) else "/zilch"
            return RedirectResponse(
                f"{prefix}/ergebnis/{quote(game_id, safe='')}",
                status_code=307,
                headers={"Cache-Control": "no-store"},
            )
        if not game or identity is not None:
            return _zilch_unavailable_page(request, "game_not_found", signed_in=identity is not None)
        # A still-connected public guest has no durable private result, but
        # can keep the in-memory terminal screen after a reload.
    if game_type_from_state(game) != ZILCH_GAME_TYPE or not can_access_game(identity, game):
        return _zilch_unavailable_page(request, "game_not_found", signed_in=identity is not None)
    return _page("zilch.html")


@app.get("/zilch/ergebnis/{game_id}", include_in_schema=False)
def zilch_result_page(game_id: str, request: Request):
    """Serve the noindex Zilch shell for one participant-owned result."""
    redirect = _zilch_account_login_redirect(request)
    if redirect:
        return redirect
    identity = _require_zilch_preview(request)
    if load_zilch_result_for_user(game_id, identity.user_id) is None:
        # Do not distinguish an unknown ID, a ZDWA ID, or a malformed private
        # Zilch payload at this route.
        return _zilch_unavailable_page(request, "result_not_found", signed_in=True)
    return _page("zilch.html")


@app.get("/zilch/historie", include_in_schema=False)
def zilch_history_page(request: Request):
    """Serve the private, noindex Zilch shell for the history view."""
    return _serve_zilch_account_shell(request, engagement_event="history_viewed")


@app.get("/zilch/statistiken", include_in_schema=False)
def zilch_statistics_page(request: Request):
    """Keep the old personal-statistics link as a protected Konto alias."""
    return _redirect_zilch_account_tab(request, "statistics", engagement_event="statistics_viewed")


@app.get("/zilch/bestenlisten", include_in_schema=False)
def zilch_leaderboards_page(request: Request):
    """Serve the public Zilch leaderboard shell."""
    return _serve_zilch_shell(request, engagement_event="leaderboard_viewed")


@app.get("/zilch/erfolge", include_in_schema=False)
def zilch_achievements_page(request: Request):
    """Keep the old award link as a protected Konto alias."""
    return _redirect_zilch_account_tab(request, "achievements", engagement_event="achievements_viewed")


@app.get("/zilch/konto", include_in_schema=False)
def zilch_account_page(request: Request):
    """Serve the private Zilch account, including its separate awards."""
    return _serve_zilch_account_shell(request)


@app.get("/zilch/spieler/{username}", include_in_schema=False)
def zilch_player_achievements_page(username: str, request: Request):
    """Serve a public Zilch-context award profile without game evidence."""
    return _serve_zilch_shell(request)


@app.get("/zilch/spieler", include_in_schema=False)
def zilch_player_search_page(request: Request):
    """Keep player-directory bookmarks on the useful search and ranking page."""
    prefix = "" if is_zilch_host(request) else "/zilch"
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(f"{prefix}/bestenlisten{query}#player-search", status_code=308)


@app.get("/zilch/regeln", include_in_schema=False)
def zilch_rules_page(request: Request):
    """Serve the public Zilch rule guide."""
    return _serve_zilch_shell(request, engagement_event="rules_viewed")


@app.get("/anmelden", include_in_schema=False)
def zilch_subdomain_login_page(request: Request, return_to: str = Query(default="/")):
    """An explicit login request must reach the login form even in public mode."""
    if not is_zilch_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    query = urlencode({"app": "zilch", "path": safe_zilch_path(return_to)})
    continuation = f"/auth/continue?{query}"
    return RedirectResponse(
        f"{site_origin()}/zilch/anmelden?{urlencode({'return_to': continuation})}",
        status_code=303,
        headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"},
    )


@app.get("/historie", include_in_schema=False)
def zilch_subdomain_history_page(request: Request):
    if not is_zilch_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    return _serve_zilch_account_shell(request, engagement_event="history_viewed")


@app.get("/statistiken", include_in_schema=False)
def zilch_subdomain_statistics_page(request: Request):
    if not is_zilch_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    return _redirect_zilch_account_tab(request, "statistics", engagement_event="statistics_viewed")


@app.get("/bestenlisten", include_in_schema=False)
def zilch_subdomain_leaderboards_page(request: Request):
    if not is_zilch_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    return _serve_zilch_shell(request, engagement_event="leaderboard_viewed")


@app.get("/erfolge", include_in_schema=False)
def zilch_subdomain_achievements_page(request: Request):
    if not is_zilch_host(request):
        raise HTTPException(status_code=404, detail="not_found")
    return _redirect_zilch_account_tab(request, "achievements", engagement_event="achievements_viewed")


@app.get("/auth/continue", include_in_schema=False)
def continue_to_product(request: Request, app_name: str = Query(alias="app"), path: str = Query(default="/")):
    """Promote an apex login and continue only to a fixed, allowlisted product URL."""
    if not is_site_host(request) or app_name not in {"zilch", "hausdepp"}:
        raise HTTPException(status_code=404, detail="product_not_found")
    private_headers = {
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
    }
    if app_name == "hausdepp":
        destination = safe_hausdepp_path(path)
        identity = resolve_session(request)
        if identity is None:
            continuation = f"/auth/continue?{urlencode({'app': 'hausdepp', 'path': destination})}"
            return RedirectResponse(f"{site_origin()}/zilch/anmelden?{urlencode({'return_to': continuation})}",
                                    status_code=303, headers=private_headers)
        response = RedirectResponse(hausdepp_url(destination), status_code=303, headers=private_headers)
        promote_legacy_session_cookie(response, request)
        return response
    destination_path = safe_zilch_path(path)
    identity = resolve_session(request)
    account_path = destination_path.split("?", 1)[0] in {
        "/historie",
        "/statistiken",
        "/erfolge",
        "/konto",
    } or destination_path.startswith("/ergebnis/")
    if can_access_zilch_preview(identity) and (identity is not None or not account_path):
        response = RedirectResponse(
            zilch_url(destination_path),
            status_code=303,
            headers=private_headers,
        )
        if identity:
            promote_legacy_session_cookie(response, request)
        return response
    if not identity:
        return_path = f"/auth/continue?{urlencode({'app': 'zilch', 'path': destination_path})}"
        login_url = f"{site_origin()}/zilch/anmelden?{urlencode({'return_to': return_path})}"
        return RedirectResponse(login_url, status_code=303, headers=private_headers)
    if not can_access_zilch_preview(identity):
        return RedirectResponse(
            f"{site_origin()}/zilch/anmelden",
            status_code=303,
            headers=private_headers,
        )
    response = RedirectResponse(zilch_url(destination_path), status_code=303, headers=private_headers)
    promote_legacy_session_cookie(response, request)
    return response


@app.get("/ergebnis", include_in_schema=False)
@app.get("/ergebnis/{game_id}", include_in_schema=False)
def completed_game_page(request: Request, game_id: str | None = None):
    # A stored Zilch game must never mount the fixed ZDWA replay renderer.
    # The public route gives no indication that a private result exists.
    if game_id and completed_game_type_for_id(game_id) in {HAUSDEPP_GAME_TYPE, "watten"}:
        raise HTTPException(status_code=404, detail="result_not_found")
    if is_zilch_host(request):
        if not game_id:
            raise HTTPException(status_code=404, detail="result_not_found")
        return zilch_result_page(game_id, request)
    if game_id and completed_game_type_for_id(game_id) == ZILCH_GAME_TYPE:
        identity = resolve_session(request)
        if (
            not can_access_zilch_preview(identity)
            or load_zilch_result_for_user(game_id, identity.user_id) is None
        ):
            raise HTTPException(status_code=404, detail="result_not_found")
        return RedirectResponse(f"/zilch/ergebnis/{quote(game_id, safe='')}", status_code=307)
    return _page("game_view.html")


@app.get("/offline", include_in_schema=False)
def offline_page(request: Request):
    if is_zilch_host(request):
        return Response(status_code=404, headers={"Cache-Control": "no-store"})
    return _page("offline.html")


def _offline_play_page(game: str, *, home: str, zilch_manifest: bool = False) -> Response:
    """Render an anonymous, local-only game entry without account state."""
    content = (STATIC_DIR / "offline-play.html").read_text(encoding="utf-8")
    replacements = {
        "__OFFLINE_GAME__": game,
        "__OFFLINE_HOME__": home,
        "__OFFLINE_MANIFEST__": "/zilch-manifest.webmanifest" if zilch_manifest else "/manifest.webmanifest",
    }
    for placeholder, value in replacements.items():
        content = content.replace(placeholder, value)
    return Response(
        content=content,
        media_type="text/html",
        headers={"Cache-Control": "no-cache, must-revalidate", "X-Robots-Tag": "noindex, nofollow"},
    )


@app.get("/offline-spielen", include_in_schema=False)
def offline_play_page(request: Request):
    """The same entry path belongs to the host's game; no login is required."""
    zilch_host = is_zilch_host(request)
    return _offline_play_page("zilch" if zilch_host else "zdwa", home="/", zilch_manifest=zilch_host)


@app.get("/zilch/offline-spielen", include_in_schema=False)
def zilch_offline_play_page():
    """Keep the local/development and same-origin Zilch entry usable offline."""
    return _offline_play_page("zilch", home="/zilch")


@app.get("/api/deployment-notice", include_in_schema=False)
def deployment_notice(response: Response):
    """Public, ephemeral rollout timing; only the operator CLI can change it."""
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"
    return {"notice": read_notice(DATA_DIR)}


@app.get("/api/health", include_in_schema=False)
def health() -> dict[str, str]:
    """Readiness probe: startup and all database migrations must be complete."""
    if not database_schema_ready():
        raise HTTPException(status_code=503, detail="database_not_ready")
    return {"status": "ok", "database": "ready"}


# Seitenweite, anonyme Presence. Mehrere Tabs mit derselben Browser-ID zählen
# als ein Nutzer; ein Heartbeat entfernt abgebrochene Verbindungen zeitnah.
presence_connections: dict[str, int] = {}
websocket_connections_by_address: dict[str, int] = {}
lobby_chat_hub = LobbyChatHub()


def _analytics_runtime() -> dict:
    return {
        "active_rooms": sum(1 for game in games.values() if not game.get("_finished") and not game.get("_aborted")),
        "players_online": len(presence_connections),
    }


configure_analytics_runtime(_analytics_runtime)


def _positive_int_setting(name: str, default: int) -> int:
    raw_value = os.getenv(name, str(default)).strip()
    try:
        value = int(raw_value)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be a positive integer") from exc
    if value < 1:
        raise RuntimeError(f"{name} must be a positive integer")
    return value


MAX_WEBSOCKETS_PER_ADDRESS = _positive_int_setting("ROLLTHEDICE_MAX_WEBSOCKETS_PER_ADDRESS", 30)
MAX_WEBSOCKETS_GLOBAL = _positive_int_setting("ROLLTHEDICE_MAX_WEBSOCKETS_GLOBAL", 500)


def _websocket_address(websocket: WebSocket) -> str:
    return websocket.client.host if websocket.client else "unknown"


def _reserve_websocket(websocket: WebSocket) -> str | None:
    address = _websocket_address(websocket)
    if sum(websocket_connections_by_address.values()) >= MAX_WEBSOCKETS_GLOBAL:
        return None
    if websocket_connections_by_address.get(address, 0) >= MAX_WEBSOCKETS_PER_ADDRESS:
        return None
    websocket_connections_by_address[address] = websocket_connections_by_address.get(address, 0) + 1
    return address


def _release_websocket(address: str | None) -> None:
    if not address:
        return
    remaining = websocket_connections_by_address.get(address, 1) - 1
    if remaining > 0:
        websocket_connections_by_address[address] = remaining
    else:
        websocket_connections_by_address.pop(address, None)


def online_user_count() -> int:
    return len(presence_connections)


def _lobby_current_player(game: GameDict) -> tuple[str | None, str | None]:
    """Return a safe, presentation-only current-player hint for game lists."""
    raw_turn = game.get("_turn")
    if not isinstance(raw_turn, dict):
        return None, None
    raw_player_id = raw_turn.get("player_id")
    player_id = str(raw_player_id).strip() if raw_player_id is not None else ""
    if not player_id:
        return None, None
    player = next(
        (candidate for candidate in zilch_participants(game) if str(candidate.get("id") or "") == player_id),
        None,
    )
    if not isinstance(player, dict):
        return None, None
    return player_id, str(player.get("name") or "Player")


def _zilch_lobby_final_round(game: GameDict) -> dict[str, object] | None:
    """Project only the non-scoring final-round state useful in a Zilch lobby."""
    raw_final_round = game.get("_zilch_final_round")
    if not isinstance(raw_final_round, dict):
        return None
    player_ids = {str(player.get("id") or "") for player in zilch_participants(game)}
    raw_triggered_by = str(raw_final_round.get("triggered_by") or "")
    triggered_by = raw_triggered_by if raw_triggered_by in player_ids else None
    raw_pending = raw_final_round.get("pending_player_ids")
    pending_player_ids = (
        [str(player_id) for player_id in raw_pending if str(player_id) in player_ids]
        if isinstance(raw_pending, list)
        else []
    )
    if triggered_by is None and not pending_player_ids:
        return None
    return {
        "triggered_by": triggered_by,
        "pending_player_ids": pending_player_ids,
    }


def _game_public_role_identities(game: GameDict) -> list[dict]:
    return [
        *game.get("_players", []),
        *(zilch_participants(game) if game_type_from_state(game) == ZILCH_GAME_TYPE else []),
    ]


def _zilch_lobby_participants(game: GameDict, *, admin_ids: set[int]) -> list[dict[str, object]]:
    """Project durable Zilch seats without turning a CPU into a connection."""
    participants = zilch_participants(game)
    connections = {
        str(player.get("id") or ""): player
        for player in game.get("_players", [])
        if isinstance(player, dict) and str(player.get("id") or "")
    }
    hydrate_zilch_achievement_ranks([*connections.values(), *participants])
    result: list[dict[str, object]] = []
    for participant in participants:
        participant_id = str(participant.get("id") or "")
        if not participant_id:
            continue
        is_cpu = participant.get("type") == "cpu"
        connection = connections.get(str(participant.get("connection_player_id") or participant_id))
        entry: dict[str, object] = {
            "id": participant_id,
            "name": str(participant.get("name") or "Player"),
            "participant_type": participant.get("type"),
            "cpu_strategy": participant.get("cpu_strategy"),
            "user_id": participant.get("user_id"),
            "is_admin": participant.get("user_id") in admin_ids and not is_cpu,
            "is_cpu": is_cpu,
            "connected": None if is_cpu else bool(connection and _player_connected(connection)),
        }
        if type(participant.get("user_id")) is int:
            entry["username"] = str(participant.get("name") or "Player")
        if isinstance(participant.get("zilch_achievement_rank"), dict):
            entry["zilch_achievement_rank"] = participant["zilch_achievement_rank"]
        result.append(entry)
    return result


def _zilch_cpu_strategy(game: GameDict) -> str | None:
    """Return the persisted CPU strategy for a Zilch lobby projection."""
    cpu = next((participant for participant in zilch_participants(game) if participant.get("type") == "cpu"), None)
    strategy = cpu.get("cpu_strategy") if isinstance(cpu, dict) else None
    return strategy if isinstance(strategy, str) else None


def _is_zilch_cpu_host(game: GameDict, user_id: object) -> bool:
    """Identify the one account allowed to occupy a pre-created CPU seat."""
    return (
        game.get("_play_mode") == ZILCH_CPU_MODE
        and type(user_id) is int
        and type(game.get("_zilch_cpu_host_user_id")) is int
        and game["_zilch_cpu_host_user_id"] == user_id
    )


def _is_zilch_solo_host(game: GameDict, user_id: object) -> bool:
    """Identify the one account allowed to take a configured Solo seat."""
    return (
        game.get("_play_mode") == ZILCH_SOLO_MODE
        and type(user_id) is int
        and type(game.get("_zilch_solo_host_user_id")) is int
        and game["_zilch_solo_host_user_id"] == user_id
    )


@app.websocket("/ws/presence")
async def presence(websocket: WebSocket) -> None:
    if not websocket_origin_allowed(websocket):
        await websocket.close(code=1008, reason="Origin rejected")
        return
    connection_address = _reserve_websocket(websocket)
    if connection_address is None:
        await websocket.close(code=1013, reason="Too many connections")
        return
    client_id = str(websocket.query_params.get("client_id") or "").strip()[:80]
    if not client_id:
        client_id = uuid.uuid4().hex
    await websocket.accept()
    presence_connections[client_id] = presence_connections.get(client_id, 0) + 1
    try:
        while True:
            await asyncio.wait_for(websocket.receive_text(), timeout=45)
    except (asyncio.TimeoutError, WebSocketDisconnect):
        pass
    finally:
        remaining = presence_connections.get(client_id, 1) - 1
        if remaining > 0:
            presence_connections[client_id] = remaining
        else:
            presence_connections.pop(client_id, None)
        _release_websocket(connection_address)


# -----------------------------
# HTTP API
# -----------------------------


@app.get("/")
def root(request: Request):
    """Liefer Startseite (Lobby) aus dem Static-Verzeichnis aus."""
    if is_watten_host(request) and watten_public_beta_enabled(request):
        return RedirectResponse("/watten" + (f"?{request.url.query}" if request.url.query else ""), status_code=308,
                                headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    if is_hausdepp_host(request):
        return RedirectResponse("/hausdepp", status_code=308,
                                headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"})
    if is_zilch_host(request):
        redirect = _consume_game_switch_marker(request, target="zilch")
        if redirect:
            return redirect
        return _serve_zilch_shell(request)
    redirect = _consume_game_switch_marker(request, target="zdwa")
    if redirect:
        return redirect
    return _page("index.html", request)


class CreateReq(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    mode: str | int
    game_type: str = Field(default=DEFAULT_GAME_TYPE, max_length=16)
    passphrase: str | None = Field(default=None, alias="pass", max_length=100)
    hardcore: bool | None = False
    play_mode: str | None = Field(default=None, max_length=16)
    cpu_strategy: str | None = Field(default=None, max_length=32)
    cpu_count: int | None = Field(default=None, ge=0, le=5)
    tournament: bool = Field(default=False, strict=True)
    waiting_mode: str = Field(default="fixed", pattern="^(fixed|open)$")
    manual_start: bool = Field(default=False, strict=True)
    voice_enabled: bool = Field(default=True, strict=True)
    four_of_a_kind_as_ten: bool = Field(default=False, strict=True)
    source_game_id: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[A-Za-z0-9-]+$")
    watten_recipe: dict | None = None

    @field_validator("name")
    @classmethod
    def validate_name(_cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("game_name_required")
        return cleaned

    @field_validator("mode")
    @classmethod
    def validate_mode(_cls, value: str | int) -> str:
        cleaned = str(value).strip().lower()
        if cleaned not in {"1", "2", "3", "4", "5", "6", "2v2"}:
            raise ValueError("invalid_game_mode")
        return cleaned

    @field_validator("game_type")
    @classmethod
    def validate_game_type(_cls, value: str) -> str:
        try:
            return normalize_game_type(value)
        except ValueError as exc:
            raise ValueError("invalid_game_type") from exc

    @field_validator("passphrase")
    @classmethod
    def normalize_passphrase(_cls, value: str | None) -> str | None:
        cleaned = str(value or "").strip()
        return cleaned or None

    @field_validator("play_mode")
    @classmethod
    def normalize_play_mode(_cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip().lower()
        if cleaned not in {"multiplayer", "cpu", "solo"}:
            raise ValueError("zilch_invalid_play_mode")
        return cleaned

    @model_validator(mode="after")
    def validate_game_specific_options(self):
        if self.game_type != HAUSDEPP_GAME_TYPE and self.four_of_a_kind_as_ten:
            raise ValueError("hausdepp_rule_not_supported")
        if self.game_type == "watten":
            from .watten_recipe import recipe_from_payload

            recipe = recipe_from_payload(self.watten_recipe)
            if (self.mode != str(recipe.player_count) or bool(self.passphrase) != recipe.password_required
                    or self.hardcore or self.play_mode is not None or self.cpu_strategy is not None
                    or self.cpu_count is not None or self.tournament or self.waiting_mode != "fixed" or self.manual_start):
                raise ValueError("watten_invalid_create_options")
            return self
        if self.watten_recipe is not None:
            raise ValueError("watten_recipe_not_supported")
        if self.game_type == HAUSDEPP_GAME_TYPE:
            from .hausdepp_state import validate_hausdepp_mode

            validate_hausdepp_mode(self.mode)
            if self.waiting_mode == "open":
                self.mode = "6"
                self.manual_start = True
            self.play_mode = self.play_mode or ("multiplayer" if self.waiting_mode == "open" else "cpu")
            if self.play_mode not in {"cpu", "multiplayer"} or self.hardcore or self.cpu_strategy is not None:
                raise ValueError("hausdepp_invalid_options")
            self.cpu_count = (1 if self.play_mode == "cpu" else 0) if self.cpu_count is None else self.cpu_count
            if self.cpu_count >= int(self.mode) or (self.play_mode == "multiplayer" and self.cpu_count):
                raise ValueError("hausdepp_invalid_cpu_count")
            if self.play_mode == "cpu" and self.cpu_count == 0:
                raise ValueError("hausdepp_invalid_cpu_count")
            return self
        if (self.mode not in {"1", "2", "3", "2v2"} or self.cpu_count is not None or self.tournament
                or self.waiting_mode != "fixed" or self.manual_start):
            raise ValueError("invalid_game_mode")
        if self.game_type == ZILCH_GAME_TYPE:
            if self.hardcore:
                raise ValueError("zilch_hardcore_not_supported")
            self.play_mode = self.play_mode or "multiplayer"
            if self.play_mode == ZILCH_SOLO_MODE:
                if self.mode != "1":
                    raise ValueError("zilch_solo_requires_one_player")
                if self.cpu_strategy is not None:
                    raise ValueError("zilch_cpu_strategy_not_allowed")
                if self.passphrase is not None:
                    raise ValueError("zilch_solo_roomcode_not_supported")
            else:
                try:
                    validate_zilch_hvh_mode(self.mode)
                except ValueError as exc:
                    raise ValueError(str(exc)) from exc
            if self.play_mode == ZILCH_CPU_MODE and self.cpu_strategy is not None:
                # Older clients may still send their former selection. Validate
                # that legacy field, but creation always draws its own strategy.
                try:
                    self.cpu_strategy = validate_zilch_cpu_strategy(self.cpu_strategy)
                except ZilchCpuStrategyError as exc:
                    raise ValueError(exc.code) from exc
            elif self.play_mode != ZILCH_SOLO_MODE and self.cpu_strategy is not None:
                raise ValueError("zilch_cpu_strategy_not_allowed")
        elif self.play_mode is not None or self.cpu_strategy is not None:
            raise ValueError("game_play_mode_not_supported")
        return self


class DeleteCompletedGameReq(BaseModel):
    reason: str = Field(min_length=10, max_length=500)
    confirmation_game_id: str = Field(min_length=1, max_length=64)


class HausdeppPresentationAckReq(BaseModel):
    """A presentation receipt cannot grant points or acknowledge future awards."""

    model_config = {"extra": "forbid"}
    revision: int = Field(strict=True, ge=0)


# --- Games API (mit wartenden Spielern) ---
@app.get("/api/games")
async def api_games(request: Request, game_type: str = Query(default=DEFAULT_GAME_TYPE)):
    """API: Liste aller Spiele (laufend, wartend, abgeschlossen/abgebrochen)."""
    sweep_timeouts()
    auth_identity = resolve_session(request)
    try:
        requested_game_type = normalize_game_type(game_type)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="invalid_game_type") from exc
    if requested_game_type == "watten":
        from .watten_http import list_watten_http

        return await list_watten_http(request)
    # Returning an empty list is deliberate: an unauthorized request cannot
    # distinguish an inaccessible Zilch lobby from one with no games.
    if requested_game_type == HAUSDEPP_GAME_TYPE and not can_access_hausdepp(auth_identity):
        return {"games": [], "online_users": online_user_count()}
    if requested_game_type == ZILCH_GAME_TYPE and not can_access_zilch_preview(auth_identity):
        return {"games": [], "online_users": online_user_count()}
    account_invite_retry = (game_invite_account_cooldown_remaining(auth_identity.user_id)
                            if requested_game_type == HAUSDEPP_GAME_TYPE else 0)
    admin_ids = active_admin_user_ids(
        player.get("user_id")
        for game in games.values()
        if game_type_from_state(game) == requested_game_type and can_access_game(auth_identity, game)
        for player in _game_public_role_identities(game)
    )
    lst = []
    for gid, g in games.items():
        try:
            # A final live object can remain in memory just long enough to
            # finish its connected socket broadcast. Its durable result now
            # belongs to private history, not the active-game lobby.
            tournament = g.get("_hausdepp_tournament")
            ongoing_tournament = isinstance(tournament, dict) and not tournament.get("completed")
            if g.get("_completion_persisted") and not ongoing_tournament:
                continue
            current_game_type = game_type_from_state(g)
            if current_game_type != requested_game_type:
                continue
            if not can_access_game(auth_identity, g):
                continue
            if current_game_type == ZILCH_GAME_TYPE:
                hydrate_zilch_achievement_ranks(
                    [
                        *[player for player in g.get("_players", []) if isinstance(player, dict)],
                        *zilch_participants(g),
                    ]
                )
            else:
                refresh_game_achievement_ranks(g)
            joined = len(g["_players"])
            waiting_names = [p.get("name", f"Player {i}") for i, p in enumerate(g["_players"], start=1)]
            offline = _offline_players(g)
            hydrate_admin_status(offline, admin_ids=admin_ids)
            pause_reason = multiplayer_pause_reason(g)
            pause_left = pause_remaining_seconds(g)
            account_player = next(
                (p for p in g.get("_players", []) if auth_identity and p.get("user_id") == auth_identity.user_id),
                None,
            )
            entry = {
                "id": gid,
                "game_type": requested_game_type,
                "name": g["_name"],
                "mode": g["_mode"],
                "hardcore": bool(g.get("_hardcore", False)),
                "players": joined,
                "expected": g["_expected"],
                "started": g["_started"],
                "finished": g["_finished"],
                "aborted": g.get("_aborted", False),
                "abort_reason": g.get("_abort_reason") if g.get("_aborted") else None,
                "locked": bool(g.get("_passphrase")),
                "waiting": waiting_names,
                "connected": {str(p.get("id")): _player_connected(p) for p in g.get("_players", [])},
                "player_statuses": [
                    public_player_payload(p, connected=_player_connected(p), admin_ids=admin_ids)
                    for p in g.get("_players", [])
                ],
                "offline": offline,
                "paused": bool(pause_reason),
                "pause_reason": pause_reason,
                "manual_pause": bool(g.get("_manual_pause")),
                "pause_remaining_seconds": pause_left,
                "pause_remaining_label": _format_duration_hm(pause_left),
                "my_player_id": str(account_player.get("id")) if account_player else None,
                "timeout_seconds": timeout_seconds(),
                "timeout_label": _format_duration_hm(timeout_seconds()),
                "started_at": g.get("_started_at"),
                "updated_at": g.get("_updated_at"),
                "progress": (
                    project_game_progress(g)
                    if g.get("_started") and not g.get("_finished") and not g.get("_aborted", False)
                    else []
                ),
            }
            if requested_game_type == HAUSDEPP_GAME_TYPE:
                from .hausdepp_state import hausdepp_progress, hausdepp_waiting_summary
                from .hausdepp_tournament import project_hausdepp_tournament

                entry.update({"play_mode": g.get("_play_mode"), "participants": hausdepp_progress(g),
                              "participant_count": len(g.get("_participants", [])),
                              "expected_participants": g["_expected"],
                              "expected_connections": g.get("_expected_connections"),
                              "current_player_id": (g.get("_turn") or {}).get("player_id"),
                              "spectator_available": bool(g.get("_started")),
                              "tournament": project_hausdepp_tournament(g), **hausdepp_waiting_summary(g)})
                entry["can_notify_open_seat"] = bool(account_player and not
                    open_seat_invitation_error(g, user_id=auth_identity.user_id))
                entry["invite_retry_after_seconds"] = max(game_invite_cooldown_remaining(g), account_invite_retry)
            if requested_game_type == ZILCH_GAME_TYPE:
                current_player_id, current_player_name = _lobby_current_player(g)
                entry["current_player_id"] = current_player_id
                entry["current_player_name"] = current_player_name
                entry["final_round"] = _zilch_lobby_final_round(g)
                entry["play_mode"] = g.get("_play_mode", "multiplayer")
                entry["participants"] = _zilch_lobby_participants(g, admin_ids=admin_ids)
                entry["participant_count"] = len(entry["participants"])
                entry["expected_participants"] = zilch_expected_participant_count(g)
                entry["expected_connections"] = zilch_expected_connection_count(g)
                entry["spectator_available"] = zilch_spectating_available(g)
                entry["cpu_strategy"] = _zilch_cpu_strategy(g)
                entry["my_cpu_host"] = _is_zilch_cpu_host(g, auth_identity.user_id if auth_identity else None)
                solo = zilch_solo_objective_projection(g)
                entry["solo_objective"] = solo
                entry["solo_metrics"] = dict(solo.get("metrics") or {}) if isinstance(solo, dict) else None
                entry["my_solo_host"] = _is_zilch_solo_host(g, auth_identity.user_id if auth_identity else None)
            lst.append(entry)
        except (KeyError, TypeError, ValueError):
            logger.warning("Skipping malformed game %s in lobby response", gid, exc_info=True)
            continue
    return {"games": lst, "online_users": online_user_count()}


@app.post("/api/games/{game_id}/notify-open-seat")
async def api_game_notify_open_seat(game_id: str, request: Request):
    """Let a seated player invite opted-in accounts within the product audience."""
    from .moderation import ensure_play_allowed
    from .watten_open_seat import maybe_notify_open_seat

    native_response = await maybe_notify_open_seat(game_id, request, games.get(game_id))
    if native_response is not None:
        return native_response

    identity = require_user(request)
    require_csrf(request, identity)
    ensure_play_allowed(identity)
    if not web_push_available():
        raise HTTPException(status_code=503, detail="web_push_unavailable")
    sweep_timeouts()
    game = games.get(game_id)
    if not game or not can_access_game(identity, game):
        raise HTTPException(status_code=404, detail="game_not_found")
    invitation_error = open_seat_invitation_error(game, user_id=identity.user_id)
    if invitation_error:
        status_code = 403 if invitation_error == "game_invite_not_player" else 409
        raise HTTPException(status_code=status_code, detail=invitation_error)
    cooldown_seconds = game_invite_cooldown_remaining(game)
    if cooldown_seconds:
        raise HTTPException(
            status_code=429,
            detail={"code": "game_invite_cooldown", "retry_after_seconds": cooldown_seconds},
            headers={"Retry-After": str(cooldown_seconds)},
        )
    account_cooldown = claim_game_invite_push(identity.user_id)
    if account_cooldown:
        raise HTTPException(
            status_code=429,
            detail={"code": "game_invite_account_cooldown", "retry_after_seconds": account_cooldown},
            headers={"Retry-After": str(account_cooldown)},
        )
    subscriptions = game_invite_push_recipients(game, sender_user_id=identity.user_id)
    if not subscriptions:
        # Do not reveal whether particular players use Push. The actor merely
        # learns that no delivery was attempted. The account cooldown still
        # applies, even when no opted-in player is currently reachable.
        return {"ok": True, "notified": False, **({"retry_after_seconds": GAME_INVITE_PUSH_ACCOUNT_COOLDOWN_SECONDS}
                if game_type_from_state(game) == HAUSDEPP_GAME_TYPE else {})}
    # Persist the room-level flood barrier before issuing external network
    # requests, so a double click or concurrent tab cannot dispatch duplicates.
    mark_game_invite_push_sent(game)
    save_active_game(game)
    dispatch = await dispatch_game_invite_push(game, subscriptions, sender_user_id=identity.user_id)
    return {
        "ok": True,
        "notified": bool(dispatch.accepted),
        **({"retry_after_seconds": game_invite_cooldown_remaining(game)}
           if game_type_from_state(game) == HAUSDEPP_GAME_TYPE else {}),
    }


@app.get("/api/games/{game_id}")
async def game_info_route(
    game_id: str,
    request: Request,
    passphrase: str | None = Query(default=None, alias="pass"),
    check: int = Query(default=0),
):
    game = games.get(game_id)
    if game is None:
        from .watten_access import watten_request_enabled

        identity = resolve_session(request) if watten_request_enabled(request) else None
        if identity is not None:
            from .watten_http import _identity as watten_http_identity
            from .watten_recovery import restore_owned_watten_game

            identity = watten_http_identity(request)
            try:
                game = restore_owned_watten_game(game_id, identity.user_id)
            except (ValueError, SQLAlchemyError) as exc:
                raise HTTPException(status_code=503, detail="watten_storage_unavailable",
                                    headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"}) from exc
    if game and game_type_from_state(game) == "watten":
        from .watten_http import detail_watten_http

        return await detail_watten_http(request, game, passphrase, check)
    return await run_in_threadpool(game_info, game_id, request, passphrase, check)


def game_info(
    game_id: str,
    request: Request,
    passphrase: str | None = Query(default=None, alias="pass"),
    check: int = Query(default=0),
):
    """API: Detailinfos zu einem Spiel inkl. Fortschritt/Player-Status."""
    sweep_timeouts()
    g = games.get(game_id)
    if not g:
        return {"exists": False}
    if game_type_from_state(g) == "watten":
        # Native Watten reads require its asynchronous table coordinator.
        raise HTTPException(status_code=404, detail="game_not_found")
    auth_identity = resolve_session(request)
    if not can_access_game(auth_identity, g):
        raise HTTPException(status_code=404, detail="game_not_found")

    from .admin_help import has_active_help_claim

    helping = bool(auth_identity and has_active_help_claim(auth_identity.user_id, game_id))

    # Preflight: falls ?check=1 angegeben ist, Passwort hart pruefen und frueh beenden
    if check == 1:
        if g.get("_passphrase") and not helping:
            # Bei gesperrtem Spiel: fehlendes ODER falsches Passwort => 403
            if not passphrase or not _passphrase_matches(g, {"pass": passphrase}):
                raise HTTPException(status_code=403, detail="wrong_passphrase")
        # OK -> kurzer Erfolg, Client prueft nur .ok
        return {"ok": True, "exists": True}

    # optional: Passphrase validieren, falls mitgegeben
    if g.get("_passphrase") and passphrase is not None and not helping:
        if not _passphrase_matches(g, {"pass": passphrase}):
            raise HTTPException(status_code=403, detail="wrong_passphrase")
    admin_ids = active_admin_user_ids(player.get("user_id") for player in _game_public_role_identities(g))
    if game_type_from_state(g) == ZILCH_GAME_TYPE:
        hydrate_zilch_achievement_ranks(
            [
                *[player for player in g.get("_players", []) if isinstance(player, dict)],
                *zilch_participants(g),
            ]
        )
    else:
        refresh_game_achievement_ranks(g)
    offline = _offline_players(g)
    hydrate_admin_status(offline, admin_ids=admin_ids)
    pause_reason = multiplayer_pause_reason(g)
    pause_left = pause_remaining_seconds(g)
    result = {
        "exists": True,
        "id": game_id,
        "game_type": game_type_from_state(g),
        "name": g["_name"],
        "mode": g["_mode"],
        "hardcore": bool(g.get("_hardcore", False)),
        "players": len(g["_players"]),
        "expected": g["_expected"],
        "started": g["_started"],
        "finished": g["_finished"],
        "aborted": g.get("_aborted", False),
        "abort_reason": g.get("_abort_reason") if g.get("_aborted") else None,
        "locked": bool(g.get("_passphrase")) and not helping,
        "admin_help_access": helping,
        "waiting": [p.get("name", "Player") for p in g["_players"]],
        "connected": {str(p.get("id")): _player_connected(p) for p in g.get("_players", [])},
        "player_statuses": [
            public_player_payload(p, connected=_player_connected(p), admin_ids=admin_ids)
            for p in g.get("_players", [])
        ],
        "offline": offline,
        "paused": bool(pause_reason),
        "pause_reason": pause_reason,
        "manual_pause": bool(g.get("_manual_pause")),
        "pause_remaining_seconds": pause_left,
        "pause_remaining_label": _format_duration_hm(pause_left),
        "timeout_seconds": timeout_seconds(),
        "timeout_label": _format_duration_hm(timeout_seconds()),
        "progress": (
            project_game_progress(g)
            if g.get("_started") and not g.get("_finished") and not g.get("_aborted", False)
            else []
        ),
    }
    if game_type_from_state(g) == HAUSDEPP_GAME_TYPE:
        from .hausdepp_state import hausdepp_progress, hausdepp_waiting_summary
        from .hausdepp_tournament import project_hausdepp_tournament

        account_player = next((player for player in g.get("_players", [])
                               if auth_identity and player.get("user_id") == auth_identity.user_id), None)
        result.update({"play_mode": g.get("_play_mode"), "participants": hausdepp_progress(g),
                       "participant_count": len(g.get("_participants", [])),
                       "expected_participants": g["_expected"],
                       "expected_connections": g.get("_expected_connections"),
                       "current_player_id": (g.get("_turn") or {}).get("player_id"),
                       "my_player_id": account_player["id"] if account_player else None,
                       "spectator_available": bool(g.get("_started")),
                       "tournament": project_hausdepp_tournament(g), **hausdepp_waiting_summary(g)})
    if game_type_from_state(g) == ZILCH_GAME_TYPE:
        current_player_id, current_player_name = _lobby_current_player(g)
        solo_projection = zilch_solo_objective_projection(g)
        result.update(
            {
                "play_mode": g.get("_play_mode", "multiplayer"),
                "participants": _zilch_lobby_participants(g, admin_ids=admin_ids),
                "participant_count": len(zilch_participants(g)),
                "expected_participants": zilch_expected_participant_count(g),
                "expected_connections": zilch_expected_connection_count(g),
                "spectator_available": zilch_spectating_available(g) or helping,
                "cpu_strategy": _zilch_cpu_strategy(g),
                "my_cpu_host": _is_zilch_cpu_host(g, auth_identity.user_id if auth_identity else None),
                "my_solo_host": _is_zilch_solo_host(g, auth_identity.user_id if auth_identity else None),
                "solo_objective": solo_projection,
                "solo_metrics": dict(solo_projection.get("metrics") or {}) if isinstance(solo_projection, dict) else None,
                "current_player_id": current_player_id,
                "current_player_name": current_player_name,
                "final_round": _zilch_lobby_final_round(g),
            }
        )
    return result


@app.get("/api/leaderboard")
async def get_leaderboard():
    return await build_leaderboard(LEADERBOARD_FILES)


@app.get("/api/game_from_leaderboard/{game_id}")
def api_game_from_leaderboard(game_id: str, request: Request):
    # The result stays public; the session only decides whether this visitor
    # may read the table chat that players wrote during the game.
    identity = resolve_session(request)
    return game_from_leaderboard(
        LEADERBOARD_FILES,
        game_id,
        viewer_user_id=identity.user_id if identity else None,
    )


@app.get("/api/hausdepp/results")
def api_hausdepp_results(request: Request):
    from .hausdepp_results import list_hausdepp_results_for_user

    identity = _require_hausdepp_access(request)
    return {"results": list_hausdepp_results_for_user(identity.user_id)}


@app.post("/api/hausdepp/games/{source_id}/rematch")
async def api_hausdepp_rematch(source_id: str, request: Request):
    from .hausdepp_rematch import RematchError, create_rematch, deliver_rematch_invitations
    from .moderation import ensure_play_allowed

    identity = _require_hausdepp_access(request)
    require_csrf(request, identity)
    ensure_play_allowed(identity)
    sweep_timeouts()
    try:
        result = create_rematch(source_id, identity.user_id,
                                before_create=lambda: enforce_game_creation_rate_limit(request))
    except RematchError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc
    if result["created"]:
        record_game_action(HAUSDEPP_GAME_TYPE, "game_created", mode=games[result["game_id"]]["_mode"])
        await deliver_rematch_invitations(source_id)
    return result


@app.get("/api/hausdepp/invitations")
def api_hausdepp_invitations(request: Request):
    from .hausdepp_rematch import pending_invitations

    identity = _require_hausdepp_access(request)
    sweep_timeouts()
    return pending_invitations(identity.user_id)


@app.post("/api/hausdepp/invitations/{invitation_id}/{action}")
def api_hausdepp_invitation_response(invitation_id: str, action: str, request: Request):
    from .hausdepp_rematch import RematchError, respond_to_invitation
    from .moderation import ensure_play_allowed

    identity = _require_hausdepp_access(request)
    require_csrf(request, identity)
    ensure_play_allowed(identity)
    if action not in {"accept", "decline"}:
        raise HTTPException(status_code=404, detail="hausdepp_invitation_not_found")
    sweep_timeouts()
    try:
        return respond_to_invitation(invitation_id, identity.user_id, accept=action == "accept")
    except RematchError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc


@app.get("/api/hausdepp/account")
def api_hausdepp_account(request: Request, limit: int = Query(default=12, ge=1, le=30),
                         before: str | None = Query(default=None, max_length=512)):
    from .hausdepp_account import build_hausdepp_account_for_user

    identity = _require_hausdepp_access(request)
    try:
        return build_hausdepp_account_for_user(identity.user_id, before=before, limit=limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="hausdepp_invalid_cursor") from exc


@app.get("/api/hausdepp/leaderboard")
def api_hausdepp_leaderboard(request: Request, players: int | None = Query(default=None, ge=2, le=6),
                            limit: int = Query(default=50, ge=1, le=50)):
    from .hausdepp_leaderboard import build_hausdepp_leaderboard

    identity = _require_hausdepp_access(request)
    return build_hausdepp_leaderboard(identity.user_id, players=players, limit=limit)


@app.get("/api/hausdepp/achievements/recent")
def api_hausdepp_recent_achievement_feed(
    request: Request,
    page: int = Query(1, ge=1),
    difficulty: AchievementDifficulty | None = Query(None),
) -> dict[str, object]:
    """Return the newest Hausdepp unlocks for the signed-in standings page."""
    from .hausdepp_achievement_feed import list_hausdepp_achievement_feed

    identity = _require_hausdepp_access(request)
    return list_hausdepp_achievement_feed(identity.user_id, page=page, difficulty=difficulty)


@app.post("/api/hausdepp/account/acknowledge")
def api_acknowledge_hausdepp_presentation(payload: HausdeppPresentationAckReq, request: Request):
    from .hausdepp_achievements import acknowledge_hausdepp_presentation

    identity = _require_hausdepp_access(request)
    require_csrf(request, identity)
    try:
        return {"ok": True, **acknowledge_hausdepp_presentation(identity.user_id, payload.revision)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="hausdepp_invalid_acknowledgement") from exc


@app.get("/api/hausdepp/progress-notices")
def api_hausdepp_progress_notices(request: Request):
    from .hausdepp_notices import pending_hausdepp_notices

    identity = _require_hausdepp_access(request)
    return pending_hausdepp_notices(identity.user_id)


@app.post("/api/hausdepp/progress-notices/{notice_key}/acknowledge")
def api_acknowledge_hausdepp_notice(notice_key: str, request: Request):
    from .hausdepp_notices import acknowledge_hausdepp_notice

    identity = _require_hausdepp_access(request)
    require_csrf(request, identity)
    try:
        return acknowledge_hausdepp_notice(identity.user_id, notice_key)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="hausdepp_invalid_notice") from exc


@app.get("/api/zilch/results")
def api_zilch_results(request: Request):
    """Return only the authenticated preview user's own private history."""
    identity = _require_zilch_preview(request)
    return {"results": list_zilch_results_for_user(identity.user_id)}


@app.get("/api/zilch/results/{game_id}")
def api_zilch_result(game_id: str, request: Request):
    """Read the caller's known-version Zilch result without ZDWA projection."""
    identity = _require_zilch_preview(request)
    result = load_zilch_result_for_user(game_id, identity.user_id)
    if result is None:
        raise HTTPException(status_code=404, detail="result_not_found")
    return {"result": result}


@app.get("/api/zilch/statistics")
def api_zilch_statistics(request: Request) -> dict[str, object]:
    """Return only the authenticated preview user's Zilch-only statistics."""
    identity = _require_zilch_preview(request)
    # The user relation is intentionally never a client parameter.  Zilch
    # statistics are private account data, not a public profile projection.
    return get_zilch_personal_statistics(identity.user_id)


@app.get("/api/zilch/leaderboards/categories")
def api_zilch_leaderboard_categories(request: Request) -> dict[str, object]:
    """Expose safe public metadata for Zilch's account-backed tables."""
    _require_zilch_access(request)
    return {"version": 1, "categories": list_zilch_leaderboard_categories()}


@app.get("/api/zilch/leaderboards")
def api_zilch_leaderboards(
    request: Request,
    category: str = Query("solo_sprint", max_length=48),
    strategy: str | None = Query(None, max_length=32),
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1),
) -> dict[str, object]:
    """Read one bounded, server-calculated public Zilch leaderboard."""
    identity = _require_zilch_access(request)
    try:
        return get_zilch_leaderboard(
            category,
            strategy=strategy,
            offset=offset,
            limit=limit,
            current_user_id=identity.user_id if identity else None,
        )
    except ZilchStatisticsInputError as exc:
        raise HTTPException(status_code=400, detail=exc.code) from exc


@app.get("/api/zilch/achievement-ranks")
def api_zilch_achievement_ranks(request: Request) -> dict[str, object]:
    """Return the public Zilch-only rank ladder."""
    _require_zilch_access(request)
    return zilch_achievement_rank_legend_payload()


@app.get("/api/zilch/achievements/recent")
def api_zilch_recent_achievement_feed(
    request: Request,
    page: int = Query(1, ge=1),
    difficulty: AchievementDifficulty | None = Query(None),
) -> dict[str, object]:
    """Return the public Zilch achievement timeline under its audience policy."""

    _require_zilch_access(request)
    return list_zilch_achievement_feed(page=page, difficulty=difficulty)


def _safe_zilch_achievement_profile(user_id: int, *, public: bool = False) -> dict[str, object]:
    """Return an award projection without private game evidence.

    A public player page may show the same completed/locked collection as the
    established ZDWA profile, but it must never reveal a private result URL or
    the source game that earned an award.  The account owner's own API retains
    that source only for its terminal-award handoff.
    """
    profile = get_zilch_achievement_profile(user_id)
    player = profile.get("player") if isinstance(profile, dict) else None
    if isinstance(player, dict) and player.get("username"):
        # The public account ID, also exposed by the ZDWA profile, lets the
        # viewer select this exact account without trusting a typed name.
        profile = {**profile, "player": {
            "username": str(player["username"]), **({"id": user_id} if public else {}),
            "is_admin": player.get("is_admin") is True,
        }}
    if public:
        for collection_name in ("unlocked", "locked", "pending"):
            collection = profile.get(collection_name) if isinstance(profile, dict) else None
            if not isinstance(collection, list):
                continue
            profile[collection_name] = [
                {
                    key: value
                    for key, value in item.items()
                    if key not in {
                        "source_game_id",
                        "presentation_game_id",
                        "source_evidence_id",
                        "queued_at",
                        "acknowledged_at",
                    }
                }
                for item in collection
                if isinstance(item, dict)
            ]
    return profile


def _zilch_achievement_http_error(exc: ZilchAchievementError | ZilchAchievementSyncError) -> HTTPException:
    """Keep private award errors compact without disclosing source evidence."""
    code = getattr(exc, "code", "zilch_achievement_unavailable")
    if code in {
        "zilch_achievement_user_not_found",
        "zilch_achievement_unknown_key",
        "zilch_achievement_not_unlocked",
        "zilch_achievement_delivery_missing",
        "zilch_achievement_rank_delivery_missing",
    }:
        return HTTPException(status_code=404, detail="zilch_achievement_not_found")
    return HTTPException(status_code=503, detail="zilch_achievements_unavailable")


@app.get("/api/zilch/achievements")
def api_zilch_achievements(request: Request) -> dict[str, object]:
    """Return only the current preview account's private Zilch awards."""
    identity = _require_zilch_preview(request)
    try:
        return _safe_zilch_achievement_profile(identity.user_id)
    except (ZilchAchievementError, ZilchAchievementSyncError) as exc:
        raise _zilch_achievement_http_error(exc) from exc


@app.get("/api/zilch/players/{username}/achievements")
def api_zilch_player_achievements(username: str, request: Request) -> dict[str, object]:
    """Read an active player's safe public Zilch award collection."""
    _require_zilch_access(request)
    normalized_username = normalize_username(username)
    if not normalized_username:
        raise HTTPException(status_code=404, detail="zilch_achievement_not_found")
    with session_scope() as db:
        user_id = db.scalar(
            select(User.id).where(
                User.username_normalized == normalized_username,
                User.is_active.is_(True),
            )
        )
    if user_id is None:
        raise HTTPException(status_code=404, detail="zilch_achievement_not_found")
    try:
        profile = _safe_zilch_achievement_profile(int(user_id), public=True)
    except (ZilchAchievementError, ZilchAchievementSyncError) as exc:
        raise _zilch_achievement_http_error(exc) from exc
    with session_scope() as db:
        profile["abandonment_statistics"] = abandonment_statistics_for_user(db, int(user_id))
    return profile


@app.get("/api/zilch/achievements/pending")
def api_zilch_pending_achievements(request: Request) -> dict[str, object]:
    """Read the caller's reload-safe, not-yet-acknowledged award queue."""
    identity = _require_zilch_preview(request)
    try:
        return pending_zilch_awards(identity.user_id)
    except (ZilchAchievementError, ZilchAchievementSyncError) as exc:
        raise _zilch_achievement_http_error(exc) from exc


@app.post("/api/zilch/achievements/{achievement_key}/acknowledge")
def api_acknowledge_zilch_achievement(achievement_key: str, request: Request) -> dict[str, object]:
    """Acknowledge a presentation only; it can never grant an award."""
    identity = _require_zilch_preview(request)
    require_csrf(request, identity)
    try:
        acknowledgement = acknowledge_zilch_award(identity.user_id, achievement_key)
    except (ZilchAchievementError, ZilchAchievementSyncError) as exc:
        raise _zilch_achievement_http_error(exc) from exc
    return {"ok": True, **acknowledgement}


@app.post("/api/zilch/achievement-rank/acknowledge")
def api_acknowledge_zilch_rank_upgrade(request: Request) -> dict[str, object]:
    """Acknowledge only the caller's latest pending Zilch rank-up card."""
    identity = _require_zilch_preview(request)
    require_csrf(request, identity)
    try:
        acknowledgement = acknowledge_zilch_rank_upgrade(identity.user_id)
    except (ZilchAchievementError, ZilchAchievementSyncError) as exc:
        raise _zilch_achievement_http_error(exc) from exc
    return {"ok": True, **acknowledgement}


@app.get("/api/zilch/rules")
def api_zilch_rules(request: Request) -> dict[str, object]:
    """Return the small authoritative rules projection used by the public UI."""
    _require_zilch_access(request)
    solo_definition = validate_zilch_solo_objective_definition(
        ZILCH_SOLO_SPRINT_OBJECTIVE_ID,
        ZILCH_SOLO_SPRINT_OBJECTIVE_VERSION,
    )
    return {
        "ruleset": ZILCH_RULESET_VERSION,
        "dice_count": ZILCH_DICE_COUNT,
        "target_score": ZILCH_TARGET_SCORE,
        "bank_minimum": ZILCH_BANK_MINIMUM,
        "third_roll_minimum": ZILCH_THIRD_ROLL_MINIMUM,
        "confirmation_minimum": ZILCH_CONFIRMATION_MINIMUM,
        "third_zilch_penalty": ZILCH_ZILCH_STREAK_PENALTY,
        "solo_objective": solo_definition.payload(),
        "scoring": {
            "single_one": 100,
            "single_five": 50,
            "three_ones": 1_000,
            "of_a_kind_multiplier_after_three": 2,
            "straight": 2_000,
            "three_pairs": 1_500,
            "nothing_bonus": 500,
        },
    }


@app.post("/api/games")
async def api_games_create(req: CreateReq, request: Request):
    """API: Neues Spiel anlegen (Name, Modus, optional Passphrase)."""
    from .moderation import ensure_play_allowed

    identity = resolve_session(request)
    ensure_play_allowed(identity)
    voice_source = None
    if req.source_game_id is not None:
        if req.game_type != DEFAULT_GAME_TYPE:
            raise HTTPException(status_code=400, detail="zdwa_voice_invalid_source")
        identity = require_user(request)
        require_csrf(request, identity)
        voice_source = games.get(req.source_game_id)
        if voice_source is None:
            raise HTTPException(status_code=404, detail="zdwa_voice_source_not_found")
        if (game_type_from_state(voice_source) != DEFAULT_GAME_TYPE or not voice_source.get("_finished")
                or voice_source.get("_aborted")):
            raise HTTPException(status_code=409, detail="zdwa_voice_source_unavailable")
        if not any(type(player.get("user_id")) is int and player["user_id"] == identity.user_id
                   and not player.get("is_cpu") and player.get("type") != "cpu"
                   for player in voice_source.get("_players", [])):
            raise HTTPException(status_code=403, detail="zdwa_voice_source_forbidden")
    if req.game_type == "watten":
        from .watten_access import require_watten_access
        from .watten_http import create_watten_http

        require_watten_access(request, identity)
        enforce_game_creation_rate_limit(request)
        return create_watten_http(request, req)
    guest_host_token: str | None = None
    if req.game_type == ZILCH_GAME_TYPE:
        identity = _require_zilch_access(request)
    if req.game_type == HAUSDEPP_GAME_TYPE:
        identity = _require_hausdepp_access(request)
        require_csrf(request, identity)
    enforce_game_creation_rate_limit(request)
    cpu_policy = ZILCH_CPU_BASELINE_POLICY
    if req.game_type == ZILCH_GAME_TYPE and req.play_mode == ZILCH_CPU_MODE and identity is not None:
        # Finish the read before the factory publishes a room in the live
        # registry. The newly created game is never exposed half-configured.
        completed = await run_in_threadpool(zilch_cpu_completed_experience, identity.user_id)
        if completed >= ZILCH_CPU_EXPERIENCE_THRESHOLD:
            cpu_policy = ZILCH_CPU_CONTINUATION_POLICY
    gid = str(uuid.uuid4())[:8]
    if req.game_type == HAUSDEPP_GAME_TYPE:
        from .hausdepp_state import new_hausdepp_game

        # Registered only after its strict host binding below.
        g = new_hausdepp_game(gid, req.name, req.mode, register=False)
    else:
        g = create_game_state(gid, req.name, req.mode, req.game_type)
    if req.game_type == DEFAULT_GAME_TYPE:
        g["_voice_enabled"] = req.voice_enabled
        if voice_source is not None:
            from .hausdepp_voice import _roster, carry_voice_room

            g["_voice_group_id"] = voice_source.get("_voice_group_id", voice_source["_id"])
            carry_voice_room(voice_source, g, _roster(voice_source))
    if req.game_type == HAUSDEPP_GAME_TYPE:
        from .hausdepp_state import configure_hausdepp_game

        configure_hausdepp_game(g, host_user_id=identity.user_id, cpu_count=req.cpu_count or 0,
                                tournament=req.tournament, waiting_mode=req.waiting_mode, manual_start=req.manual_start,
                                voice_enabled=req.voice_enabled, four_of_a_kind_as_ten=req.four_of_a_kind_as_ten)
    if req.game_type == ZILCH_GAME_TYPE and req.play_mode == ZILCH_CPU_MODE:
        # The creator is the only human seat.  The CPU is a durable domain
        # participant and receives neither account data nor a socket record.
        if identity is None:
            guest_host_token = secrets.token_urlsafe(32)
        configure_zilch_cpu_game(
            g,
            cpu_policy=cpu_policy,
            **({"host_user_id": identity.user_id} if identity else {"host_token": guest_host_token}),
        )
    elif req.game_type == ZILCH_GAME_TYPE and req.play_mode == ZILCH_SOLO_MODE:
        # The host is the only durable human seat. The Objective is fixed by
        # the server; no browser parameter can tune target or ranking.
        if identity:
            configure_zilch_solo_game(g, host_user_id=identity.user_id)
        else:
            guest_host_token = secrets.token_urlsafe(32)
            configure_zilch_solo_game(g, host_token=guest_host_token)
    g["_passphrase"] = req.passphrase or None
    g["_hardcore"] = bool(req.hardcore or False)
    if req.game_type == HAUSDEPP_GAME_TYPE or (
            req.game_type == ZILCH_GAME_TYPE and req.play_mode in {ZILCH_CPU_MODE, ZILCH_SOLO_MODE}):
        from .game_lifecycle import AdmissionError, commit_room_binding, discard_new_room

        # A host-bound room and its exact account membership commit together
        # before anyone can reach it; failure leaves no registry entry or row.
        try:
            commit_room_binding(g, [identity.user_id] if identity else [])
        except AdmissionError as exc:
            discard_new_room(g)
            forbidden = (exc.code == "account_retired_or_inactive"
                         or exc.code.startswith("hausdepp_feature_") and exc.code != "hausdepp_feature_settings_unavailable")
            raise HTTPException(status_code=403 if forbidden else 503,
                                detail=exc.code) from exc
        games[gid] = g
    else:
        save_active_game(g)
    record_game_action(req.game_type, "game_created", mode=(req.play_mode if req.game_type == ZILCH_GAME_TYPE
                                                          else "hardcore" if g["_hardcore"] else req.mode))
    response: dict[str, str] = {"game_id": gid}
    if voice_source is not None:
        response.update(source_game_id=req.source_game_id, voice_group_id=g["_voice_group_id"])
    if guest_host_token:
        response["host_token"] = guest_host_token
    return response


# Brave/Chromium DevTools Ping unterdrücken
@app.get("/.well-known/appspecific/com.chrome.devtools")
async def chrome_devtools_placeholder():
    """Unterdrückt DevTools-WS-Probes von Chrome/Brave mit einfacher 200-Response."""
    return {"ok": True}


# -----------------------------
# Leaderboard/Stats Hilfsfunktionen
# -----------------------------
@app.delete("/api/admin/completed-games/{game_id}")
def admin_delete_completed_game(game_id: str, payload: DeleteCompletedGameReq, request: Request):
    identity = require_admin(request)
    require_csrf(request, identity)
    if payload.confirmation_game_id != game_id:
        raise HTTPException(status_code=400, detail="game_delete_confirmation_mismatch")
    stored_type = completed_game_type_for_id(game_id)
    if stored_type == "watten":
        from .watten_access import require_watten_access

        require_watten_access(request, identity)
        raise HTTPException(status_code=409, detail="watten_result_delete_unsupported")
    if stored_type == HAUSDEPP_GAME_TYPE and not can_access_hausdepp(identity):
        raise HTTPException(status_code=404, detail="game_not_found")
    if stored_type == ZILCH_GAME_TYPE and not can_access_zilch_preview(identity):
        # A general application administrator is not automatically a member
        # of the deliberately narrow Zilch preview cohort.
        raise HTTPException(status_code=404, detail="game_not_found")
    try:
        deleted = delete_completed_game(
            game_id=game_id,
            admin_user_id=identity.user_id,
            reason=payload.reason,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="game_not_found") from exc
    except ValueError as exc:
        detail = str(exc)
        status_code = 409 if detail in {"game_already_deleted", "game_history_changed"} else 400
        raise HTTPException(status_code=status_code, detail=detail) from exc
    if deleted["game_type"] == DEFAULT_GAME_TYPE:
        _remove_deleted_game_from_files(deleted)
        affected_user_ids = set(deleted["affected_user_ids"])
        sync_achievements_for_users(affected_user_ids)
        try:
            sync_zilch_cross_game_achievements_for_users(affected_user_ids)
        except ZilchAchievementSyncError:
            logger.exception("Queued shared Zilch achievement cleanup after deleting %s", deleted["game_id"])
            deleted["achievement_cleanup_pending"] = True
    elif deleted["game_type"] == ZILCH_GAME_TYPE:
        # The isolated service removes source evidence and recomputes only
        # these private Zilch awards.  It never touches ZDWA achievement
        # marks, titles, JSON aggregates, or public profile projections.
        try:
            remove_zilch_result_from_achievements(
                deleted["game_id"],
                user_ids=deleted["affected_user_ids"],
            )
        except ZilchAchievementSyncError:
            # The typed result and tombstone are already durable.  Do not
            # pretend that deletion failed or leak a server error after that
            # fact; the bounded startup tombstone pass will retry the only
            # still-pending private cleanup.
            logger.exception("Queued Zilch achievement cleanup after deleting %s", deleted["game_id"])
            deleted["achievement_cleanup_pending"] = True
        # Removing a Zilch result can also break a paired-day condition in the
        # public ZDWA collection.  That collection remains isolated, so refresh
        # it explicitly after the typed deletion is durable.
        sync_achievements_for_users(set(deleted["affected_user_ids"]))
    return {
        "ok": True,
        "game_id": deleted["game_id"],
        "affected_user_ids": deleted["affected_user_ids"],
        "achievement_cleanup_pending": bool(deleted.get("achievement_cleanup_pending", False)),
    }


def _remove_deleted_game_from_files(deleted: dict) -> None:
    remove_deleted_game_from_files(LEADERBOARD_FILES, deleted)


def _finalize_and_log_results(g: GameDict):
    return finalize_completed_game(g, files=LEADERBOARD_FILES)


def _recover_terminal_completed_games() -> None:
    """Retry durable finalization after a restart without inventing state.

    Terminal snapshots are retained by ``active_games`` until their typed
    finalizer succeeds.  Malformed legacy Zilch terminals intentionally stay
    in storage for inspection rather than being deleted or coerced into ZDWA.
    """
    for game_id, game in list(games.items()):
        if not game.get("_finished") or game.get("_aborted") or game.get("_completion_persisted"):
            continue
        prior_completion = game.get("_final_completion")
        if (
            isinstance(prior_completion, dict)
            and prior_completion.get("persistence_error") == "zilch_result_invalid_solo_progress"
            and repair_overcounted_zilch_solo_terminal_duration(game)
        ):
            logger.info("Recovered overcounted active duration for terminal Solo game %s", game_id)
        try:
            completion = _finalize_and_log_results(game)
        except Exception:
            logger.exception("Could not recover terminal game %s", game_id)
            continue
        if (
            isinstance(completion, dict)
            and completion.get("result_persisted")
            and not completion.get("achievement_sync_pending")
        ):
            game["_final_completion"] = completion
            from .hausdepp_tournament import tournament_is_pending

            if not tournament_is_pending(game):
                games.pop(game_id, None)


# -----------------------------
# WebSocket
# -----------------------------
@app.websocket("/ws/lobby-chat")
async def ws_lobby_chat(websocket: WebSocket) -> None:
    host_context = (HAUSDEPP_GAME_TYPE if is_hausdepp_host(websocket)
                    else ZILCH_GAME_TYPE if is_zilch_host(websocket) else DEFAULT_GAME_TYPE)
    # Product hosts supply their own label. Explicit contexts keep same-origin
    # compatibility lobbies correctly tagged without changing chat audiences.
    context = lobby_chat_context(websocket.query_params.get("context"), fallback=host_context)
    await serve_lobby_chat_websocket(
        websocket,
        hub=lobby_chat_hub,
        context=context,
        reserve_connection=_reserve_websocket,
        release_connection=_release_websocket,
    )


@app.websocket("/ws/friend-activity")
async def ws_friend_activity(websocket: WebSocket) -> None:
    """Independent, account-only live notices for selected players' starts."""
    await serve_friend_activity_websocket(
        websocket,
        reserve_connection=_reserve_websocket,
        release_connection=_release_websocket,
    )


@app.websocket("/ws/{game_id}")
async def ws_game(websocket: WebSocket, game_id: str) -> None:
    await serve_game_websocket(
        websocket,
        game_id,
        reserve_connection=_reserve_websocket,
        release_connection=_release_websocket,
        finalize_game=_finalize_and_log_results,
        timeout_abort_publisher=_publish_timeout_abort,
        manual_zilch_abort_publisher=_retire_manual_abort,
    )
