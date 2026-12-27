import { initializeSuiteHeader } from "../shell/header.js";
import { apiFetch, authError, escapeHtml, loadAuth, logout, mountAccountVerification, revealAccountSetting, mountEmailSettings, mountPasskeySettings, mountPasskeyPrompt, mountUsernameSettings } from "../shared/auth.js";
import { mountLobbyChat } from "../shared/lobby-chat.js";
import { mountRegistrationForm, registrationFormMarkup } from "../shared/registration.js";
import { initializeGameViewport } from "../shared/game-viewport.js";
import { initializeReleaseNotes } from "../shared/release-notes.js";
import { mountAccountMergeNotice } from "../shared/account-merge-notice.js";
import { initializePushOptInPrompt } from "../shared/push-optin-prompt.js";
import { mountAllowlistSettings, mountProfileAllowlist } from "../shared/player-allowlist.js";
import { mountPlayerSearch } from "../shared/player-search.js";
import { mountAchievementFeed } from "../shared/achievement-feed.js";
import { adminProfileMarkup, avatarMarkup, replaceChildrenPreservingAvatars } from "../shared/avatar.js";
import { mountAvatarUpload } from "../shared/avatar-upload.js";
import { renderAccountBans, setAdminHelpGameContext } from "../shared/admin-help.js";
import { mountFriendActivitySettings } from "../shared/friend-activity.js";
import { createGameTour, mountTourSettings } from "../shared/game-tours.js";
import {
  bindPushPreferences, devicePushStatusMessage,
  disableGameInvitePush,
  enableGameInvitePush,
  getGameInvitePushStatus,
  requestGameInvitePush,
  syncPushPreferences,
  webPushErrorMessage,
} from "../shared/web-push.js";
import { initializeAppMode } from "../multigame/app-mode.js";
import {
  applyZilchRouteLinks,
  normalizeZilchPageUrl,
  zdwaAppEntryUrl,
  zilchPath,
  zilchRoutePath,
} from "../multigame/routes.js";

const root = document.querySelector("[data-zilch-root]");
const zilchBeginnerTour = createGameTour("zilch");
initializeGameViewport();
const content = document.getElementById("zilchContent");
const liveAnnouncements = document.getElementById("zilchLiveAnnouncements");
applyZilchRouteLinks();
const currentZilchRoute = zilchRoutePath(window.location.pathname);
const gameIdMatch = currentZilchRoute?.match(/^\/spiel\/([^/]+)(\/zuschauen)?$/);
const spectatorRoute = Boolean(gameIdMatch?.[2]);
const resultIdMatch = currentZilchRoute?.match(/^\/ergebnis\/([^/]+)$/);
function decodedPathSegment(match) {
  if (!match?.[1]) return null;
  try { return decodeURIComponent(match[1]); } catch (_) { return null; }
}
const gameId = decodedPathSegment(gameIdMatch);
const resultId = decodedPathSegment(resultIdMatch);
// The Zilch shell also serves account and leaderboard routes, where the
// cross-game switch remains useful. A live table has its own leave flow, so
// remove that switch before the shared app-mode controller can bind or reveal
// it on an auth refresh.
if (gameId) document.querySelector("[data-game-switch]")?.remove();
const historyRoute = currentZilchRoute === "/historie";
const rulesRoute = currentZilchRoute === "/regeln";
const statisticsRoute = currentZilchRoute === "/statistiken";
const leaderboardsRoute = currentZilchRoute === "/bestenlisten";
const achievementsRoute = currentZilchRoute === "/erfolge";
const accountRoute = currentZilchRoute === "/konto";
const playerAchievementsMatch = currentZilchRoute?.match(/^\/spieler\/([^/]+)$/);
const playerAchievementsUsername = decodedPathSegment(playerAchievementsMatch);
const ZILCH_ACTIVE_GAME_STORAGE_KEY = "zilch_active_game_id";
// Keep a terminal marker on the concrete connection as well as the rendered
// snapshot. A delayed earlier frame must never turn a timeout close back into
// the normal reconnect loop.
const terminalGameSockets = new WeakSet();
// The table view deliberately stays short: the leading ten are useful
// at a glance, while the API separately supplies the signed-in player's row.
const ZILCH_LEADERBOARD_LIMIT = 10;
const ZILCH_ROLL_REVEAL_DURATION_MS = 650;
const ZILCH_FINAL_ROLL_READING_DURATION_MS = 1_000;
const ZILCH_EVENT_OVERLAY_DURATION_MS = 1_350;
const ZILCH_START_ROLL_RESULT_DURATION_MS = 1_200;
const ZILCH_NOTEBOOK_SLIDE_DURATION_MS = 480;
const ZILCH_RECOMMENDATION_SHORTCUTS = ["q", "w", "e", "r", "t", "z", "u", "i"];
const ZILCH_LEADERBOARD_CATEGORIES = new Set(["solo_sprint", "multiplayer_wins", "cpu_wins", "achievement_points"]);
const ZILCH_CHAT_HISTORY_LIMIT = 300;
const state = {
  auth: null,
  details: null,
  game: null,
  result: null,
  socket: null,
  lobbyChat: null,
  playerId: null,
  reconnectTimer: null,
  stopped: false,
  pendingAction: null,
  pendingOptionId: null,
  draftHoldKey: "",
  draftHoldIndices: [],
  notebookScroll: new Map(),
  notebookProgressKey: "",
  notebookTransition: null,
  notebookSlide: null,
  zilchMoment: null,
  zilchMomentTimer: null,
  startRollMoment: null,
  startRollMomentTimer: null,
  presentedZilchEvents: new Set(),
  diceMotion: null,
  startRollMotions: new Map(),
  terminalRollMoment: null,
  terminalRollMomentTimer: null,
  status: null,
  statusKind: "info",
  activeGameId: gameId || "",
  gamePassphrase: "",
  rules: null,
  confirmingSoloAbandon: false,
  statistics: null,
  statisticsMode: "overview",
  statisticsCpuStrategy: "all",
  leaderboard: null,
  leaderboardsView: "rankings",
  leaderboardCategory: "solo_sprint",
  leaderboardStrategy: "conservative",
  leaderboardRequestVersion: 0,
  achievements: null,
  achievementRankLegend: null,
  playerAchievements: null,
  awardPresentationPromise: null,
  awardPresentationActive: false,
  awardPresentationCheckedScopes: new Set(),
  terminalAwards: [],
  terminalAwardGameId: "",
  chatOpen: false,
  reactionChatEntries: [],
  accountTab: "statistics",
  accountHashListenerBound: false,
  accountAchievementsRequestVersion: 0,
  leaveDialogOpen: false,
  lastEndedBy: null,
  terminalNoticeShown: false,
  terminalResultNavigation: "",
  pauseRedirectTimer: null,
};

let notebookResizeObserver = null;
let accountLifecycle = null;

function initializeZilchAccountLifecycle() {
  let viewerId = null;
  let retired = false;
  let ownLogout = false;
  let waitingForOwnLogout = false;
  const guestDestination = () => `${zilchPath("/anmelden")}?return_to=${encodeURIComponent(zilchPath("/konto"))}`;
  const clearPrivatePage = () => {
    retired = true;
    state.auth = null;
    state.statistics = null;
    state.achievements = null;
    state.achievementRankLegend = null;
    state.accountAchievementsRequestVersion += 1;
    content.replaceChildren();
    document.getElementById("zilchAccount")?.replaceChildren();
    document.querySelector("[data-passkey-prompt]")?.remove();
    document.getElementById("appDialogBackdrop")?.remove();
  };
  const leaveAccount = auth => {
    if (retired) return;
    clearPrivatePage();
    // The own logout handler already suspended app-mode and owns its destination.
    if (ownLogout && !auth?.authenticated) { waitingForOwnLogout = true; return; }
    window.ZDWA_APP_MODE?.prepareNavigation?.();
    if (auth?.authenticated) window.location.reload();
    else window.location.replace(guestDestination());
  };
  window.addEventListener("zdwa:auth-state", event => {
    if (retired && waitingForOwnLogout && event.detail?.authenticated) {
      // A new sign-in supersedes the pending guest logout, even after clearing.
      waitingForOwnLogout = false;
      window.ZDWA_APP_MODE?.prepareNavigation?.();
      window.location.reload();
      return;
    }
    if (viewerId !== null && (!event.detail?.authenticated || event.detail.user?.id !== viewerId)) leaveAccount(event.detail);
  });
  const retirePage = () => {
    waitingForOwnLogout = false;
    clearPrivatePage();
  };
  // WebKit can reject old-document reads during navigation before pagehide.
  // Stop their initializer before allSettled advances into another fetch.
  window.addEventListener("beforeunload", retirePage);
  window.addEventListener("pagehide", retirePage);
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    clearPrivatePage();
    window.ZDWA_APP_MODE?.prepareNavigation?.();
    // A fresh document also discards shared auth promises from the old viewer.
    window.location.reload();
  });
  return {
    current: () => !retired,
    acceptAuth(auth) {
      if (retired) return false;
      if (!auth?.authenticated) {
        // The initial guest event precedes this callback. A private app-mode
        // controller has already chosen the existing ZDWA entry destination.
        if (window.ZDWA_APP_MODE?.canUseZilch?.() === false) {
          clearPrivatePage();
          window.ZDWA_APP_MODE.prepareNavigation();
        } else leaveAccount(auth);
        return false;
      }
      viewerId = auth.user.id;
      return true;
    },
    beginLogout() { ownLogout = true; },
    canFinishLogout: () => !retired || waitingForOwnLogout,
    cancelLogout() {
      ownLogout = false;
      if (waitingForOwnLogout) {
        // /me may confirm expiry while a separate logout request fails.
        waitingForOwnLogout = false;
        window.ZDWA_APP_MODE?.prepareNavigation?.();
        window.location.replace(guestDestination());
      }
      return !retired;
    },
  };
}

function t(value) {
  return window.ZDWA_I18N?.t?.(value) || String(value || "");
}

function message(key, params = {}) {
  return window.ZDWA_I18N?.message?.(key, params) || t(key);
}

function interpolated(value, params = {}) {
  return String(t(value)).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => String(params?.[name] ?? ""));
}

function localizedServerMessage(key, params = {}, fallback = "") {
  const normalizedKey = String(key || "");
  if (!normalizedKey) return fallback;
  const rendered = message(normalizedKey, params);
  return rendered && rendered !== normalizedKey ? rendered : fallback;
}

function sameId(first, second) {
  return String(first || "") === String(second || "");
}

function samePresentId(first, second) {
  return Boolean(String(first || "") && String(second || "") && sameId(first, second));
}

function number(value) {
  return new Intl.NumberFormat(window.ZDWA_I18N?.locale?.() || "de-CH").format(Number(value || 0));
}

function formattedDateTime(value) {
  if (!value) return t("Nicht verfügbar");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t("Nicht verfügbar");
  return new Intl.DateTimeFormat(window.ZDWA_I18N?.locale?.() || "de-CH", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formattedDuration(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return t("Nicht verfügbar");
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = Math.floor(seconds % 60);
  if (hours) return `${hours} ${t("Std.")} ${minutes} ${t("Min.")}`;
  if (minutes) return `${minutes} ${t("Min.")} ${remainingSeconds} ${t("Sek.")}`;
  return `${remainingSeconds} ${t("Sek.")}`;
}

function storageKey(kind) {
  return `zilch_${kind}_${gameId || "lobby"}`;
}

function localValue(kind) {
  try { return localStorage.getItem(storageKey(kind)) || ""; } catch (_) { return ""; }
}

function setLocalValue(kind, value) {
  try { localStorage.setItem(storageKey(kind), String(value || "")); } catch (_) {}
}

function clearLocalSession() {
  try {
    localStorage.removeItem(storageKey("player"));
    localStorage.removeItem(storageKey("resume"));
  } catch (_) {}
  if (gameId) rememberGuestHostToken(gameId, "");
}

function hasStoredGameSession(id) {
  const normalizedId = String(id || "").trim();
  if (!normalizedId) return false;
  try {
    return Boolean(
      localStorage.getItem(`zilch_player_${normalizedId}`)
      && localStorage.getItem(`zilch_resume_${normalizedId}`),
    );
  } catch (_) {
    return false;
  }
}

function passphraseStorageKey(id) {
  return `zilch_pass_${String(id || "")}`;
}

function storedPassphrase(id) {
  try { return sessionStorage.getItem(passphraseStorageKey(id)) || ""; } catch (_) { return ""; }
}

function rememberPassphrase(id, value) {
  const passphrase = String(value || "");
  try {
    if (passphrase) sessionStorage.setItem(passphraseStorageKey(id), passphrase);
    else sessionStorage.removeItem(passphraseStorageKey(id));
  } catch (_) {}
  return passphrase;
}

function guestHostTokenStorageKey(id) {
  return `zilch_guest_host_${String(id || "")}`;
}

function storedGuestHostToken(id) {
  try { return sessionStorage.getItem(guestHostTokenStorageKey(id)) || ""; } catch (_) { return ""; }
}

function rememberGuestHostToken(id, value) {
  const token = String(value || "").trim();
  try {
    if (token) sessionStorage.setItem(guestHostTokenStorageKey(id), token);
    else sessionStorage.removeItem(guestHostTokenStorageKey(id));
  } catch (_) {}
  return token;
}

function authenticatedZilchPlayer() {
  return Boolean(state.auth?.authenticated && state.auth?.user?.username);
}

function zilchAccountEntry() {
  return authenticatedZilchPlayer()
    ? { href: zilchPath("/konto"), label: t("Konto") }
    : { href: zilchPath("/anmelden"), label: t("Anmelden") };
}

function zilchNavigationButton(href, label, className = "small ghost") {
  return `<button type="button" class="${escapeHtml(className)}" data-zilch-navigate="${escapeHtml(href)}">${escapeHtml(label)}</button>`;
}

document.addEventListener("click", event => {
  const target = event.target instanceof Element ? event.target.closest("button[data-zilch-navigate]") : null;
  if (!(target instanceof HTMLButtonElement) || target.disabled) return;
  const destination = String(target.dataset.zilchNavigate || "");
  if (destination) window.location.assign(destination);
});

async function requestPassphrase(gameName) {
  const title = t("Geschützter Raum");
  const messageText = `${t("Für diese Zilch-Partie ist ein Raumcode erforderlich.")} ${gameName || ""}`.trim();
  if (typeof window.ZDWA_UI?.prompt === "function") {
    return window.ZDWA_UI.prompt({
      title,
      message: messageText,
      label: t("Raumcode"),
      input: { label: t("Raumcode"), type: "password", autocomplete: "current-password" },
      confirmLabel: t("Beitreten"),
    });
  }
  return window.prompt(messageText);
}

async function requestRematchPassphrase(gameName) {
  const title = t("Neue geschützte Runde");
  const messageText = `${t("Gib den Raumcode ein, damit die neue Runde geschützt bleibt.")} ${gameName || ""}`.trim();
  if (typeof window.ZDWA_UI?.prompt === "function") {
    return window.ZDWA_UI.prompt({
      title,
      message: messageText,
      label: t("Raumcode"),
      input: { label: t("Raumcode"), type: "password", autocomplete: "new-password" },
      confirmLabel: t("Neue Runde starten"),
    });
  }
  return window.prompt(messageText);
}

function rememberedActiveGameId() {
  try { return sessionStorage.getItem(ZILCH_ACTIVE_GAME_STORAGE_KEY) || ""; } catch (_) { return ""; }
}

function rememberActiveGame(gameIdValue) {
  const value = String(gameIdValue || "").trim();
  state.activeGameId = value;
  try {
    if (value) sessionStorage.setItem(ZILCH_ACTIVE_GAME_STORAGE_KEY, value);
    else sessionStorage.removeItem(ZILCH_ACTIVE_GAME_STORAGE_KEY);
  } catch (_) {}
  renderNavigation();
}

function clearRememberedActiveGame(gameIdValue = null) {
  const expected = String(gameIdValue || "").trim();
  if (expected && state.activeGameId && !sameId(expected, state.activeGameId)) return;
  rememberActiveGame("");
}

function socketUrl(id) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws/${encodeURIComponent(id)}`;
}

function playerName(player) {
  return String(player?.display_name || player?.name || player?.username || t("Spieler"));
}

const CPU_STRATEGIES = new Set(["conservative", "normal", "aggressive"]);
const SOLO_SPRINT_OBJECTIVE_ID = "reach_10000_fewest_turns";

function zilchPlayMode(value) {
  const explicit = String(value?._play_mode || value?.play_mode || "").toLowerCase();
  if (explicit) return explicit;
  if (String(value?._mode || value?.mode || "") === "1") return "solo";
  return Number(value?._expected_participants ?? value?._expected ?? value?.expected) === 1
    ? "solo"
    : "multiplayer";
}

function isSoloGame(value) {
  return zilchPlayMode(value) === "solo";
}

function soloObjectiveFor(value) {
  const objective = value?._zilch_solo_objective || value?.solo_objective || value?._solo_objective || value?.objective;
  return objective && typeof objective === "object" ? objective : {};
}

function soloObjectiveTitle(value) {
  const objective = soloObjectiveFor(value);
  const key = String(objective?.label_key || objective?.name_key || "");
  if (key) return localizedServerMessage(key, objective?.label_params || objective?.name_params || {}, t("Solo-Ziel"));
  if (String(objective?.id || "") === SOLO_SPRINT_OBJECTIVE_ID) return t("10’000-Punkte-Sprint");
  return t("Solo-Ziel");
}

function soloOutcomeStatus(value) {
  const outcome = value?._zilch_outcome || value?.outcome || {};
  const raw = typeof outcome === "string"
    ? outcome
    : outcome?.status || outcome?.outcome || value?.solo_outcome || "";
  return String(raw).toLowerCase();
}

function soloOutcomeLabel(value) {
  const status = soloOutcomeStatus(value);
  if (status === "completed") return t("Solo-Ziel erreicht");
  if (status === "abandoned") return t("Solo-Lauf aufgegeben");
  return t("Solo-Lauf");
}

function snapshotParticipants(snapshot) {
  const participants = Array.isArray(snapshot?._participants) ? snapshot._participants : [];
  // Older active Zilch states used transport players for both roles. Keep the
  // old projection readable while treating the new domain participants as the
  // source of truth as soon as they are available.
  if (participants.length) return participants;
  const players = Array.isArray(snapshot?._players) ? snapshot._players : [];
  if (players.length) return players;
  // Result reports retain durable participants so a rematch can keep its
  // game type. A new CPU table receives a freshly drawn strategy.
  return Array.isArray(snapshot?.participants) ? snapshot.participants : [];
}

function participantType(participant) {
  return String(participant?.type || participant?.participant_type || "human").toLowerCase();
}

function isCpuParticipant(participant) {
  return participantType(participant) === "cpu";
}

function participantConnectionId(participant) {
  return String(participant?.connection_player_id || participant?.connectionPlayerId || "");
}

function participantForId(snapshot, playerId) {
  const id = String(playerId || "");
  if (!id) return null;
  return snapshotParticipants(snapshot).find(participant => (
    sameId(participant?.id, id)
    || sameId(participant?.participant_id, id)
    || (!isCpuParticipant(participant) && sameId(participantConnectionId(participant), id))
  )) || null;
}

function playerForId(snapshot, playerId) {
  return participantForId(snapshot, playerId);
}

function localParticipantId(snapshot) {
  if (!state.playerId) return "";
  const participant = snapshotParticipants(snapshot).find(candidate => (
    !isCpuParticipant(candidate)
    && (sameId(participantConnectionId(candidate), state.playerId) || sameId(candidate?.id, state.playerId))
  ));
  return String(participant?.id || participant?.participant_id || "");
}

function localPlayerIs(snapshot, playerId) {
  const localId = localParticipantId(snapshot);
  return Boolean(localId && sameId(localId, playerId));
}

function strategyLabel(value) {
  const strategy = String(value || "").toLowerCase();
  if (!CPU_STRATEGIES.has(strategy)) return "";
  return strategy === "conservative"
    ? t("Konservativ")
    : strategy === "aggressive"
      ? t("Aggressiv")
      : t("Normal");
}

function participantMeta(player, { compact = false } = {}) {
  if (!isCpuParticipant(player)) return "";
  const strategy = strategyLabel(player?.cpu_strategy || player?.strategy);
  const cpu = `<span class="zilch-participant-badge zilch-participant-badge--cpu">${escapeHtml(t("Würfelwirt"))}</span>`;
  if (compact || !strategy) return cpu;
  return `${cpu}<span class="zilch-participant-badge zilch-participant-badge--strategy">${escapeHtml(`${t("Spielweise")}: ${strategy}`)}</span>`;
}

function zilchAchievementRank(value) {
  const rank = plainObject(value?.zilch_achievement_rank || value?.zilch_rank);
  return Object.keys(rank).length ? rank : null;
}

function zilchRankBadgeMarkup(value) {
  const rank = zilchAchievementRank(value);
  if (!rank) return "";
  const title = localizedAchievementValue(rank.title_key || rank.title || rank.name, "Zilch-Rang");
  return `<span class="zilch-rank-badge"><span aria-hidden="true">${escapeHtml(achievementRankStars(rank.stars))}</span><span>${escapeHtml(title)}</span></span>`;
}

function playerUsername(value) {
  if (value?.is_registered === false) return "";
  const direct = String(value?.username || value?.player_username || "").trim();
  if (direct) return direct;
  return typeOfUserId(value?.user_id) ? String(value?.name || "").trim() : "";
}

function typeOfUserId(value) {
  return Number.isInteger(Number(value)) && Number(value) > 0;
}

function playerCollectionMarkup(value, { includeRank = true, avatarKey = "", showAdminBadge = false } = {}) {
  const label = playerName(value);
  const identity = `${avatarMarkup(value, { size: gameId ? "tiny" : "small", avatarKey, showAdminBadge })}<span class="zilch-player-name">${escapeHtml(label)}</span>${includeRank ? zilchRankBadgeMarkup(value) : ""}`;
  const username = playerUsername(value);
  if (!username || isCpuParticipant(value)) return `<span class="zilch-player-identity">${identity}</span>`;
  // Leaderboard projections deliberately flag the signed-in person's row.
  // Prefer that authoritative marker: it remains correct while the auth
  // bootstrap is still settling and also keeps the personal award link in
  // the Konto area instead of opening the public player profile.
  const own = Boolean(value?.is_current_user)
    || (typeOfUserId(value?.user_id) && sameId(value.user_id, state.auth?.user?.id));
  const href = own
    ? zilchPath("/konto#achievements")
    : typeOfUserId(value?.user_id)
      ? `/api/players/by-id/${Number(value.user_id)}/profile?game=zilch`
      : zilchPath(`/spieler/${encodeURIComponent(username)}`);
  return `<a class="zilch-player-achievement-link" href="${escapeHtml(href)}"${gameId ? ' target="_blank" rel="noopener noreferrer"' : ""}>${identity}</a>`;
}

function participantStatusLabel(player, { active = false } = {}) {
  if (isCpuParticipant(player)) return active ? t("Der Würfelwirt überlegt …") : t("Der Würfelwirt ist bereit");
  const online = player?.connected !== false;
  if (active) return `${t("Am Zug")} · ${online ? t("Online") : t("Offline")}`;
  return online ? t("Online") : t("Offline");
}

function updateStatus(value, kind = "info") {
  const next = value ? String(value) : null;
  const changed = Boolean(next && next !== state.status);
  state.status = next;
  state.statusKind = kind;
  if (changed && liveAnnouncements) liveAnnouncements.textContent = next;
}

function renderShell() {
  if (accountLifecycle && !accountLifecycle.current()) return;
  const username = state.auth?.user?.username || "";
  const account = username
    ? `<span class="zilch-account">${escapeHtml(username)}</span>`
    : "";
  root?.classList.remove("zilch-loading");
  const accountSlot = document.getElementById("zilchAccount");
  if (accountSlot) {
    accountSlot.innerHTML = account;
    accountSlot.hidden = routeKind() === "lobby";
  }
  const rulesLink = document.getElementById("zilchRoomRules");
  if (rulesLink) {
    rulesLink.setAttribute("aria-label", t("Spielregeln"));
    rulesLink.setAttribute("title", t("Spielregeln"));
    const label = rulesLink.querySelector(".zilch-control-label");
    if (label) label.textContent = t("Regeln");
  }
  const shareButton = document.getElementById("zilchShareGameBtn");
  if (shareButton) {
    shareButton.setAttribute("aria-label", t("Spiel teilen"));
    shareButton.setAttribute("title", t("Spiel teilen"));
    const label = shareButton.querySelector(".zilch-control-label");
    if (label) label.textContent = t("Spiel teilen");
  }
  renderNavigation();
}

function routeKind() {
  if (gameId) return "game";
  if (resultId) return "result";
  if (playerAchievementsUsername) return "player-achievements";
  if (achievementsRoute) return "achievements";
  if (accountRoute) return "account";
  if (historyRoute) return "history";
  if (rulesRoute) return "rules";
  if (statisticsRoute) return "statistics";
  if (leaderboardsRoute) return "leaderboards";
  return "lobby";
}

// Every non-table page marks exactly one main-menu context: public award
// profiles belong to Spieler & Ranking; private history and results to Konto.
const ZILCH_NAVIGATION_CONTEXT = Object.freeze({
  "player-achievements": "leaderboards", history: "account", result: "account",
  statistics: "account", achievements: "account",
});

function navigationRouteKind() {
  return ZILCH_NAVIGATION_CONTEXT[routeKind()] || routeKind();
}

function renderNavigation() {
  const navigation = document.getElementById("zilchNavigation");
  const roomContext = document.getElementById("zilchRoomContext");
  const leaveGameButton = document.getElementById("zilchLeaveGameBtn");
  const roomRules = document.getElementById("zilchRoomRules");
  const shareButton = document.getElementById("zilchShareGameBtn");
  if (!navigation) return;
  const inGame = routeKind() === "game";
  if (!inGame) setAdminHelpGameContext({ gameId: "", spectator: false, canRequest: false });
  root?.classList.toggle("zilch-shell--game", inGame);
  initializeSuiteHeader();
  if (roomContext) roomContext.hidden = !inGame;
  if (leaveGameButton) leaveGameButton.hidden = !inGame;
  if (roomRules) roomRules.hidden = !inGame;
  if (shareButton) shareButton.hidden = true;
  syncZilchLeaveControl();
  if (inGame) {
    navigation.innerHTML = "";
    navigation.hidden = true;
    return;
  }
  const current = navigationRouteKind();
  const accountEntry = zilchAccountEntry();
  const entries = [
    { key: "lobby", href: zilchPath("/"), label: t("Lobby") },
    { key: "leaderboards", href: zilchPath("/bestenlisten"), label: t("Spieler & Ranking") },
    { key: "rules", href: zilchPath("/regeln"), label: t("Regeln") },
    {
      key: "account",
      href: accountEntry.href,
      label: t("Konto"),
    },
  ];
  navigation.innerHTML = `<ul class="zilch-nav-list">${entries.map(entry => `<li><a href="${escapeHtml(entry.href)}"${entry.key === current ? ' aria-current="page"' : ""}>${escapeHtml(entry.label)}</a></li>`).join("")}</ul>`;
  navigation.hidden = false;
}

function zilchPauseDurationLabel(snapshot) {
  const label = snapshot?._timeout_label || snapshot?._pause_remaining_label;
  if (label) return String(label);
  const seconds = Number(snapshot?._timeout_seconds || 3600);
  const totalMinutes = Math.max(1, Math.ceil(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

function syncZilchLeaveControl() {
  const button = document.getElementById("zilchLeaveGameBtn");
  if (!button) return;
  const inGame = routeKind() === "game";
  button.hidden = !inGame;
  if (!inGame) return;

  const label = button.querySelector(".zilch-control-label");
  if (spectatorRoute) {
    button.classList.remove("danger");
    button.setAttribute("aria-label", t("Lobby"));
    button.setAttribute("title", t("Lobby"));
    if (label) label.textContent = t("Lobby");
    button.disabled = false;
  } else {
    button.classList.add("danger");
    button.setAttribute("aria-label", t("Spiel verlassen"));
    button.setAttribute("title", t("Spiel verlassen"));
    if (label) label.textContent = t("Spiel verlassen");
    button.disabled = Boolean(
      !state.game
      || state.game?._finished
      || state.game?._aborted
      || state.stopped
      || state.leaveDialogOpen
      || state.pendingAction,
    );
  }

  if (button._bound) return;
  button._bound = true;
  button.addEventListener("click", () => {
    if (spectatorRoute) {
      window.location.assign(zilchPath("/"));
      return;
    }
    void openZilchLeaveDialog();
  });
}

function stopZilchGameSocket(socket = state.socket) {
  state.stopped = true;
  state.pendingAction = null;
  state.pendingOptionId = null;
  window.clearTimeout(state.reconnectTimer);
  window.clearTimeout(state.pauseRedirectTimer);
  clearStartRollMoment();
  if (socket) terminalGameSockets.add(socket);
  try { socket?.close?.(1000); } catch (_) {}
}

function showZilchRoomNotice({ title, message: messageText, kind }) {
  const goToLobby = () => window.location.assign(zilchPath("/"));
  if (typeof window.ZDWA_UI?.notice === "function") {
    void window.ZDWA_UI.notice({
      title,
      message: messageText,
      kind,
      buttonLabel: t("Zur Lobby"),
    }).finally(goToLobby);
    return;
  }
  window.alert(`${title}\n\n${messageText}`);
  goToLobby();
}

async function openZilchLeaveDialog() {
  if (
    spectatorRoute
    || state.leaveDialogOpen
    || !state.game
    || state.game?._finished
    || state.game?._aborted
    || state.stopped
    || state.pendingAction
  ) return;
  state.leaveDialogOpen = true;
  syncZilchLeaveControl();
  try {
    const choice = typeof window.ZDWA_UI?.dialog === "function"
      ? await window.ZDWA_UI.dialog({
          title: t("Zur Lobby wechseln?"),
          message: interpolated(
            "Pause hält das Spiel bis zu {duration} offen. Zur Lobby bricht das Spiel ab und schickt alle zurück.",
            { duration: zilchPauseDurationLabel(state.game) },
          ),
          kind: "warning",
          cancelValue: "stay",
          actions: [
            { id: "pause", label: t("Pause"), className: "primary" },
            { id: "lobby", label: t("Zur Lobby"), className: "danger" },
            { id: "stay", label: t("Im Spiel bleiben"), className: "ghost" },
          ],
        })
      : "stay";
    if (choice === "pause") {
      requestAction("pause_game");
      window.clearTimeout(state.pauseRedirectTimer);
      state.pauseRedirectTimer = window.setTimeout(() => {
        if (state.stopped || state.pendingAction !== "pause_game") return;
        stopZilchGameSocket();
        window.location.assign(zilchPath("/"));
      }, 650);
    } else if (choice === "lobby") {
      requestAction("end_game");
    }
  } finally {
    state.leaveDialogOpen = false;
    syncZilchLeaveControl();
  }
}

function renderNotice(messageText, { kind = "info" } = {}) {
  notebookResizeObserver?.disconnect();
  if (!content) return;
  root?.querySelector("[data-zilch-game-chat]")?.remove();
  content.innerHTML = `<section class="zilch-card zilch-notice zilch-notice--${escapeHtml(kind)}" role="status"><p>${escapeHtml(t(messageText))}</p></section>`;
}

function gameStatus(game) {
  if (game.finished) return t("Beendet");
  if (game.paused) return t("Pausiert");
  if (isSoloGame(game)) return game.started ? t("Läuft") : t("Solo-Lauf wird vorbereitet.");
  if (game.started) return t("Läuft");
  return t("Wartet auf Mitspieler");
}

function createGameErrorText(error) {
  const detail = String(error?.message || error || "");
  if (detail.includes("zilch_invalid_cpu_strategy")) return t("Diese Spielweise des Würfelwirts gibt es nicht.");
  return t("Zilch-Partie konnte nicht erstellt werden.");
}

function gameStatusKind(game) {
  if (game?.finished) return "finished";
  if (game?.paused) return "paused";
  if (game?.started) return "running";
  return "waiting";
}

function gameParticipants(game) {
  const participants = Array.isArray(game?.participants) ? game.participants : [];
  const transports = Array.isArray(game?.player_statuses) ? game.player_statuses : [];
  if (!participants.length) return transports;
  return participants.map(participant => {
    if (isCpuParticipant(participant)) return participant;
    const connectionId = participantConnectionId(participant);
    const transport = transports.find(candidate => (
      samePresentId(candidate?.id, connectionId)
      || samePresentId(candidate?.id, participant?.id)
      || samePresentId(candidate?.user_id, participant?.user_id)
    ));
    return {
      ...transport,
      ...participant,
      connected: typeof participant?.connected === "boolean" ? participant.connected : transport?.connected,
    };
  });
}

function gameParticipantId(player) {
  return String(player?.participant_id || player?.id || "");
}

function gameParticipantCount(game) {
  const count = Number(game?.participant_count ?? game?.players);
  return Number.isFinite(count) ? count : gameParticipants(game).length;
}

function expectedParticipantCount(game) {
  const count = Number(game?.expected_participants ?? game?.expected);
  if (Number.isFinite(count) && count > 0) return count;
  return isSoloGame(game) ? 1 : 2;
}

function lobbyPlayerRows(game) {
  const participants = gameParticipants(game);
  if (!participants.length) return `<span class="zilch-muted">${escapeHtml(t("Noch keine Spieler"))}</span>`;
  return participants.map(player => {
    const cpu = isCpuParticipant(player);
    const online = player?.connected !== false;
    const status = participantStatusLabel(player);
    const avatarKey = JSON.stringify(["lobby-player", game.id, gameParticipantId(player) || player.user_id || player.name]);
    return `<span class="zilch-player-chip${cpu ? " zilch-player-chip--cpu" : online ? "" : " zilch-player-chip--offline"}">${cpu ? "" : '<span class="zilch-connection-dot" aria-hidden="true"></span>'}${playerCollectionMarkup(player, { avatarKey, showAdminBadge: true })}${participantMeta(player, { compact: true })}<span class="visually-hidden"> ${escapeHtml(status)}</span></span>`;
  }).join("");
}

function gamePoints(game) {
  const progress = Array.isArray(game?.progress) ? game.progress : [];
  if (!progress.length) return "";
  return progress.map(player => `${player?.name || t("Spieler")}: ${number(player?.points)}`).join(" · ");
}

function lobbyTurnText(game) {
  if (isSoloGame(game)) {
    if (game?.finished) return soloOutcomeLabel(game);
    if (game?.paused) return t("Spiel pausiert");
    if (game?.started) return t("Solo-Lauf läuft");
    return t("Solo-Lauf wird vorbereitet.");
  }
  const currentId = String(game?.current_player_id || "");
  const player = currentId ? gameParticipants(game)
    .find(candidate => samePresentId(gameParticipantId(candidate), currentId) || samePresentId(candidate?.connection_player_id, currentId)) : null;
  const finalRound = game?.final_round && typeof game.final_round === "object" ? game.final_round : null;
  if (finalRound?.pending_player_ids?.length) return t("Schlussrunde: Gegenzug offen");
  if (finalRound?.triggered_by) return t("Schlussrunde läuft");
  if (isCpuParticipant(player)) return t("Der Würfelwirt überlegt …");
  if (player?.name) return `${player.name} ${t("ist am Zug.")}`;
  if (game?.current_player_name) return `${game.current_player_name} ${t("ist am Zug.")}`;
  if (game?.paused) return t("Spiel pausiert");
  return "";
}

function canSpectateZilchGame(game) {
  return Boolean(
    game?.spectator_available
    && game?.started
    && !game?.finished
    && !game?.aborted
    && zilchPlayMode(game) === "multiplayer",
  );
}

function canRequestZilchGameInvite(game, { inRoom = false } = {}) {
  if (!authenticatedZilchPlayer() || !game || zilchPlayMode(game) !== "multiplayer") return false;
  const expected = expectedParticipantCount(game);
  const joined = inRoom
    ? snapshotParticipants(game).filter(participant => !isCpuParticipant(participant)).length
    : gameParticipantCount(game);
  const ownSeat = inRoom
    ? snapshotParticipants(game).some(participant => (
      !isCpuParticipant(participant)
      && Number(participant?.user_id) === Number(state.auth?.user?.id)
    ))
    : Boolean(game.my_participant_id || game.my_player_id);
  return Boolean(
    ownSeat
    && !game.locked
    && !game._passphrase
    && !game.started
    && !game._started
    && !game.finished
    && !game._finished
    && !game.aborted
    && !game._aborted
    && expected >= 2
    && joined < expected,
  );
}

function zilchGameInviteButtonMarkup(id) {
  const gameIdentifier = String(id || "").trim();
  if (!gameIdentifier) return "";
  return '<button type="button" class="secondary zilch-game-invite-button" data-zilch-game-invite-push="'
    + escapeHtml(gameIdentifier)
    + '">'
    + escapeHtml(t("Mitspieler benachrichtigen"))
    + "</button>";
}

async function sendZilchGameInvite(button) {
  const invitationGameId = String(button?.dataset?.zilchGameInvitePush || "");
  if (!invitationGameId || button?.disabled) return;
  button.disabled = true;
  try {
    const result = await requestGameInvitePush(invitationGameId);
    window.ZDWA_UI?.toast?.(
      t(result.notified
        ? "Spieler mit aktivierten Push-Benachrichtigungen wurden informiert."
        : "Aktuell konnten keine Spieler mit aktivierten Push-Benachrichtigungen informiert werden."),
      { kind: result.notified ? "success" : "info" },
    );
  } catch (error) {
    window.ZDWA_UI?.toast?.(webPushErrorMessage(error), { kind: "error" });
  } finally {
    button.disabled = false;
  }
}

function bindZilchGameInviteButtons(scope = document) {
  const buttons = scope?.querySelectorAll ? scope.querySelectorAll("[data-zilch-game-invite-push]") : [];
  for (const button of buttons) {
    if (button.dataset.bound) continue;
    button.dataset.bound = "true";
    button.addEventListener("click", () => { void sendZilchGameInvite(button); });
  }
}

function gameCard(game, { running = false } = {}) {
  const joined = gameParticipantCount(game);
  const expected = expectedParticipantCount(game);
  const solo = isSoloGame(game);
  const mine = Boolean(
    game.my_participant_id
    || game.my_player_id
    || game.my_cpu_host
    || game.my_solo_host
    || hasStoredGameSession(game.id)
    || storedGuestHostToken(game.id),
  );
  const spectator = Boolean(running && !mine && canSpectateZilchGame(game));
  const action = mine
    ? (solo ? t("Solo-Lauf fortsetzen") : running ? t("Partie fortsetzen") : t("Wartesaal öffnen"))
    : spectator ? t("Zuschauen") : t("Beitreten");
  const detail = lobbyTurnText(game);
  const points = gamePoints(game);
  const cpu = zilchPlayMode(game) === "cpu";
  const strategy = strategyLabel(game?.cpu_strategy);
  const soloObjective = solo ? soloObjectiveTitle(game) : "";
  const invite = !running && canRequestZilchGameInvite(game) ? zilchGameInviteButtonMarkup(game.id) : "";
  const lock = game.locked ? `<span class="zilch-board-marker zilch-lock-label">${escapeHtml(t("Geschützter Raum"))}</span>` : "";
  const pause = game.paused
    ? `<p class="zilch-game-card__notice">${escapeHtml(Array.isArray(game.offline) && game.offline.length ? t("Ein Mitspieler ist gerade weg") : t("Spiel pausiert"))}</p>`
    : "";
  const soloProgress = Array.isArray(game?.progress) ? game.progress[0] : null;
  const soloPoints = Number(soloProgress?.points);
  const soloTarget = Number(game?.target_score || game?.target || 10_000);
  const compactTitle = solo
    ? t("Solo-Sprint")
    : cpu
      ? `${t("Gegen den Würfelwirt")}${strategy ? ` · ${strategy}` : ""}`
      : game.name || "Zilch";
  const runningSummary = solo
    ? `<p class="zilch-game-card__summary"><strong>${escapeHtml(number(Number.isFinite(soloPoints) ? soloPoints : 0))} / ${escapeHtml(number(Number.isFinite(soloTarget) ? soloTarget : 10_000))}</strong> ${escapeHtml(t("Punkte"))}</p>`
    : detail
      ? `<p class="zilch-game-card__summary">${escapeHtml(detail)}</p>`
      : points
        ? `<p class="zilch-game-card__summary">${escapeHtml(points)}</p>`
        : "";
  return `<article class="zilch-game-card${running ? " zilch-game-card--running" : ""}${solo ? " zilch-game-card--solo" : ""}">
    <div>
      <div class="zilch-card-title"><h3>${escapeHtml(running ? compactTitle : game.name || "Zilch")}</h3><span class="zilch-status-pill" data-status="${gameStatusKind(game)}">${escapeHtml(gameStatus(game))}</span>${running ? "" : solo ? `<span class="zilch-participant-badge zilch-participant-badge--solo">${escapeHtml(t("Solo"))}</span>` : ""}${running ? "" : cpu ? `<span class="zilch-participant-badge zilch-participant-badge--cpu">${escapeHtml(t("Gegen den Würfelwirt"))}${strategy ? ` · ${escapeHtml(strategy)}` : ""}</span>` : ""}${lock}</div>
      ${running ? runningSummary : solo ? `<p class="zilch-game-card__objective"><strong>${escapeHtml(soloObjective)}</strong></p>` : `<p>${escapeHtml(t("Teilnehmer"))}: <strong>${joined}/${expected}</strong></p>`}
      <p class="zilch-game-card__players">${lobbyPlayerRows(game)}</p>
      ${running ? "" : detail ? `<p class="zilch-game-card__turn">${escapeHtml(detail)}</p>` : ""}
      ${running || !points ? "" : `<p class="zilch-game-card__points">${escapeHtml(t("Punktestand"))}: <strong>${escapeHtml(points)}</strong></p>`}
      ${pause}
    </div>
    <div class="zilch-game-card__actions"><a class="button-link zilch-lobby-action" href="${escapeHtml(zilchPath(`/spiel/${encodeURIComponent(game.id)}${spectator ? "/zuschauen" : ""}`))}">${escapeHtml(action)}</a>${invite}</div>
  </article>`;
}

async function fetchZilchGames() {
  const response = await fetch("/api/games?game_type=zilch", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  return Array.isArray(payload.games) ? payload.games : [];
}

function resultRecord(payload) {
  const topLevel = payload?.result && typeof payload.result === "object" ? payload.result : payload;
  if (!topLevel || typeof topLevel !== "object") return null;
  const nestedPayload = topLevel.payload && typeof topLevel.payload === "object" ? topLevel.payload : null;
  return nestedPayload ? { ...topLevel, ...nestedPayload } : topLevel;
}

function resultIdFor(result) {
  return String(result?.game_id || result?.id || "");
}

function resultParticipants(result) {
  const participants = result?.participants || result?.player_order || [];
  return Array.isArray(participants) ? participants.filter(player => player && typeof player === "object") : [];
}

function resultPlayerName(player) {
  return String(player?.display_name || player?.name || player?.username || t("Spieler"));
}

function resultPlayerId(player) {
  return String(player?.participant_id || player?.player_id || player?.id || "");
}

function resultParticipantMeta(player) {
  const cpu = participantType(player) === "cpu";
  if (!cpu) return "";
  const strategy = strategyLabel(player?.cpu_strategy || player?.strategy);
  return `<span class="zilch-participant-badge zilch-participant-badge--cpu">${escapeHtml(t("Würfelwirt"))}</span>${strategy ? `<span class="zilch-participant-badge zilch-participant-badge--strategy">${escapeHtml(`${t("Spielweise")}: ${strategy}`)}</span>` : ""}`;
}

function resultBoardFor(result, player) {
  const boards = result?.boards || result?.zilch_boards || {};
  const playerId = resultPlayerId(player);
  if (Array.isArray(boards)) {
    return boards.find(board => sameId(board?.participant_id || board?.player_id || board?.id, playerId)) || {};
  }
  return boards?.[playerId] || {};
}

function resultTotals(result) {
  return result?.final_scores || result?.totals || result?.outcome?.totals || {};
}

function resultTotalFor(result, player, board) {
  const totals = resultTotals(result);
  const playerId = resultPlayerId(player);
  const raw = totals?.[playerId] ?? board?.total_points ?? board?.final_total_points ?? player?.total_points ?? 0;
  return number(raw);
}

function resultWinnerIds(result) {
  const outcome = result?.outcome || {};
  const winners = outcome.winner_ids || result?.winner_ids || [];
  if (Array.isArray(winners)) return winners.map(value => String(value));
  return winners ? [String(winners)] : [];
}

function resultIsTied(result) {
  return Boolean(result?.outcome?.tied || result?.tied || result?.outcome?.status === "tie");
}

function resultOutcomeLabel(result) {
  if (isSoloGame(result)) return soloOutcomeLabel(result);
  if (resultIsTied(result)) return t("Gleichstand");
  const winnerIds = resultWinnerIds(result);
  const names = resultParticipants(result)
    .filter(player => winnerIds.some(id => sameId(id, resultPlayerId(player))))
    .map(resultPlayerName);
  return names.length ? names.join(", ") : t("Beendet");
}

function resultRoundHistory(entry) {
  if (!entry || typeof entry !== "object") return "";
  const round = Number(entry.round ?? entry.round_number ?? 0);
  const parts = round ? [`${t("Runde")} ${round}`] : [];
  const event = String(entry.event || entry.type || "");
  const rolls = resultNonNegativeInteger(entry.rolls_used);
  const totalAfter = resultNonNegativeInteger(entry.total_after);
  if (event === "bank" || event === "banked") {
    parts.push(`+${number(entry.points ?? entry.banked_points)} ${t("gesichert")}`);
  }
  if (event === "zilch") {
    const penalty = Number(entry.penalty ?? entry.zilch_penalty ?? 0);
    const discarded = resultNonNegativeInteger(entry.discarded_points);
    parts.push(t("Zilch"));
    if (discarded) parts.push(`${number(discarded)} ${t("liegen gelassen")}`);
    if (penalty) parts.push(`−${number(penalty)} ${t("Abzug")}`);
  }
  if (event === "hot_dice") parts.push(t("Freier Wurf"));
  if (!parts.length) return t("Runde abgeschlossen");
  if (totalAfter !== null) parts.push(`${t("Stand")} ${number(totalAfter)}`);
  if (rolls !== null) parts.push(`${number(rolls)} ${t("Würfe")}`);
  return parts.join(" · ");
}

function resultHistoryCard(result) {
  const id = resultIdFor(result);
  if (!id) return "";
  const solo = isSoloGame(result);
  const participants = resultParticipants(result);
  const scores = participants.map(player => {
    const board = resultBoardFor(result, player);
    const cpu = participantType(player) === "cpu";
    const strategy = strategyLabel(player?.cpu_strategy || player?.strategy);
    const label = cpu ? `${resultPlayerName(player)} (${t("Würfelwirt")}${strategy ? ` · ${strategy}` : ""})` : resultPlayerName(player);
    return `${label} ${resultTotalFor(result, player, board)}`;
  }).join(" · ");
  const participantBadges = participants.map(resultParticipantMeta).filter(Boolean).join("");
  const name = String(result?.game_name || result?.name || "Zilch");
  return `<article class="zilch-result-history-card">
    <div>
      <p class="eyebrow">${escapeHtml(solo ? t("Solo-Ergebnis") : t("Abgeschlossene Partie"))}</p>
      <h3>${escapeHtml(name)}</h3>
      ${solo ? `<div class="zilch-participant-badges zilch-result-history-card__badges"><span class="zilch-participant-badge zilch-participant-badge--solo">${escapeHtml(t("Solo"))}</span></div><p class="zilch-result-history-card__objective">${escapeHtml(soloObjectiveTitle(result))}</p>` : ""}${participantBadges ? `<div class="zilch-participant-badges zilch-result-history-card__badges">${participantBadges}</div>` : ""}
      <p class="zilch-muted">${escapeHtml(formattedDateTime(result?.finished_at))}</p>
      <p>${escapeHtml(scores || t("Punktestand nicht verfügbar"))}</p>
      <p class="zilch-result-history-card__outcome">${escapeHtml(t("Ergebnis"))}: <strong>${escapeHtml(resultOutcomeLabel(result))}</strong></p>
    </div>
    <a class="button-link zilch-lobby-action" href="${escapeHtml(zilchPath(`/ergebnis/${encodeURIComponent(id)}`))}">${escapeHtml(t("Ergebnis ansehen"))}</a>
  </article>`;
}

async function fetchZilchResults() {
  const response = await fetch("/api/zilch/results", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  const results = Array.isArray(payload?.results) ? payload.results : [];
  return results.map(resultRecord).filter(Boolean);
}

function lobbyLeaderboardShell(category) {
  const title = leaderboardCategoryLabel(category);
  const detail = category === "solo_sprint"
    ? t("Wenigste Züge")
    : category === "cpu_wins"
      ? t("Alle Siege gegen den Würfelwirt")
      : t("Meiste Siege");
  return `<section class="zilch-lobby-leaderboard-box" data-zilch-lobby-leaderboard="${category}">
    <h3>${escapeHtml(title)}</h3>
    <p>${escapeHtml(detail)}</p>
    <div class="zilch-lobby-leaderboard-list">${escapeHtml(t("Zilch-Bestenliste wird geladen …"))}</div>
  </section>`;
}

async function fetchLobbyLeaderboard(category) {
  const params = new URLSearchParams({ category, limit: "5", offset: "0" });
  if (category === "cpu_wins") params.set("strategy", "all");
  const response = await fetch(`/api/zilch/leaderboards?${params.toString()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return leaderboardProjection(await response.json());
}

function lobbyLeaderboardMarkup(leaderboard, category) {
  const entries = Array.isArray(leaderboard?.entries) ? leaderboard.entries.slice(0, 5) : [];
  if (!entries.length) return `<p class="zilch-muted">${escapeHtml(t("Noch keine vergleichbaren Ergebnisse"))}</p>`;
  const valueKeys = category === "solo_sprint" ? ["turns", "turn_count", "primary_value"] : ["wins", "primary_value"];
  const suffix = category === "solo_sprint" ? t("Züge") : t("Siege");
  return `<ol>${entries.map(entry => {
    const rank = leaderboardEntryValue(entry, ["rank"]);
    const value = leaderboardEntryValue(entry, valueKeys);
    return `<li${isOwnLeaderboardEntry(entry) ? ' class="is-own"' : ""}>
      <span class="zilch-lobby-leaderboard-rank">${escapeHtml(rank === null ? "—" : number(rank))}</span>
      <span class="zilch-lobby-leaderboard-name">${zilchPlayerAchievementLink(entry)}</span>
      <strong>${escapeHtml(value === null ? "—" : `${number(value)} ${suffix}`)}</strong>
    </li>`;
  }).join("")}</ol>`;
}

async function refreshLobbyLeaderboards() {
  await Promise.all(["solo_sprint", "multiplayer_wins", "cpu_wins"].map(async category => {
    const box = document.querySelector(`[data-zilch-lobby-leaderboard="${category}"]`);
    const slot = box?.querySelector(".zilch-lobby-leaderboard-list");
    if (!slot) return;
    try {
      replaceChildrenPreservingAvatars(slot, lobbyLeaderboardMarkup(await fetchLobbyLeaderboard(category), category));
    } catch (_) {
      slot.innerHTML = `<p class="zilch-muted">${escapeHtml(t("Zilch-Bestenliste nicht verfügbar"))}</p>`;
    }
  }));
}

async function renderLobby({ authReady = null } = {}) {
  state.lobbyChat?.destroy();
  state.lobbyChat = null;
  if (!content) return;
  const hasAccount = authenticatedZilchPlayer();
  let identityReady = !authReady;
  const username = state.auth?.user?.username || (identityReady ? t("Gast") : "…");
  const accountEntry = zilchAccountEntry();
  const existingIntro = authReady ? content.querySelector(".zilch-intro--lobby") : null;
  const lobbyMarkup = `<section class="zilch-intro zilch-intro--lobby">
      <p class="eyebrow">${escapeHtml(t("Online würfeln"))}</p>
      <h1>${escapeHtml(t("Zilch die Wand an – Würfelspiel online"))}</h1>
      <p>${escapeHtml(t("Spiele Zilch online: solo, gegen den Computer (Würfelwirt) oder zu zweit. Mit sechs Würfeln sammelst du Punkte, sicherst sie rechtzeitig und jagst die 10’000."))}</p>
      <p>${escapeHtml(t("Zilch gehört zur Familie der Würfelspiele, die auch als Farkle oder Zehntausend bekannt sind. Punktetabellen und Hausregeln unterscheiden sich; hier gelten unsere Zilch-Regeln."))}</p>
      <p class="zilch-intro-help"><span>${escapeHtml(t("Direkt im Browser, auch als Gast ohne Anmeldung."))}</span> <a class="button-link small" href="${zilchPath("/regeln")}" data-zilch-path="/regeln">${escapeHtml(t("Zilch-Regeln und Punktetabelle"))}</a></p>
    </section>
    <section class="zilch-card zilch-create-card">
      <div class="zilch-create-heading"><h2>${escapeHtml(t("Neue Zilch-Partie"))}</h2><section class="zilch-lobby-identity" aria-label="${escapeHtml(`${t("Du spielst als")} ${username}`)}">
      <span class="eyebrow">${escapeHtml(t("Du spielst als"))}</span>
      <strong>${escapeHtml(username)}</strong>
      ${zilchNavigationButton(accountEntry.href, hasAccount ? t("Mein Konto") : accountEntry.label, "small ghost zilch-inline-navigation")}
    </section></div>
      ${hasAccount ? "" : `<p class="zilch-muted admin-help-account-benefit">${escapeHtml(t("Mit Konto: Statistiken, Rankings, gespeicherte Einstellungen und Adminhilfe direkt im Spiel."))}</p>`}
      <form id="zilchCreateForm" class="zilch-create-form">
        <input id="zilchGameName" type="hidden" value="${escapeHtml(`Zilch · ${username}`)}">
        <fieldset class="zilch-mode-choice"><legend>${escapeHtml(t("Spielart"))}</legend><div class="zilch-mode-grid" role="radiogroup" aria-label="${escapeHtml(t("Spielart"))}"><button class="zilch-mode-option zilch-mode-option--solo is-selected" type="button" role="radio" aria-checked="true" data-zilch-play-mode="solo"><strong>${escapeHtml(t("Solo"))}</strong></button><button class="zilch-mode-option" type="button" role="radio" aria-checked="false" data-zilch-play-mode="multiplayer"><strong>${escapeHtml(t("Zu zweit"))}</strong></button><button class="zilch-mode-option" type="button" role="radio" aria-checked="false" data-zilch-play-mode="cpu"><strong>${escapeHtml(t("Gegen den Würfelwirt"))}</strong></button></div></fieldset>
        <p id="zilchCpuStrategy" class="zilch-muted zilch-cpu-strategy" hidden>${escapeHtml(t("Der Würfelwirt überrascht dich: Seine Spielweise wird für jede Partie ausgelost."))}</p>
        <section id="zilchSoloObjective" class="zilch-solo-create-objective" aria-labelledby="zilchSoloObjectiveTitle">
          <strong id="zilchSoloObjectiveTitle">${escapeHtml(t("10’000-Punkte-Sprint"))}</strong>
          <span>${escapeHtml(t("In möglichst wenigen Zügen"))}</span>
        </section>
        <button class="zilch-create-submit" type="submit">${escapeHtml(t("Partie erstellen"))}</button>
        <details class="zilch-create-options">
          <summary>${escapeHtml(t("Passwortschutz"))}</summary>
          <label><span>${escapeHtml(t("Raumcode (optional)"))}</span><input id="zilchGamePassphrase" type="password" maxlength="100" autocomplete="new-password" placeholder="${escapeHtml(t("Nur mit Raumcode"))}"></label>
        </details>
      </form>
      <p id="zilchCreateError" class="zilch-error" role="status"></p>
      <a class="button-link small ghost" href="${zilchPath("/offline-spielen")}">${escapeHtml(t("Offline spielen"))}</a>
    </section>
    <section id="zilchGamesHub" class="zilch-card zilch-games-hub" aria-labelledby="zilchGamesHubTitle">
      <div class="zilch-section-heading"><h2 id="zilchGamesHubTitle">${escapeHtml(t("Spiele"))}</h2><button id="zilchRefresh" class="small ghost" type="button">${escapeHtml(t("Aktualisieren"))}</button></div>
      <div class="zilch-lobby-grid" role="group" aria-label="${escapeHtml(t("Zilch-Lobby"))}">
        <section class="zilch-lobby-section zilch-lobby-section--running" aria-labelledby="zilchRunningTitle">
          <h3 id="zilchRunningTitle">${escapeHtml(t("Laufende Spiele"))}</h3>
          <div id="zilchRunningGames" class="zilch-game-list" aria-live="polite">${escapeHtml(t("Zilch-Partien werden geladen …"))}</div>
        </section>
        <section class="zilch-lobby-section zilch-lobby-section--waiting" aria-labelledby="zilchWaitingTitle">
          <h3 id="zilchWaitingTitle">${escapeHtml(t("Wartende Spiele"))}</h3>
          <div id="zilchWaitingGames" class="zilch-game-list" aria-live="polite"></div>
        </section>
      </div>
      <p id="zilchGamesEmpty" class="zilch-muted" hidden>${escapeHtml(t("Keine offenen oder laufenden Spiele. Starte eine neue Partie."))}</p>
    </section>
    <div id="zilchLobbyChatMount"></div>
    <details class="zilch-card account-settings-group" data-guest-tour-settings${hasAccount || !identityReady ? " hidden" : ""}>
      <summary>${escapeHtml(t("Einstellungen"))}</summary>
      <div class="account-settings-group__body" data-game-tour-settings></div>
    </details>
    <section class="zilch-lobby-ranking" aria-labelledby="zilchLobbyRankingTitle">
      <div class="zilch-section-heading"><div><p class="eyebrow">${escapeHtml(t("Bestenlisten"))}</p><h2 id="zilchLobbyRankingTitle">${escapeHtml(t("Zilch-Ranglisten"))}</h2></div>${zilchNavigationButton(zilchPath("/bestenlisten"), t("Alle Bestenlisten"), "small zilch-lobby-ranking-action")}</div>
      <div class="zilch-lobby-leaderboards" aria-live="polite">
        ${lobbyLeaderboardShell("solo_sprint")}
        ${lobbyLeaderboardShell("multiplayer_wins")}
        ${lobbyLeaderboardShell("cpu_wins")}
      </div>
    </section>
    ${hasAccount ? '' : `<section class="zilch-card zilch-signup-card" data-registration-panel hidden aria-label="${escapeHtml(t('Spielerkonto'))}">
      ${registrationFormMarkup('zilchLandingRegistration')}
      <p class="zilch-login-message" data-registration-message role="status"></p>
    </section>`}`;

  if (existingIntro) {
    // Keep the server-painted hero connected even while a delayed JS bundle
    // hydrates the controls. Removing it would create a new late LCP candidate.
    const additions = document.createElement("template");
    additions.innerHTML = lobbyMarkup;
    additions.content.querySelector(".zilch-intro--lobby")?.remove();
    existingIntro.after(additions.content);
  } else {
    content.innerHTML = lobbyMarkup;
  }
  void mountTourSettings(content.querySelector("[data-game-tour-settings]"));

  const runningSlot = document.getElementById("zilchRunningGames");
  const waitingSlot = document.getElementById("zilchWaitingGames");
  const createForm = document.getElementById("zilchCreateForm");
  const submitButton = createForm?.querySelector("button[type='submit']");
  const identity = content.querySelector(".zilch-lobby-identity");
  const accountButton = identity?.querySelector("[data-zilch-navigate]");
  const registrationPanel = content.querySelector('[data-registration-panel]');
  mountRegistrationForm(registrationPanel?.querySelector('[data-registration-form]'), {
    auth: identityReady ? state.auth : null,
    onAuthenticated: async () => {
      state.auth = await loadAuth({ refresh: true });
      renderShell();
      await renderLobby();
    },
    onMessage: (value, kind) => {
      const slot = registrationPanel?.querySelector('[data-registration-message]');
      if (slot) {
        slot.textContent = value;
        slot.dataset.kind = kind;
      }
    },
  });
  if (submitButton) submitButton.disabled = !identityReady;
  if (accountButton) accountButton.disabled = !identityReady;
  if (!identityReady) createForm?.setAttribute("aria-busy", "true");
  const refreshGames = async () => {
    try {
      const games = await fetchZilchGames();
      const zilchGames = games.filter(game => {
        const mode = zilchPlayMode(game);
        const validMode = (String(game.mode) === "1" && mode === "solo")
          || (String(game.mode) === "2" && (mode === "multiplayer" || mode === "cpu"));
        return validMode && !game.finished && !game.aborted;
      });
      const belongsToMe = (game) => Boolean(
        game.my_participant_id
        || game.my_player_id
        || game.my_cpu_host
        || game.my_solo_host
        || hasStoredGameSession(game.id)
        || storedGuestHostToken(game.id),
      );
      const ownRunningGames = zilchGames.filter(game => belongsToMe(game) && (game.started || isSoloGame(game)));
      const runningGames = zilchGames.filter(game => (
        (belongsToMe(game) && (game.started || isSoloGame(game)))
        || (!belongsToMe(game) && canSpectateZilchGame(game))
      )).sort((left, right) => Number(belongsToMe(right)) - Number(belongsToMe(left)));
      // A CPU game has exactly one human seat, so it must never be presented
      // to another signed-in user as a joinable waiting room. The same applies
      // to solo runs: their only seat belongs to their human owner.
      const waitingGames = zilchGames.filter(game => !game.started && (
        zilchPlayMode(game) === "multiplayer"
        || (zilchPlayMode(game) === "cpu" && belongsToMe(game))
      )).sort((left, right) => Number(belongsToMe(right)) - Number(belongsToMe(left)));
      const active = ownRunningGames[0] || waitingGames.find(belongsToMe);
      if (active?.id) rememberActiveGame(active.id);
      else if (routeKind() === "lobby") clearRememberedActiveGame();
      if (runningSlot) {
        runningSlot.closest(".zilch-lobby-section").hidden = runningGames.length === 0;
        replaceChildrenPreservingAvatars(runningSlot, runningGames.map(game => gameCard(game, { running: true })).join(""));
      }
      if (waitingSlot) {
        waitingSlot.closest(".zilch-lobby-section").hidden = waitingGames.length === 0;
        replaceChildrenPreservingAvatars(waitingSlot, waitingGames.map(game => gameCard(game)).join(""));
      }
      const empty = document.getElementById("zilchGamesEmpty");
      if (empty) empty.hidden = runningGames.length + waitingGames.length > 0;
      const gamesHub = document.getElementById("zilchGamesHub");
      const createCard = createForm?.closest(".zilch-create-card");
      if (active) createCard?.before(gamesHub);
      else createCard?.after(gamesHub);
      if (waitingSlot) bindZilchGameInviteButtons(waitingSlot);
    } catch (_) {
      const failure = `<p class="zilch-error">${escapeHtml(t("Zilch-Lobby konnte nicht geladen werden."))}</p>`;
      if (runningSlot) {
        runningSlot.closest(".zilch-lobby-section").hidden = false;
        runningSlot.innerHTML = failure;
      }
      if (waitingSlot) waitingSlot.closest(".zilch-lobby-section").hidden = true;
      const empty = document.getElementById("zilchGamesEmpty");
      if (empty) empty.hidden = true;
    }
  };
  document.getElementById("zilchRefresh")?.addEventListener("click", () => {
    if (!identityReady) return;
    void refreshGames();
    void refreshLobbyLeaderboards();
  });
  const syncCpuCreateOptions = () => {
    const playMode = document.querySelector("[data-zilch-play-mode][aria-checked='true']")?.dataset.zilchPlayMode;
    document.getElementById("zilchCreateForm")?.setAttribute("data-play-mode", playMode || "solo");
    const strategy = document.getElementById("zilchCpuStrategy");
    const soloObjective = document.getElementById("zilchSoloObjective");
    const passphrase = document.getElementById("zilchGamePassphrase")?.closest(".zilch-create-options");
    if (strategy) strategy.hidden = playMode !== "cpu";
    if (soloObjective) soloObjective.hidden = playMode !== "solo";
    if (passphrase) passphrase.hidden = playMode === "solo";
  };
  for (const option of document.querySelectorAll("[data-zilch-play-mode]")) {
    option.addEventListener("click", () => {
      for (const candidate of document.querySelectorAll("[data-zilch-play-mode]")) {
        const selected = candidate === option;
        candidate.classList.toggle("is-selected", selected);
        candidate.setAttribute("aria-checked", String(selected));
      }
      syncCpuCreateOptions();
    });
  }
  syncCpuCreateOptions();
  document.getElementById("zilchCreateForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!identityReady) return;
    const errorSlot = document.getElementById("zilchCreateError");
    if (errorSlot) errorSlot.textContent = "";
    const name = document.getElementById("zilchGameName")?.value?.trim() || "Zilch";
    const selectedMode = document.querySelector("[data-zilch-play-mode][aria-checked='true']")?.dataset.zilchPlayMode;
    const playMode = ["multiplayer", "cpu", "solo"].includes(selectedMode) ? selectedMode : "solo";
    const passphrase = playMode === "solo" ? "" : (document.getElementById("zilchGamePassphrase")?.value || "");
    const submit = event.currentTarget?.querySelector("button[type='submit']");
    if (submit) submit.disabled = true;
    try {
      const response = await apiFetch("/api/games", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          mode: playMode === "solo" ? "1" : "2",
          game_type: "zilch",
          play_mode: playMode,
          ...(playMode !== "solo" ? { pass: passphrase } : {}),
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.game_id) throw new Error(payload.detail || "zilch_create_failed");
      if (passphrase) {
        try { sessionStorage.setItem(`zilch_pass_${payload.game_id}`, passphrase); } catch (_) {}
      }
      if (payload.host_token) rememberGuestHostToken(payload.game_id, payload.host_token);
      rememberActiveGame(payload.game_id);
      window.location.assign(zilchPath(`/spiel/${encodeURIComponent(payload.game_id)}`));
    } catch (error) {
      if (errorSlot) errorSlot.textContent = createGameErrorText(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
  // Paint the public, disabled chat shell alongside the compact lobby.
  // Its shared auth request and auth-state listener keep account history and
  // the socket gated until identity is confirmed, without inserting a whole
  // new panel above the rankings when a slow /me finally responds.
  const chatMount = document.getElementById("zilchLobbyChatMount");
  if (!identityReady) chatMount?.setAttribute("aria-busy", "true");
  state.lobbyChat = mountLobbyChat(chatMount, {
    context: "zilch",
    initialAuth: identityReady ? state.auth : null,
  });
  if (authReady) {
    const authorized = await authReady;
    if (!content.isConnected || !content.contains(createForm)) return;
    if (!authorized) {
      chatMount?.removeAttribute("aria-busy");
      createForm?.removeAttribute("aria-busy");
      const errorSlot = document.getElementById("zilchCreateError");
      if (errorSlot) errorSlot.textContent = t("Zilch-Lobby konnte nicht geladen werden.");
      const nameSlot = identity?.querySelector("strong");
      if (nameSlot) nameSlot.textContent = "—";
      identity?.setAttribute("aria-label", `${t("Du spielst als")} —`);
      return;
    }
    // Hydrate only identity-dependent fields. Replacing the whole lobby here
    // would reset the hero's LCP and discard choices made during a slow /me.
    identityReady = true;
    const authenticated = authenticatedZilchPlayer();
    const guestTourSettings = content.querySelector("[data-guest-tour-settings]");
    if (guestTourSettings) guestTourSettings.hidden = authenticated;
    const resolvedUsername = state.auth?.user?.username || t("Gast");
    const resolvedAccount = zilchAccountEntry();
    identity?.setAttribute("aria-label", `${t("Du spielst als")} ${resolvedUsername}`);
    const nameSlot = identity?.querySelector("strong");
    if (nameSlot) nameSlot.textContent = resolvedUsername;
    if (accountButton) {
      accountButton.dataset.zilchNavigate = resolvedAccount.href;
      accountButton.textContent = authenticated ? t("Mein Konto") : resolvedAccount.label;
      accountButton.disabled = false;
    }
    const gameName = document.getElementById("zilchGameName");
    if (gameName) gameName.value = `Zilch · ${resolvedUsername}`;
    if (submitButton) submitButton.disabled = false;
    createForm?.removeAttribute("aria-busy");
  }
  document.getElementById("zilchLobbyChatMount")?.removeAttribute("aria-busy");
  await refreshGames();
  await refreshLobbyLeaderboards();
}

async function renderHistory() {
  if (!content) return;
  content.innerHTML = `<section class="zilch-game-head zilch-history-head">
      <div><p class="eyebrow">${escapeHtml(t("Deine Historie"))}</p><h1>${escapeHtml(t("Abgeschlossene Spiele"))}</h1><p>${escapeHtml(t("Deine Zilch-Partien bleiben getrennt von ZDWA-Ergebnissen und -Ranglisten."))}</p></div>
    </section>
    <section class="zilch-card zilch-results-history" aria-labelledby="zilchAllHistoryTitle">
      <div class="zilch-section-heading"><div><p class="eyebrow">${escapeHtml(t("Ergebnisse"))}</p><h2 id="zilchAllHistoryTitle">${escapeHtml(t("Deine abgeschlossenen Zilch-Partien"))}</h2></div></div>
      <div id="zilchAllResultsHistory" class="zilch-result-history-list" aria-live="polite">${escapeHtml(t("Zilch-Historie wird geladen …"))}</div>
    </section>`;
  const slot = document.getElementById("zilchAllResultsHistory");
  try {
    const results = await fetchZilchResults();
    if (slot) slot.innerHTML = results.length
      ? results.map(resultHistoryCard).join("")
      : `<p class="zilch-muted">${escapeHtml(t("Noch keine abgeschlossenen Zilch-Partien"))}</p>`;
  } catch (_) {
    if (slot) slot.innerHTML = `<p class="zilch-error">${escapeHtml(t("Zilch-Historie konnte nicht geladen werden."))}</p>`;
  }
}

// Zilch achievements deliberately remain a separate product projection. The
// browser renders only definitions and unlock state received from the server;
// it never derives an unlock, progress value, or award acknowledgement.
const ZILCH_ACHIEVEMENT_CATEGORY_LABELS = {
  entry: "Einstieg",
  scoring: "Wertungen",
  combinations: "Kombinationen",
  risk: "Risiko",
  multiplayer: "Duell am Tisch",
  cpu: "Würfelwirt",
  solo: "Solo",
  milestones: "Meilensteine",
  community: "Community",
};
const ZILCH_ACHIEVEMENT_CATEGORY_ORDER = Object.keys(ZILCH_ACHIEVEMENT_CATEGORY_LABELS);
const ZILCH_ACHIEVEMENT_ICONS = new Set(["dice", "paper", "flame", "shield", "star"]);
const ZILCH_ACHIEVEMENT_ICON_ALIASES = {
  die: "dice",
  games: "dice",
  straight: "dice",
  pairs: "dice",
  ones: "dice",
  duel: "shield",
  cpu: "paper",
  flag: "star",
  target: "star",
  spark: "star",
  comeback: "flame",
};

function objectArray(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

function firstObjectArray(...values) {
  for (const value of values) {
    if (Array.isArray(value)) return objectArray(value);
  }
  return [];
}

function achievementCategories(...values) {
  for (const value of values) {
    if (Array.isArray(value)) {
      return value.map(item => typeof item === "string" ? { key: item } : item).filter(item => item && typeof item === "object");
    }
    if (value && typeof value === "object") {
      return Object.entries(value).map(([key, label]) => ({ key, label }));
    }
  }
  return [];
}

function achievementSources(value) {
  const source = plainObject(value);
  return [source, plainObject(source.definition), plainObject(source.achievement)];
}

function achievementValue(value, keys) {
  for (const source of achievementSources(value)) {
    for (const key of keys) {
      const candidate = source[key];
      if (candidate !== null && candidate !== undefined && candidate !== "") return candidate;
    }
  }
  return null;
}

function machineAchievementText(value) {
  return /^(?:zilch|achievement)[.:]/i.test(String(value || ""));
}

function localizedAchievementValue(value, fallback) {
  if (typeof value !== "string" || !value.trim()) return t(fallback);
  const raw = value.trim();
  const serverMessage = message(raw);
  if (serverMessage && serverMessage !== raw) return serverMessage;
  const translated = t(raw);
  return translated !== raw || !machineAchievementText(raw) ? translated : t(fallback);
}

function localizedAchievementText(achievement, field, fallback) {
  const value = achievementValue(achievement, [
    `${field}_key`,
    `${field}Key`,
    field,
    field === "title" ? "name" : "",
  ].filter(Boolean));
  return localizedAchievementValue(value, fallback);
}

function achievementKey(achievement) {
  const value = achievementValue(achievement, ["key", "achievement_key", "id"]);
  return typeof value === "string" && value.length <= 96 ? value : "";
}

function achievementCategoryKey(achievement) {
  const raw = achievementValue(achievement, ["category", "category_key", "categoryKey"]);
  const normalized = String(raw || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ZILCH_ACHIEVEMENT_CATEGORY_LABELS, normalized)
    ? normalized
    : "milestones";
}

function achievementCategoryDefinition(categories, key) {
  const list = objectArray(categories);
  return list.find(category => String(category?.key || category?.id || "").toLowerCase() === key) || {};
}

function achievementCategoryLabel(key, categories = [], achievement = null) {
  const definition = achievementCategoryDefinition(categories, key);
  const declared = achievementValue(achievement, ["category_label_key", "category_title_key", "category_key"])
    || achievementValue(definition, ["title_key", "label_key", "name_key", "title", "label", "name"])
    || `zilch.achievement.category.${key}`;
  return localizedAchievementValue(declared, ZILCH_ACHIEVEMENT_CATEGORY_LABELS[key] || "Meilensteine");
}

function achievementIconKey(achievement) {
  const raw = String(achievementValue(achievement, ["icon_key", "icon", "symbol"]) || "").toLowerCase();
  if (ZILCH_ACHIEVEMENT_ICONS.has(raw)) return raw;
  if (ZILCH_ACHIEVEMENT_ICON_ALIASES[raw]) return ZILCH_ACHIEVEMENT_ICON_ALIASES[raw];
  const category = achievementCategoryKey(achievement);
  if (category === "risk") return "flame";
  if (category === "combinations") return "dice";
  if (category === "milestones") return "star";
  return "paper";
}

function achievementIsHidden(achievement, unlocked) {
  return !unlocked && Boolean(achievementValue(achievement, ["hidden", "is_hidden", "secret"]));
}

function achievementProgressMarkup(achievement) {
  const progress = plainObject(achievementValue(achievement, ["progress"]));
  const current = progress.current;
  const target = progress.target;
  if (!Number.isFinite(Number(current)) || !Number.isFinite(Number(target)) || Number(target) < 1) return "";
  const label = `${t("Fortschritt")}: ${number(current)} ${t("von")} ${number(target)}`;
  return `<span class="zilch-achievement-card__progress" aria-label="${escapeHtml(label)}">${escapeHtml(`${number(current)} / ${number(target)}`)}</span>`;
}

function achievementPoints(achievement) {
  const value = Number(achievementValue(achievement, ["points"]));
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function zilchPointsText(value, { signed = false } = {}) {
  const points = Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0;
  const label = t(points === 1 ? "Zilch-Punkt" : "Zilch-Punkte");
  return `${signed && points > 0 ? "+" : ""}${number(points)} ${label}`;
}

function achievementPointsText(achievement) {
  return zilchPointsText(achievementPoints(achievement), { signed: true });
}

function achievementModeMarkup(achievement) {
  const raw = achievementValue(achievement, ["eligible_modes", "play_modes", "play_mode", "modes"]);
  const modes = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const labels = [...new Set(modes.map(mode => String(mode || "").toLowerCase()))]
    .filter(mode => ["multiplayer", "cpu", "solo"].includes(mode))
    .map(mode => modeLabel(mode));
  return labels.length
    ? `<span class="zilch-achievement-card__mode">${escapeHtml(labels.join(" · "))}</span>`
    : "";
}

function achievementUnlockedAt(achievement) {
  const value = achievementValue(achievement, ["unlocked_at", "unlockedAt"]);
  const raw = typeof value === "string" ? value.trim() : "";
  const date = raw ? new Date(raw) : null;
  return date && !Number.isNaN(date.getTime()) ? { raw, date } : null;
}

function achievementUnlockedDateMarkup(achievement) {
  const unlockedAt = achievementUnlockedAt(achievement);
  if (!unlockedAt) return "";
  const date = new Intl.DateTimeFormat(window.ZDWA_I18N?.locale?.() || "de-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(unlockedAt.date);
  return `<time class="zilch-achievement-card__date" datetime="${escapeHtml(unlockedAt.raw)}">${escapeHtml(`${t("Freigeschaltet am")} ${date}`)}</time>`;
}

function achievementCardMarkup(achievement, { unlocked = false } = {}) {
  const hidden = achievementIsHidden(achievement, unlocked);
  const missed = !unlocked && Boolean(achievementValue(achievement, ["missed"]));
  const title = hidden
    ? t("Versteckter Zilch-Award")
    : localizedAchievementText(achievement, "title", "Zilch-Award");
  const description = hidden
    ? t("Dieser Award wird erst nach seiner Freischaltung sichtbar.")
    : localizedAchievementText(achievement, "description", "Zilch-Leistung");
  const stateLabel = unlocked ? t("Freigeschaltet") : missed ? t("Verpasst") : t("Gesperrt");
  const icon = achievementIconKey(achievement);
  return `<article class="zilch-achievement-card${unlocked ? " is-unlocked" : missed ? " is-locked is-missed" : " is-locked"}" aria-label="${escapeHtml(`${title} · ${stateLabel}`)}">
    <span class="zilch-achievement-card__icon zilch-achievement-card__icon--${escapeHtml(icon)}" aria-hidden="true"></span>
    <div class="zilch-achievement-card__copy">
      <div class="zilch-achievement-card__title"><h3>${escapeHtml(title)}</h3><span class="zilch-achievement-card__points">${escapeHtml(achievementPointsText(achievement))}</span></div>
      <p>${escapeHtml(description)}</p>
      <div class="zilch-achievement-card__status">
        ${achievementModeMarkup(achievement)}
        <span class="zilch-achievement-card__state">${escapeHtml(stateLabel)}</span>
        ${unlocked ? achievementUnlockedDateMarkup(achievement) : ""}
        ${unlocked || missed ? "" : achievementProgressMarkup(achievement)}
      </div>
    </div>
  </article>`;
}

function achievementProjection(payload) {
  const outer = plainObject(payload);
  const nested = plainObject(outer.achievements);
  const profile = plainObject(outer.profile || nested.profile);
  const definitions = firstObjectArray(nested.definitions, outer.definitions);
  const unlocked = firstObjectArray(nested.unlocked, outer.unlocked);
  const lockedValue = Array.isArray(nested.locked) ? nested.locked : outer.locked;
  const hasExplicitLocked = Array.isArray(lockedValue);
  const explicitLocked = objectArray(lockedValue);
  const unlockedKeys = new Set(unlocked.map(achievementKey).filter(Boolean));
  const rank = plainObject(outer.rank || nested.rank || profile.rank);
  const points = outer.points ?? nested.points ?? profile.points ?? rank.points ?? 0;
  const pointsPossible = outer.points_possible ?? nested.points_possible ?? profile.points_possible ?? rank.points_possible ?? 0;
  return {
    version: outer.version ?? nested.version ?? 1,
    player: plainObject(outer.player || nested.player),
    categories: achievementCategories(outer.categories, nested.categories),
    points: Number.isFinite(Number(points)) ? Math.max(0, Math.trunc(Number(points))) : 0,
    points_possible: Number.isFinite(Number(pointsPossible)) ? Math.max(0, Math.trunc(Number(pointsPossible))) : 0,
    rank,
    unlocked,
    locked: hasExplicitLocked ? explicitLocked : definitions.filter(definition => !unlockedKeys.has(achievementKey(definition))),
    pending: firstObjectArray(outer.awards, outer.pending, nested.awards, nested.pending),
    rankUpgrade: plainObject(outer.rank_upgrade || outer.rankUpgrade || nested.rank_upgrade || nested.rankUpgrade),
    abandonment_statistics: plainObject(outer.abandonment_statistics),
  };
}

function abandonmentStatisticsMarkup(statistics) {
  const games = Math.max(0, Math.trunc(Number(statistics?.zilch_games) || 0));
  const zdwaGames = Math.max(0, Math.trunc(Number(statistics?.zdwa_games) || 0));
  return `<section class="zilch-card zilch-achievement-summary" aria-labelledby="zilchAbandonmentStatisticsTitle">
    <p class="eyebrow">${escapeHtml(t("Öffentliche Statistik"))}</p>
    <h2 id="zilchAbandonmentStatisticsTitle">${escapeHtml(t("Abgebrochene Partien"))}</h2>
    <dl class="zilch-achievement-summary__facts">
      <div><dt>Zilch</dt><dd>${escapeHtml(number(games))}</dd></div>
      <div><dt>ZDWA</dt><dd>${escapeHtml(number(zdwaGames))}</dd></div>
    </dl>
    <p class="zilch-muted">${escapeHtml(t("Abbrüche zählen nicht als abgeschlossene Spiele und verändern weder Punkte noch Rankings."))}</p>
    <p class="zilch-muted">${escapeHtml(t("Nur selbst beendete Partien mit mindestens einem geschriebenen Wert zählen – auch 0, unabhängig davon, wer ihn eingetragen hat. Timeouts, Verbindungsabbrüche und Abbrüche durch Mitspieler zählen nicht."))}</p>
  </section>`;
}

function achievementRankLegendProjection(payload) {
  const legend = plainObject(payload);
  const pointsPossible = Number(legend.points_possible);
  return {
    ranks: objectArray(legend.ranks),
    points_possible: Number.isFinite(pointsPossible) ? Math.max(0, Math.trunc(pointsPossible)) : 0,
  };
}

function achievementRankStars(value) {
  const stars = Math.max(0, Math.min(6, Math.trunc(Number(value) || 0)));
  return stars ? "★".repeat(stars) : "☆";
}

function achievementRankSummaryMarkup(projection) {
  const rank = plainObject(projection?.rank);
  if (!Object.keys(rank).length) return "";
  const points = Math.max(0, Math.trunc(Number(projection?.points) || 0));
  const pointsPossible = Math.max(0, Math.trunc(Number(projection?.points_possible) || 0));
  const stars = achievementRankStars(rank.stars);
  const rankTitle = localizedAchievementValue(rank.title_key || rank.title || rank.name, "Zilch-Rang");
  const unlockedCount = objectArray(projection?.unlocked).length;
  const totalCount = unlockedCount + objectArray(projection?.locked).length;
  const pointsToNextRank = Number(rank.points_to_next_rank);
  const hasNextRank = Number.isFinite(pointsToNextRank) && pointsToNextRank > 0;
  const progressLabel = hasNextRank
    ? zilchPointsText(pointsToNextRank)
    : t("Höchster Rang erreicht");
  return `<section class="zilch-card zilch-achievement-summary" aria-labelledby="zilchAchievementRankTitle">
    <div class="zilch-achievement-summary__rank">
      <span class="zilch-achievement-summary__stars" aria-hidden="true">${stars}</span>
      <div><p class="eyebrow">${escapeHtml(t("Zilch-Rang"))}</p><h2 id="zilchAchievementRankTitle">${escapeHtml(rankTitle)}</h2></div>
    </div>
    <dl class="zilch-achievement-summary__facts">
      <div><dt>${escapeHtml(t("Zilch-Punkte"))}</dt><dd>${escapeHtml(number(points))} <span>/ ${escapeHtml(number(pointsPossible))}</span></dd></div>
      <div><dt>${escapeHtml(t("Erreichte Awards"))}</dt><dd>${escapeHtml(number(unlockedCount))} <span>/ ${escapeHtml(number(totalCount))}</span></dd></div>
      <div><dt>${escapeHtml(t("Bis zum nächsten Rang"))}</dt><dd>${escapeHtml(progressLabel)}</dd></div>
    </dl>
    ${pointsPossible > 0 ? `<progress class="zilch-achievement-summary__progress" max="${pointsPossible}" value="${Math.min(points, pointsPossible)}" aria-label="${escapeHtml(t("Fortschritt der Zilch-Punkte"))}">${escapeHtml(`${number(points)} / ${number(pointsPossible)}`)}</progress>` : ""}
  </section>`;
}

function achievementRankLegendMarkup(projection, rankLegend) {
  const legend = achievementRankLegendProjection(rankLegend);
  const ranks = legend.ranks;
  if (!ranks.length) return "";
  const currentKey = String(plainObject(projection?.rank).key || "").trim();
  const pointsPossible = legend.points_possible || Math.max(0, Math.trunc(Number(projection?.points_possible) || 0));
  return `<section class="zilch-card zilch-achievement-rank-legend" data-zilch-rank-legend aria-labelledby="zilchAchievementRankLegendTitle">
    <div class="zilch-achievement-rank-legend__heading">
      <div><p class="eyebrow">${escapeHtml(t("Zilch-Rang"))}</p><h2 id="zilchAchievementRankLegendTitle">${escapeHtml(t("Ränge und Mindestwerte"))}</h2></div>
      <p>${escapeHtml(t("Sterne zeigen deinen Rang. Die veröffentlichten Mindestwerte bleiben fest; neue hohe Ränge erweitern den Weg."))}</p>
    </div>
    <ol class="zilch-achievement-rank-legend__list">
      ${ranks.map(rank => {
        const key = String(rank?.key || "").trim();
        const current = key && key === currentKey;
        const title = localizedAchievementValue(rank?.title_key || rank?.title || rank?.name, "Zilch-Rang");
        const minimum = Math.max(0, Math.trunc(Number(rank?.minimum_points) || 0));
        return `<li class="zilch-achievement-rank-legend__row${current ? " is-current" : ""}"${current ? ' aria-current="true"' : ""}>
          <span class="zilch-achievement-rank-legend__stars" aria-hidden="true">${escapeHtml(achievementRankStars(rank?.stars))}</span>
          <span class="zilch-achievement-rank-legend__title"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(t("Ab diesem Wert trägst du dieses Rangabzeichen."))}</small></span>
          <span class="zilch-achievement-rank-legend__minimum">${escapeHtml(`${t("ab")} ${number(minimum)} ${t("Zilch-Punkte")}`)}</span>
        </li>`;
      }).join("")}
    </ol>
    ${pointsPossible > 0 ? `<p class="zilch-achievement-rank-legend__total">${escapeHtml(`${number(pointsPossible)} ${t("Zilch-Punkte")}`)}</p>` : ""}
  </section>`;
}

function achievementFamilyKey(achievement) {
  const key = achievementKey(achievement).replace(/^zilch\./, "");
  const families = [
    [/^games_played_/, "games-played"],
    [/^career_banked_/, "career-banked"],
    [/^competitive_wins_/, "competitive-wins"],
    [/^banked_round_/, "banked-round"],
    [/^final_score_/, "final-score"],
    [/^(?:first_)?hot_dice_/, "hot-dice"],
    [/^(?:ten|twenty)_zilchs_one_game$/, "zilchs-in-game"],
    [/^win_(?:with|after)_/, "win-after-risk"],
    [/^hvh_margin_/, "hvh-margin"],
    [/^hvh_comeback_/, "hvh-comeback"],
    [/^hvh_win_under_/, "hvh-fast-win"],
    [/^marathon_win_/, "competitive-marathon"],
    [/^solo_(?:under_|sprint)/, "solo-sprint"],
    [/^community_games_/, "community-games"],
  ];
  return families.find(([pattern]) => pattern.test(key))?.[1] || key;
}

function achievementFamilyTarget(achievement) {
  const matches = achievementKey(achievement).match(/(\d+)/g) || [];
  return Number(matches.at(-1) || 0);
}

function unlockedAchievementOrder(first, second) {
  const firstTimestamp = achievementUnlockedAt(first)?.date.getTime() || 0;
  const secondTimestamp = achievementUnlockedAt(second)?.date.getTime() || 0;
  return secondTimestamp - firstTimestamp
    || achievementKey(first).localeCompare(achievementKey(second));
}

function lockedAchievementEntryOrder(first, second) {
  return achievementFamilyKey(first.achievement).localeCompare(achievementFamilyKey(second.achievement))
    || achievementFamilyTarget(first.achievement) - achievementFamilyTarget(second.achievement)
    || achievementKey(first.achievement).localeCompare(achievementKey(second.achievement));
}

function lockedAchievementGroups(projection) {
  const categories = new Map();
  const add = achievement => {
    const category = achievementCategoryKey(achievement);
    if (!categories.has(category)) categories.set(category, []);
    categories.get(category).push({ achievement, unlocked: false });
  };
  objectArray(projection?.locked).forEach(add);
  return [...categories.entries()]
    .map(([category, entries]) => [category, entries.sort(lockedAchievementEntryOrder)])
    .sort(([first], [second]) => {
      const firstIndex = ZILCH_ACHIEVEMENT_CATEGORY_ORDER.indexOf(first);
      const secondIndex = ZILCH_ACHIEVEMENT_CATEGORY_ORDER.indexOf(second);
      return (firstIndex < 0 ? Number.MAX_SAFE_INTEGER : firstIndex)
        - (secondIndex < 0 ? Number.MAX_SAFE_INTEGER : secondIndex)
        || first.localeCompare(second);
    });
}

function achievementsCatalogMarkup(projection) {
  const unlocked = objectArray(projection?.unlocked).sort(unlockedAchievementOrder);
  const lockedGroups = lockedAchievementGroups(projection);
  if (!unlocked.length && !lockedGroups.length) {
    return `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Noch keine Zilch-Awards verfügbar"))}</h2><p>${escapeHtml(t("Sobald du eine Zilch-Partie abschließt, erscheinen hier deine Awards."))}</p></section>`;
  }
  const unlockedSection = unlocked.length ? `<section class="zilch-achievement-group" aria-labelledby="zilchAchievementUnlocked">
      <h2 id="zilchAchievementUnlocked">${escapeHtml(t("Freigeschaltet"))}</h2>
      <div class="zilch-achievement-sequence">${unlocked.map(achievement => achievementCardMarkup(achievement, { unlocked: true })).join("")}</div>
    </section>` : "";
  const lockedSections = lockedGroups.map(([category, entries]) => {
    const id = `zilchAchievementCategory-${category}`;
    return `<section class="zilch-achievement-group" aria-labelledby="${escapeHtml(id)}">
      <h2 id="${escapeHtml(id)}">${escapeHtml(achievementCategoryLabel(category, projection.categories, entries[0]?.achievement))}</h2>
      <div class="zilch-achievement-sequence">${entries.map(entry => achievementCardMarkup(entry.achievement, {
        unlocked: entry.unlocked,
      })).join("")}</div>
    </section>`;
  }).join("");
  return `<div class="zilch-achievement-groups">${unlockedSection}${lockedSections}</div>`;
}

async function fetchZilchAchievements() {
  const response = await fetch("/api/zilch/achievements", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return achievementProjection(await response.json());
}

async function fetchZilchAchievementRanks() {
  const response = await fetch("/api/zilch/achievement-ranks", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return achievementRankLegendProjection(await response.json());
}

async function fetchZilchPendingAwards() {
  const response = await fetch("/api/zilch/achievements/pending", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return achievementProjection(await response.json());
}

async function acknowledgeZilchAward(award) {
  const key = achievementKey(award);
  if (!key) throw new Error("zilch_award_key_invalid");
  const response = await apiFetch(`/api/zilch/achievements/${encodeURIComponent(key)}/acknowledge`, {
    method: "POST",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json().catch(() => ({}));
}

async function acknowledgeZilchRankUpgrade() {
  const response = await apiFetch("/api/zilch/achievement-rank/acknowledge", { method: "POST" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json().catch(() => ({}));
}

function awardQueue(awards) {
  const seen = new Set();
  return objectArray(awards).filter(award => {
    const key = achievementKey(award);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function awardDialogMessage(award, index, total) {
  const category = achievementCategoryLabel(achievementCategoryKey(award), [], award);
  const description = localizedAchievementText(award, "description", "Zilch-Leistung");
  const lines = [description, `${t("Belohnung")}: ${achievementPointsText(award)}`, `${t("Kategorie")}: ${category}`];
  if (total > 1) lines.push(`${index + 1} / ${total}`);
  return lines.join("\n\n");
}

async function presentZilchAward(award, index, total) {
  if (accountLifecycle && !accountLifecycle.current()) return false;
  const title = localizedAchievementText(award, "title", "Zilch-Award");
  let seen = false;
  if (typeof window.ZDWA_UI?.dialog === "function") {
    const choice = await window.ZDWA_UI.dialog({
      id: `zilch-award-${achievementKey(award)}`,
      title: t("Zilch-Award freigeschaltet!"),
      message: `${title}\n\n${awardDialogMessage(award, index, total)}`,
      kind: "zilch-award",
      dismissible: true,
      actions: [{ id: "acknowledge-zilch-award", label: t("Weiter"), className: "primary" }],
    });
    // Escape, the close button, and a backdrop click intentionally leave the
    // delivery pending.  Only the explicit action acknowledges presentation,
    // so a reload can safely resume an award queue the player chose to close.
    seen = choice === "acknowledge-zilch-award";
  } else {
    seen = window.confirm(`${t("Zilch-Award freigeschaltet!")}\n\n${title}\n\n${awardDialogMessage(award, index, total)}`);
  }
  if (!seen || (accountLifecycle && !accountLifecycle.current())) return false;
  await acknowledgeZilchAward(award);
  return true;
}

function zilchRankUpgradePayload(value) {
  const upgrade = plainObject(value);
  const previous = plainObject(upgrade.previous);
  const current = plainObject(upgrade.current);
  const previousKey = String(previous.key || "").trim();
  const currentKey = String(current.key || "").trim();
  const previousMinimum = Number(previous.minimum_points);
  const currentMinimum = Number(current.minimum_points);
  if (!previousKey || !currentKey || previousKey === currentKey) return null;
  if (!Number.isFinite(previousMinimum) || !Number.isFinite(currentMinimum) || currentMinimum <= previousMinimum) return null;
  return { previous, current, source: upgrade };
}

function zilchRankUpgradeMessage(value) {
  const upgrade = zilchRankUpgradePayload(value);
  if (!upgrade) return "";
  const previousTitle = localizedAchievementValue(
    upgrade.previous.title_key || upgrade.previous.title || upgrade.previous.name,
    "Zilch-Rang",
  );
  const currentTitle = localizedAchievementValue(
    upgrade.current.title_key || upgrade.current.title || upgrade.current.name,
    "Zilch-Rang",
  );
  const stars = Math.max(1, Math.min(6, Math.trunc(Number(upgrade.current.stars) || 0)));
  const points = Math.max(0, Math.trunc(Number(upgrade.current.points) || 0));
  return [
    "✦".repeat(stars),
    `${t("Neuer Zilch-Rang erreicht!")} ${currentTitle}`,
    `${previousTitle} → ${currentTitle}`,
    zilchPointsText(points),
  ].join("\n\n");
}

async function presentZilchRankUpgrade(value) {
  if (accountLifecycle && !accountLifecycle.current()) return false;
  const message = zilchRankUpgradeMessage(value);
  if (!message) return true;
  let seen = false;
  if (typeof window.ZDWA_UI?.dialog === "function") {
    const currentKey = String(plainObject(value?.current).key || "rank").trim() || "rank";
    const choice = await window.ZDWA_UI.dialog({
      id: `zilch-rank-up-${currentKey}`,
      title: t("RANGAUFSTIEG! ✨"),
      message,
      kind: "zilch-rank-up",
      dismissible: true,
      actions: [{ id: "acknowledge-zilch-rank-up", label: t("Weiter"), className: "primary" }],
    });
    seen = choice === "acknowledge-zilch-rank-up";
  } else {
    seen = window.confirm(`${t("RANGAUFSTIEG! ✨")}\n\n${message}`);
  }
  if (!seen || (accountLifecycle && !accountLifecycle.current())) return false;
  await acknowledgeZilchRankUpgrade();
  return true;
}

function terminalAwardScope(snapshot) {
  const result = plainObject(snapshot?._zilch_result);
  const resultIdValue = String(result.game_id || gameId || "").trim();
  if (!authenticatedZilchPlayer() || !snapshot?._finished || snapshot?._finalization_pending || !resultIdValue || !result.result_url) return "";
  return `terminal:${resultIdValue}`;
}

function terminalResultRoute(snapshot) {
  const result = plainObject(snapshot?._zilch_result);
  const resultIdValue = String(result.game_id || gameId || "").trim();
  if (
    spectatorRoute
    || !authenticatedZilchPlayer()
    || !snapshot?._finished
    || snapshot?._aborted
    || snapshot?._finalization_pending
    || !resultIdValue
    || !sameId(resultIdValue, gameId)
  ) return "";
  return zilchResultRoute(result.route || result.result_route || result.result_url) || "";
}

function navigateToTerminalResult(snapshot) {
  const route = terminalResultRoute(snapshot);
  if (!route || state.terminalRollMoment || state.terminalResultNavigation) return;
  state.terminalResultNavigation = route;
  // The active room can disappear immediately after its durable finalizer
  // commits. Stop reconnecting while an award acknowledgement is shown, then
  // replace the room history entry with the participant-only result report.
  state.stopped = true;
  window.clearTimeout(state.reconnectTimer);
  state.socket?.close();
  const awardScope = terminalAwardScope(snapshot);
  void (async () => {
    if (awardScope) await presentPendingZilchAwards({ scope: awardScope });
    if (state.terminalResultNavigation === route) window.location.replace(route);
  })();
}

function rollMotionKey(snapshot, event) {
  const type = String(event?.type || "");
  if (type === "zilch") return `zilch:${zilchEventKey(snapshot, event)}`;
  if (type !== "roll") return "";
  const turn = snapshot?._zilch_turn_state;
  return JSON.stringify([type, event?.player_id || snapshot?._turn?.player_id, event?.turn_id ?? turn?.turn_id, event?.roll_id ?? turn?.roll_id]);
}

function beginDiceMotion(previousSnapshot, snapshot, event) {
  // A reconnect presents the current table without replaying an old throw.
  if (!previousSnapshot) return;
  const key = rollMotionKey(snapshot, event);
  if (!key || key === state.diceMotion?.key || key === rollMotionKey(previousSnapshot, previousSnapshot._zilch_last_event)) return;
  state.diceMotion = { key, startedAt: performance.now() };
}

function activeDiceMotion() {
  const motion = state.diceMotion;
  return motion && performance.now() - motion.startedAt < ZILCH_ROLL_REVEAL_DURATION_MS ? motion : null;
}

function beginTerminalRollMoment(previousSnapshot, snapshot, event) {
  if (!previousSnapshot || previousSnapshot._finished || !snapshot?._finished || snapshot._aborted || state.terminalRollMoment) return;
  const candidates = [event?.rolled_dice, snapshot._dice, previousSnapshot._dice, snapshot?._zilch_last_zilch_dice?.dice];
  const dice = candidates.find(values => Array.isArray(values) && values.length === 6 && values.every(value => Number(value) >= 1 && Number(value) <= 6));
  if (!dice) return;
  const motion = activeDiceMotion();
  const settleAt = motion ? motion.startedAt + ZILCH_ROLL_REVEAL_DURATION_MS : performance.now();
  const until = Math.max(settleAt + ZILCH_FINAL_ROLL_READING_DURATION_MS, state.zilchMoment?.endsAt || 0);
  state.terminalRollMoment = {
    dice: dice.map(Number),
    heldDiceIndices: normalizedIndices(event?.held_dice_indices ?? previousSnapshot?._zilch_turn_state?.held_dice_indices),
  };
  // Only the presentation waits. The latest persisted result and chat remain
  // authoritative, and duplicate finalization frames never extend this timer.
  state.terminalRollMomentTimer = window.setTimeout(() => {
    state.terminalRollMoment = null;
    state.terminalRollMomentTimer = null;
    if (state.game) {
      renderGameState();
      navigateToTerminalResult(state.game);
    }
  }, Math.max(0, until - performance.now()) + 1);
}

function terminalGameIdFromScope(scope) {
  const prefix = "terminal:";
  const value = String(scope || "");
  return value.startsWith(prefix) ? value.slice(prefix.length).trim() : "";
}

function awardSourceGameId(award) {
  return String(achievementValue(award, ["source_game_id", "sourceGameId"]) || "").trim();
}

function awardPresentationGameId(award) {
  return String(achievementValue(award, ["presentation_game_id", "presentationGameId"])
    || awardSourceGameId(award)
    || "").trim();
}

function rankUpgradePresentationGameId(upgrade) {
  const source = plainObject(upgrade);
  return String(source.presentation_game_id || source.presentationGameId || source.source_game_id || source.sourceGameId || "").trim();
}

function renderAwardDependentGameState() {
  if (gameId && state.game?._finished) renderGameState();
  else if (resultId && state.result) renderResultContent(state.result);
}

function presentPendingZilchAwards({ scope = "page" } = {}) {
  if (accountLifecycle && !accountLifecycle.current()) return Promise.resolve();
  if (!scope || state.awardPresentationCheckedScopes.has(scope)) return state.awardPresentationPromise || Promise.resolve();
  if (state.awardPresentationPromise) return state.awardPresentationPromise;
  state.awardPresentationActive = true;
  renderAwardDependentGameState();
  const presentation = (async () => {
    let acknowledgementsCompleted = false;
    try {
      const pendingProjection = await fetchZilchPendingAwards();
      if (accountLifecycle && !accountLifecycle.current()) return;
      const pendingAwards = awardQueue(pendingProjection.pending);
      const terminalGameId = terminalGameIdFromScope(scope);
      const awards = terminalGameId
        ? pendingAwards.filter(award => sameId(awardPresentationGameId(award), terminalGameId))
        : pendingAwards;
      const rankUpgrade = zilchRankUpgradePayload(pendingProjection.rankUpgrade);
      const visibleRankUpgrade = rankUpgrade && (!terminalGameId
        || sameId(rankUpgradePresentationGameId(rankUpgrade.source), terminalGameId))
        ? rankUpgrade.source
        : null;
      if (terminalGameId) {
        let unlockedForGame = [];
        try {
          const projection = await fetchZilchAchievements();
          unlockedForGame = objectArray(projection.unlocked)
            .filter(award => sameId(awardPresentationGameId(award), terminalGameId));
        } catch (_) {
          // Pending delivery remains sufficient for the immediate end screen.
          // A later terminal reload can restore the durable profile projection.
        }
        state.terminalAwards = awardQueue([...awards, ...unlockedForGame]);
        state.terminalAwardGameId = terminalGameId;
        renderAwardDependentGameState();
      }
      state.awardPresentationCheckedScopes.add(scope);
      for (const [index, award] of awards.entries()) {
        const acknowledged = await presentZilchAward(award, index, awards.length);
        if (!acknowledged) {
          acknowledgementsCompleted = false;
          break;
        }
        acknowledgementsCompleted = true;
      }
      if (!awards.length) acknowledgementsCompleted = true;
      if (acknowledgementsCompleted && visibleRankUpgrade) {
        acknowledgementsCompleted = await presentZilchRankUpgrade(visibleRankUpgrade);
      }
      if (acknowledgementsCompleted && (achievementsRoute || accountRoute) && state.achievements) {
        try { state.achievements = await fetchZilchAchievements(); } catch (_) {}
      }
    } catch (_) {
      // An acknowledgement failure must never erase a server-side pending
      // award.  Keep the scope retryable on the next snapshot or reload.
      state.awardPresentationCheckedScopes.delete(scope);
      updateStatus(t("Zilch-Award konnte nicht bestätigt werden."), "error");
    } finally {
      state.awardPresentationActive = false;
      state.awardPresentationPromise = null;
      renderAwardDependentGameState();
      if ((achievementsRoute || accountRoute) && state.achievements) renderAchievementsBody();
    }
  })();
  state.awardPresentationPromise = presentation;
  return presentation;
}

function renderAchievementsBody() {
  if (accountLifecycle && !accountLifecycle.current()) return;
  const slot = document.getElementById("zilchAchievementsBody");
  if (!slot) return;
  const projection = state.achievements || {};
  const rankDetails = (achievementsRoute || (accountRoute && state.accountTab === "achievements"))
    ? `${achievementRankSummaryMarkup(projection)}${achievementRankLegendMarkup(projection, state.achievementRankLegend)}`
    : "";
  slot.innerHTML = `${rankDetails}${achievementsCatalogMarkup(projection)}`;
}

async function renderAchievements() {
  if (!content) return;
  content.innerHTML = `<section class="zilch-game-head zilch-achievements-head">
      <div><p class="eyebrow">${escapeHtml(t("Deine Sammlung"))}</p><h1>${escapeHtml(t("Zilch-Awards"))}</h1><p>${escapeHtml(t("Deine Zilch-Punkte und dein Rang wachsen mit deinen Zilch-Awards. ZDWA bleibt ein eigener Tisch."))}</p></div>
    </section>
    <div id="zilchAchievementsBody"><section class="zilch-card zilch-loading-card" role="status"><p>${escapeHtml(t("Zilch-Awards werden geladen …"))}</p></section></div>`;
  try {
    const [achievements, rankLegend] = await Promise.all([
      fetchZilchAchievements(),
      fetchZilchAchievementRanks().catch(() => null),
    ]);
    state.achievements = achievements;
    state.achievementRankLegend = rankLegend;
    renderAchievementsBody();
  } catch (_) {
    const slot = document.getElementById("zilchAchievementsBody");
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Awards nicht verfügbar"))}</h2><p>${escapeHtml(t("Bitte versuche es später erneut oder kehre zur Zilch-Lobby zurück."))}</p>${zilchNavigationButton(zilchPath("/"), t("Zur Zilch-Lobby"))}</section>`;
  }
}

const ZILCH_ACCOUNT_TABS = new Set(["statistics", "achievements", "settings"]);

function normalizedZilchAccountTab(value, fallback = "statistics") {
  const candidate = String(value || "").replace(/^#/, "").trim().toLowerCase();
  return ZILCH_ACCOUNT_TABS.has(candidate) ? candidate : fallback;
}

function zilchAccountTabLabel(name) {
  if (name === "achievements") return t("Erfolge");
  if (name === "settings") return t("Einstellungen");
  return t("Statistik");
}

function zilchAccountTabsMarkup() {
  return `<nav class="zilch-account-tabs" role="tablist" aria-label="${escapeHtml(t("Kontobereiche"))}">
    ${["statistics", "achievements", "settings"].map(name => `<button id="zilchAccountTab-${name}" class="zilch-account-tab${state.accountTab === name ? " is-active" : ""}" type="button" role="tab" data-zilch-account-tab="${name}" aria-selected="${String(state.accountTab === name)}" aria-controls="zilchAccountPanel-${name}" tabindex="${state.accountTab === name ? "0" : "-1"}">${escapeHtml(zilchAccountTabLabel(name))}</button>`).join("")}
  </nav>`;
}

function zilchAccountRankMarkup(projection) {
  const rank = plainObject(projection?.rank);
  if (!Object.keys(rank).length) return "";
  return zilchRankBadgeMarkup({ zilch_achievement_rank: rank });
}

function renderZilchAccountRank(projection) {
  const slot = document.getElementById("zilchAccountRank");
  if (slot) slot.innerHTML = zilchAccountRankMarkup(projection);
}

function zilchAccountStatisticsLoadingMarkup() {
  return `<div class="zilch-actions">${zilchNavigationButton(zilchPath("/historie"), t("Deine Historie"), "small zilch-header-action")}</div>
    <div id="zilchStatisticsBody" aria-live="polite">${statisticsTabMarkup()}<section class="zilch-card zilch-loading-card" role="status"><p>${escapeHtml(t("Zilch-Statistiken werden geladen …"))}</p></section></div>`;
}

function zilchAccountAchievementsLoadingMarkup() {
  return `<div id="zilchAchievementsBody" aria-live="polite"><section class="zilch-card zilch-loading-card" role="status"><p>${escapeHtml(t("Zilch-Awards werden geladen …"))}</p></section></div>`;
}

function zilchAccountSettingsMarkup(username) {
  const preferredLanguage = state.auth?.user?.preferences?.preferred_language === "en" ? "en" : "de";
  const lobbyChatPopups = state.auth?.user?.preferences?.lobby_chat_popups !== false;
  const lobbyChatEnabled = state.auth?.user?.preferences?.lobby_chat_enabled !== false;
  const passwordHint = state.auth?.user?.must_change_password
    ? `<p id="zilchPasswordHint" class="zilch-muted">${escapeHtml(t("Das temporäre Passwort muss jetzt geändert werden."))}</p>`
    : "";
  return `<div class="zilch-account-settings-grid">
    <p class="account-settings-intro">${escapeHtml(t("Ein Konto für alle unsere Spiele: Profil, Anmeldung und Hinweise gelten überall."))}</p>
    <details class="account-settings-group" data-account-section="access"><summary><h2 class="account-settings-group__heading"><span class="account-settings-group__title">${escapeHtml(t("Profil & Zugang"))}</span><span class="account-settings-group__description">${escapeHtml(t("Passkeys, Profil und Passwort"))}</span></h2></summary><div class="account-settings-group__body"><section class="account-settings-block" aria-labelledby="passkeySettingsTitle" data-passkey-section hidden>
      <h3 id="passkeySettingsTitle">${escapeHtml(t("Passkeys"))}</h3><p class="account-settings-recommendation">${escapeHtml(t("Empfohlen für deine Anmeldung"))}</p>
      <div data-passkey-settings></div>
    </section>
<section class="account-settings-block" aria-labelledby="emailSettingsTitle" data-email-section hidden>
      <h3 id="emailSettingsTitle">${escapeHtml(t("E-Mail-Adresse für Anmeldung"))}</h3>
      <div data-email-settings></div>
    </section>
<details class="account-settings-action" data-account-action="profile"><summary>${escapeHtml(t("Profil bearbeiten"))}</summary><div class="account-settings-action__body"><section class="account-settings-block" aria-labelledby="usernameSettingsTitle">
      <h3 id="usernameSettingsTitle">${escapeHtml(t("Benutzername ändern"))}</h3>
      <div data-username-settings></div>
    </section><section class="account-settings-block" aria-labelledby="avatarSettingsTitle">
      <h3 id="avatarSettingsTitle">${escapeHtml(t("Dein Profilbild"))}</h3>
      <div data-avatar-upload></div>
    </section></div></details>
<details class="account-settings-action" data-account-action="password"><summary>${escapeHtml(t("Passwort ändern"))}</summary><div class="account-settings-action__body"><section class="account-settings-block">
      <h3>${escapeHtml(t("Passwort ändern"))}</h3>
      ${passwordHint}
      <form id="zilchPasswordForm" class="zilch-settings-form">
        <div data-account-verification></div>
        <label>${escapeHtml(t("Neues Passwort"))}<input id="zilchNewPassword" type="password" autocomplete="new-password" minlength="8" required></label>
        <label>${escapeHtml(t("Neues Passwort wiederholen"))}<input id="zilchConfirmPassword" type="password" autocomplete="new-password" minlength="8" required></label>
        <button class="primary" type="submit">${escapeHtml(t("Passwort ändern"))}</button>
      </form>
      <p id="zilchPasswordMessage" class="zilch-settings-message" role="status"></p>
    </section></div></details></div></details>
    <details class="account-settings-group" data-account-section="play"><summary><h2 class="account-settings-group__heading"><span class="account-settings-group__title">${escapeHtml(t("Sprache & Spiel"))}</span><span class="account-settings-group__description">${escapeHtml(t("Sprache und persönliche Spielbedienung"))}</span></h2></summary><div class="account-settings-group__body"><section class="account-settings-block">
      <h3>${escapeHtml(t("Sprache"))}</h3>
      <p class="zilch-account-settings-card__description">${escapeHtml(t("Die Sprache gilt für alle unsere Spiele auf allen Geräten."))}</p>
      <form id="zilchLanguagePreferencesForm" class="zilch-settings-form">
        <fieldset>
          <legend>${escapeHtml(t("Bevorzugte Sprache"))}</legend>
          <label><input type="radio" name="zilchPreferredLanguage" value="de"${preferredLanguage === "de" ? " checked" : ""}> ${escapeHtml(t("Deutsch"))}</label>
          <label><input type="radio" name="zilchPreferredLanguage" value="en"${preferredLanguage === "en" ? " checked" : ""}> ${escapeHtml(t("Englisch"))}</label>
        </fieldset>
        <button class="primary" type="submit">${escapeHtml(t("Sprache speichern"))}</button>
      </form>
      <p id="zilchLanguagePreferencesMessage" class="zilch-settings-message" role="status"></p>
    </section></div></details>
    <details class="account-settings-group" data-account-section="social"><summary><h2 class="account-settings-group__heading"><span class="account-settings-group__title">${escapeHtml(t("Mitspieler & Hinweise"))}</span><span class="account-settings-group__description">${escapeHtml(t("Chat, Spielerauswahl und Benachrichtigungen"))}</span></h2></summary><div class="account-settings-group__body"><section class="account-settings-block">
      <h3>${escapeHtml(t("Lobby-Chat"))}</h3>
      <p class="zilch-account-settings-card__description">${escapeHtml(t("Diese Einstellung gilt für alle unsere Spiele auf allen Geräten."))}</p>
      <form id="zilchLobbyChatPreferencesForm" class="zilch-settings-form">
        <label><input type="checkbox" name="zilchLobbyChatEnabled"${lobbyChatEnabled ? " checked" : ""}> ${escapeHtml(t("Lobby-Chat aktivieren"))}</label>
        <label><input type="checkbox" name="zilchLobbyChatPopups"${lobbyChatPopups ? " checked" : ""}${lobbyChatEnabled ? "" : " disabled"}> ${escapeHtml(t("Neue Nachrichten im Lobby-Chat oben einblenden"))}</label>
        <button class="primary" type="submit">${escapeHtml(t("Chat-Einstellung speichern"))}</button>
      </form>
      <p id="zilchLobbyChatPreferencesMessage" class="zilch-settings-message" role="status"></p>
    </section>
<section class="account-settings-block" aria-labelledby="allowlistSettingsTitle">
      <h3 id="allowlistSettingsTitle">${escapeHtml(t("Deine Spielerauswahl"))}</h3>
      <div data-allowlist-settings></div>
    </section>
<section class="account-settings-block" aria-labelledby="friendActivitySettingsTitle">
      <h3 id="friendActivitySettingsTitle">${escapeHtml(t("Startmeldungen deiner Spielerauswahl"))}</h3>
      <div data-friend-activity-settings></div>
    </section>
<section id="zilchPushSettingsCard" class="account-settings-block" tabindex="-1">
      <h3>${escapeHtml(t("Push-Benachrichtigungen"))}</h3>
      <p class="zilch-account-settings-card__description">${escapeHtml(t("Verpass keinen freien Platz: Mitspieler-Rufe bringen dich direkt in öffentliche Runden unserer Spiele. Erlaube zuerst Push auf diesem Gerät und wähle danach selbst, welche Hinweise zu dir passen."))}</p>
      <p class="zilch-muted">${escapeHtml(t("Mit „Push auf diesem Gerät zulassen“ fragt dein Gerät als Nächstes nach der Erlaubnis. Danach entscheidest du unten getrennt über Mitspieler-Rufe, tägliche Spielideen und Versionshinweise."))}</p>
      <div class="zilch-settings-form">
        <button id="zilchEnableGameInvitePush" class="primary" type="button">${escapeHtml(t("Push auf diesem Gerät zulassen"))}</button>
        <button id="zilchDisableGameInvitePush" class="secondary" type="button" hidden>${escapeHtml(t("Push-Benachrichtigungen deaktivieren"))}</button>
      </div>
      <p id="zilchGameInvitePushStatus" class="zilch-settings-message" role="status"></p>
      <form id="zilchPushPreferencesForm" class="zilch-settings-form" hidden>
        <label><input type="checkbox" name="gameInvites"> ${escapeHtml(t("Mitspieler-Rufe erhalten (wenn ein Platz frei ist)"))}</label>
        <label><input type="checkbox" name="dailyReminder"> ${escapeHtml(t("Tägliche Spielerinnerung erhalten"))}</label>
        <p class="zilch-muted" data-push-reminder-schedule></p>
        <p class="zilch-muted">${escapeHtml(t("Sind mehrere Spiele für Push angemeldet, wechseln sich die Erinnerungen ab. Der Klick auf eine Erinnerung öffnet die passende Lobby."))}</p>
        <label><input type="checkbox" name="releaseNotifications"> ${escapeHtml(t("Versionshinweise erhalten"))}</label>
        <label data-admin-help-push-setting hidden><input type="checkbox" name="adminHelp"> ${escapeHtml(t("Hilferufe von Spielern erhalten (Admins)"))}</label>
        <p class="zilch-muted">${escapeHtml(t("Nach einem erfolgreichen Update: kurze Hinweise zu neuen Funktionen oder Verbesserungen an der Stabilität. Ein Klick öffnet die passende Lobby. Deine Spielaktivität und die Spielerauswahl gelten nur für die anderen Push-Arten."))}</p>
        <button class="primary" type="submit">${escapeHtml(t("Push-Auswahl speichern"))}</button>
        <p class="zilch-settings-message" data-push-preferences-message role="status"></p>
      </form>
    </section></div></details>
    <details class="account-settings-group" data-account-section="help"><summary><h2 class="account-settings-group__heading"><span class="account-settings-group__title">${escapeHtml(t("Hilfe & Neuigkeiten"))}</span><span class="account-settings-group__description">${escapeHtml(t("Versionshistorie und Unterstützung"))}</span></h2></summary><div class="account-settings-group__body"><section class="account-settings-block" data-game-tour-settings></section><section class="account-settings-block" aria-labelledby="releaseHistoryTitle">
      <h3 id="releaseHistoryTitle">${escapeHtml(t("Neuigkeiten & Versionen"))}</h3>
      <p class="zilch-muted">${escapeHtml(t("Die letzten zehn Releases kannst du jederzeit im Konto nachlesen."))}</p>
      <div data-release-history><p class="zilch-muted">${escapeHtml(t("Neuigkeiten werden geladen …"))}</p></div>
      <details class="release-notes-support">
        <summary>${escapeHtml(t("Hilfe & weitere Details"))}</summary>
        <p>${escapeHtml(t("Du hast einen Fehler entdeckt? Beschreibe auf GitHub kurz, was passiert ist, in welchem Spiel und auf welchem Gerät. Teile keine Passwörter oder privaten Spielraum-Codes. Zum Melden brauchst du ein GitHub-Konto."))}</p>
        <div class="account-settings-links"><a class="button-link ghost" href="/go/github/issues" target="_blank" rel="noopener noreferrer">${escapeHtml(t("Problem auf GitHub melden"))}</a>
        <a class="button-link ghost" href="/go/github/changelog" target="_blank" rel="noopener noreferrer">${escapeHtml(t("Ausführliche Versionshistorie auf GitHub"))}</a></div>
      </details>
    </section></div></details>
  </div>
  <section class="zilch-card zilch-account-session" aria-label="${escapeHtml(`${t("Du spielst als")} ${username}`)}">
    <div><p class="eyebrow">${escapeHtml(t("Du spielst als"))}</p><strong class="zilch-account-session__name">${escapeHtml(username)}</strong>
      <p class="zilch-settings-message" data-zilch-logout-message role="alert" hidden></p></div>
    <button id="zilchAccountLogout" class="small ghost" type="button" data-zilch-logout>${escapeHtml(t("Abmelden"))}</button>
  </section>`;
}

function showZilchAccountTab(name, { updateHash = false, focus = false } = {}) {
  if (accountLifecycle && !accountLifecycle.current()) return;
  const fallback = state.auth?.user?.must_change_password ? "settings" : "statistics";
  const selected = normalizedZilchAccountTab(name, fallback);
  const tabs = [...document.querySelectorAll("[data-zilch-account-tab]")];
  const panels = [...document.querySelectorAll("[data-zilch-account-panel]")];
  if (!tabs.length || !panels.length) return;
  document.documentElement.dataset.accountTabReady = "true";
  state.accountTab = selected;
  tabs.forEach(tab => {
    const active = tab.dataset.zilchAccountTab === selected;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  panels.forEach(panel => { panel.hidden = panel.dataset.zilchAccountPanel !== selected; });
  if (selected === "achievements" && state.achievements) {
    renderAchievementsBody();
    void refreshZilchAccountAchievements();
  }
  if (updateHash && window.location.hash !== `#${selected}`) {
    const url = new URL(window.location.href);
    url.hash = selected;
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
  window.dispatchEvent(new CustomEvent("zdwa:account-tab", { detail: { tab: selected } }));
  if (focus) document.querySelector(`[data-zilch-account-tab="${selected}"]`)?.focus();
}

async function refreshZilchAccountAchievements() {
  if (accountLifecycle && !accountLifecycle.current()) return;
  const requestVersion = ++state.accountAchievementsRequestVersion;
  try {
    const achievements = await fetchZilchAchievements();
    if (requestVersion !== state.accountAchievementsRequestVersion) return;
    state.achievements = achievements;
    renderZilchAccountRank(achievements);
    renderAchievementsBody();
  } catch (_) {
    // Keep the last readable collection when a refresh is temporarily offline.
  }
}

function bindZilchAccountTabs() {
  const tabs = [...document.querySelectorAll("[data-zilch-account-tab]")];
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => showZilchAccountTab(tab.dataset.zilchAccountTab, { updateHash: true, focus: true }));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let next = index;
      if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      showZilchAccountTab(tabs[next].dataset.zilchAccountTab, { updateHash: true, focus: true });
    });
  });
  if (!state.accountHashListenerBound) {
    state.accountHashListenerBound = true;
    window.addEventListener("hashchange", () => {
      if (accountRoute) showZilchAccountTab(window.location.hash, { updateHash: false });
    });
    const refreshVisibleAchievements = () => {
      if (accountRoute && state.accountTab === "achievements" && state.auth?.authenticated) {
        void refreshZilchAccountAchievements();
      }
    };
    // A settings action or a GitHub tab can earn an award after account load.
    // Refresh from the server; merely reading the collection grants nothing.
    window.addEventListener("focus", refreshVisibleAchievements);
    window.addEventListener("zdwa:engagement-recorded", refreshVisibleAchievements);
  }
  showZilchAccountTab(state.accountTab, { updateHash: false });
}

function bindZilchAccountSettings() {
  renderAccountBans(document.querySelector("[data-account-bans]"), state.auth?.user);
  void mountTourSettings(document.querySelector("[data-game-tour-settings]"));
  mountUsernameSettings(document.querySelector("[data-username-settings]"), {
    user: state.auth.user,
    zilch: true,
    onChanged(data) {
      if (accountLifecycle && !accountLifecycle.current()) return;
      state.auth = data;
      const username = data.user.username;
      document.querySelector(".zilch-account-head__identity h1").textContent = username;
      document.querySelector(".zilch-account-session__name").textContent = username;
      document.querySelector(".zilch-account-session").setAttribute("aria-label", `${t("Du spielst als")} ${username}`);
      renderShell();
    },
  });
  void mountEmailSettings(document.querySelector("[data-email-settings]"), { zilch: true });
  void mountPasskeySettings(document.querySelector("[data-passkey-settings]"), { zilch: true });
  const languageForm = document.getElementById("zilchLanguagePreferencesForm");
  const lobbyChatForm = document.getElementById("zilchLobbyChatPreferencesForm");
  const pushEnableButton = document.getElementById("zilchEnableGameInvitePush");
  const pushDisableButton = document.getElementById("zilchDisableGameInvitePush");
  const pushStatus = document.getElementById("zilchGameInvitePushStatus");
  const passwordForm = document.getElementById("zilchPasswordForm");
  const passwordVerification = mountAccountVerification(passwordForm?.querySelector("[data-account-verification]"), { passwordId: "zilchCurrentPassword" });
  if (state.auth?.user?.must_change_password) {
    passwordVerification.focus();
  }
  if (!state.auth?.user?.must_change_password && new URLSearchParams(window.location.search).has("allowlist")) {
    showZilchAccountTab("settings", { updateHash: true });
    const selectionHeading = document.getElementById("allowlistSettingsTitle");
    selectionHeading.tabIndex = -1;
    revealAccountSetting(selectionHeading, { focus: true, scroll: true });
  }
  let focusRequestedPushSettings = !state.auth?.user?.must_change_password && new URLSearchParams(window.location.search).has("push");
  const focusPushSettings = status => {
    if (!focusRequestedPushSettings || (accountLifecycle && !accountLifecycle.current())) return;
    focusRequestedPushSettings = false;
    window.requestAnimationFrame(() => {
      if (accountLifecycle && !accountLifecycle.current()) return;
      showZilchAccountTab("settings", { updateHash: true });
      revealAccountSetting(document.getElementById("zilchPushSettingsCard"), { scroll: true });
      const form = document.getElementById("zilchPushPreferencesForm");
      const target = status?.subscribed ? form?.elements?.gameInvites : pushEnableButton;
      (target?.disabled ? document.getElementById("zilchPushSettingsCard") : target)?.focus?.({ preventScroll: true });
    });
  };
  if (languageForm && !languageForm.dataset.bound) {
    languageForm.dataset.bound = "true";
    languageForm.addEventListener("submit", async event => {
      event.preventDefault();
      const messageSlot = document.getElementById("zilchLanguagePreferencesMessage");
      const selectedLanguage = languageForm.querySelector('input[name="zilchPreferredLanguage"]:checked')?.value;
      if (!messageSlot || !["de", "en"].includes(selectedLanguage)) return;
      const submit = languageForm.querySelector('button[type="submit"]');
      if (submit) submit.disabled = true;
      try {
        const response = await apiFetch("/api/auth/preferences/language", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preferred_language: selectedLanguage }),
        });
        const payload = await response.json().catch(() => ({}));
        if (accountLifecycle && !accountLifecycle.current()) return;
        if (!response.ok) {
          messageSlot.textContent = t(authError(payload.detail));
          return;
        }
        if (state.auth?.user) {
          state.auth.user.preferences = {
            ...(state.auth.user.preferences || {}),
            preferred_language: selectedLanguage,
          };
        }
        messageSlot.textContent = t("Sprache gespeichert.");
        if (selectedLanguage !== window.ZDWA_I18N?.getLanguage?.()) {
          await window.ZDWA_I18N?.setLanguage?.(selectedLanguage, { persist: false, reload: true });
        }
      } catch (_) {
        messageSlot.textContent = t("Einstellungen konnten nicht gespeichert werden.");
      } finally {
        if (submit && document.contains(submit)) submit.disabled = false;
      }
    });
  }
  if (lobbyChatForm && !lobbyChatForm.dataset.bound) {
    lobbyChatForm.dataset.bound = "true";
    const enabledCheckbox = lobbyChatForm.querySelector('input[name="zilchLobbyChatEnabled"]');
    const popupsCheckbox = lobbyChatForm.querySelector('input[name="zilchLobbyChatPopups"]');
    if (!(enabledCheckbox instanceof HTMLInputElement) || !(popupsCheckbox instanceof HTMLInputElement)) return;
    const syncPopupAvailability = () => { popupsCheckbox.disabled = !enabledCheckbox.checked; };
    enabledCheckbox.addEventListener("change", syncPopupAvailability);
    syncPopupAvailability();
    lobbyChatForm.addEventListener("submit", async event => {
      event.preventDefault();
      const messageSlot = document.getElementById("zilchLobbyChatPreferencesMessage");
      const submit = lobbyChatForm.querySelector('button[type="submit"]');
      if (!messageSlot) return;
      if (submit) submit.disabled = true;
      try {
        const response = await apiFetch("/api/auth/preferences/lobby-chat", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            lobby_chat_enabled: enabledCheckbox.checked,
            lobby_chat_popups: popupsCheckbox.checked,
          }),
        });
        const payload = await response.json().catch(() => ({}));
        if (accountLifecycle && !accountLifecycle.current()) return;
        if (!response.ok) {
          messageSlot.textContent = t(authError(payload.detail));
          return;
        }
        if (state.auth?.user) {
          state.auth.user.preferences = {
            ...(state.auth.user.preferences || {}),
            lobby_chat_enabled: enabledCheckbox.checked,
            lobby_chat_popups: popupsCheckbox.checked,
          };
        }
        messageSlot.textContent = t("Lobby-Chat-Einstellung gespeichert.");
      } catch (_) {
        messageSlot.textContent = t("Einstellungen konnten nicht gespeichert werden.");
      } finally {
        if (submit && document.contains(submit)) submit.disabled = false;
      }
    });
  }
  if (
    pushEnableButton instanceof HTMLButtonElement
    && pushDisableButton instanceof HTMLButtonElement
    && pushStatus instanceof HTMLElement
    && !pushStatus.dataset.bound
  ) {
    pushStatus.dataset.bound = "true";
    const refreshPushSettings = async () => {
      let latestStatus = null;
      try {
        const status = await getGameInvitePushStatus();
        if (accountLifecycle && !accountLifecycle.current()) return;
        latestStatus = status;
        const enabled = status.enabled === true;
        syncPushPreferences(document.getElementById("zilchPushPreferencesForm"), status);
        pushDisableButton.hidden = !status.subscribed;
        pushDisableButton.disabled = false;
        pushEnableButton.hidden = false;
        pushEnableButton.textContent = t(status.subscribed || enabled
          ? "Dieses Gerät für Push anmelden"
          : "Push auf diesem Gerät zulassen");
        if (state.auth?.user) {
          state.auth.user.preferences = {
            ...(state.auth.user.preferences || {}),
            game_invite_push_enabled: status.game_invites_enabled ?? status.enabled === true,
            daily_reminder_push_enabled: status.daily_reminder_enabled === true,
          };
        }
        if (!status.available) {
          pushEnableButton.disabled = true;
          pushStatus.textContent = t("Push-Benachrichtigungen sind momentan noch nicht eingerichtet.");
          return;
        }
        if (!status.browser_supported) {
          pushEnableButton.disabled = true;
          pushStatus.textContent = t("Dieser Browser unterstützt keine Push-Benachrichtigungen.");
          return;
        }
        if (status.permission === "denied") {
          pushEnableButton.disabled = true;
          pushStatus.textContent = t("Die Push-Berechtigung wurde nicht erteilt. Du kannst sie in den Browser- oder Geräteeinstellungen wieder zulassen.");
          return;
        }
        pushEnableButton.disabled = false;
        pushStatus.textContent = t(devicePushStatusMessage(status));
      } catch (error) {
        pushEnableButton.disabled = true;
        pushDisableButton.hidden = true;
        pushStatus.textContent = webPushErrorMessage(error);
      } finally {
        focusPushSettings(latestStatus);
      }
    };
    const changePushSetting = async (action, button) => {
      button.disabled = true;
      pushStatus.textContent = t("Push-Einstellung wird gespeichert …");
      try {
        await action();
        await refreshPushSettings();
      } catch (error) {
        pushStatus.textContent = webPushErrorMessage(error);
        button.disabled = false;
      }
    };
    pushEnableButton.addEventListener("click", () => { void changePushSetting(enableGameInvitePush, pushEnableButton); });
    pushDisableButton.addEventListener("click", () => { void changePushSetting(disableGameInvitePush, pushDisableButton); });
    bindPushPreferences(document.getElementById("zilchPushPreferencesForm"), refreshPushSettings);
    mountAllowlistSettings(document.querySelector("[data-allowlist-settings]"), { context: "zilch" });
    mountAvatarUpload(document.querySelector("[data-avatar-upload]"));
    mountFriendActivitySettings(document.querySelector("[data-friend-activity-settings]"));
    void refreshPushSettings();
  }
  if (passwordForm && !passwordForm.dataset.bound) {
    passwordForm.dataset.bound = "true";
    passwordForm.addEventListener("submit", async event => {
      event.preventDefault();
      const messageSlot = document.getElementById("zilchPasswordMessage");
      const newPassword = document.getElementById("zilchNewPassword")?.value || "";
      const confirmation = document.getElementById("zilchConfirmPassword")?.value || "";
      if (!messageSlot) return;
      if (newPassword !== confirmation) {
        messageSlot.textContent = t("Die neuen Passwörter stimmen nicht überein.");
        return;
      }
      const submit = passwordForm.querySelector('button[type="submit"]');
      if (submit?.disabled) return;
      if (submit) submit.disabled = true;
      try {
        const proof = await passwordVerification.proof("change_password");
        const response = await apiFetch("/api/auth/change-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...proof, new_password: newPassword }),
        });
        const payload = await response.json().catch(() => ({}));
        if (accountLifecycle && !accountLifecycle.current()) return;
        if (!response.ok) {
          messageSlot.textContent = t(authError(payload.detail));
          return;
        }
        passwordVerification.clear();
        messageSlot.textContent = t("Passwort geändert. Bitte erneut anmelden.");
        window.setTimeout(() => {
          if (!accountLifecycle || accountLifecycle.current()) window.location.replace(zilchPath("/anmelden"));
        }, 1_200);
      } catch (error) {
        messageSlot.textContent = t(error instanceof TypeError ? "Einstellungen konnten nicht gespeichert werden." : error.message);
      } finally {
        if (submit && document.contains(submit)) submit.disabled = false;
      }
    });
  }
}

async function renderAccount() {
  if (!content || (accountLifecycle && !accountLifecycle.current())) return;
  const username = state.auth?.user?.username || t("Spieler");
  // A required password change is the first task, even when an older link
  // requested another tab. The account tabs remain available afterwards.
  state.accountTab = state.auth?.user?.must_change_password
    ? "settings" : normalizedZilchAccountTab(window.location.hash);
  content.innerHTML = `<section class="zilch-game-head zilch-account-head">
      ${state.auth?.user?.can_view_analytics ? `<a class="button-link small ghost" href="/admin/dashboard">${escapeHtml(t("Mission Control"))}</a>` : ""}
      <div><p class="eyebrow">${escapeHtml(t("Mein Zilch-Konto"))}</p><div class="zilch-account-head__identity">${avatarMarkup(state.auth?.user, { size: "large" })}<h1>${escapeHtml(username)}</h1><span id="zilchAccountRank" class="zilch-account-head__rank" aria-live="polite"></span>${adminProfileMarkup(state.auth?.user)}</div><p>${escapeHtml(t("Hier warten deine privaten Zilch-Zahlen und Awards."))}</p></div>
    </section>
    <div data-account-bans role="note" hidden></div>
    ${zilchAccountTabsMarkup()}
    <div data-account-merge-notice hidden></div>
    <section id="zilchAccountPanel-statistics" class="zilch-account-panel" data-zilch-account-panel="statistics" role="tabpanel" aria-labelledby="zilchAccountTab-statistics"${state.accountTab === "statistics" ? "" : " hidden"}>${zilchAccountStatisticsLoadingMarkup()}</section>
    <section id="zilchAccountPanel-achievements" class="zilch-account-panel" data-zilch-account-panel="achievements" role="tabpanel" aria-labelledby="zilchAccountTab-achievements"${state.accountTab === "achievements" ? "" : " hidden"}>${zilchAccountAchievementsLoadingMarkup()}</section>
    <section id="zilchAccountPanel-settings" class="zilch-account-panel" data-zilch-account-panel="settings" role="tabpanel" aria-labelledby="zilchAccountTab-settings"${state.accountTab === "settings" ? "" : " hidden"}>${zilchAccountSettingsMarkup(username)}</section>`;
  bindZilchAccountTabs();
  bindZilchAccountSettings();
  mountAccountMergeNotice(content.querySelector('[data-account-merge-notice]'), { userId: state.auth.user.id,
    isCurrent: () => !accountLifecycle || accountLifecycle.current() });
  const achievementRequestVersion = ++state.accountAchievementsRequestVersion;
  const [statisticsResult, achievementsResult] = await Promise.allSettled([
    fetchZilchStatistics(),
    Promise.all([fetchZilchAchievements(), fetchZilchAchievementRanks().catch(() => null)]),
  ]);
  if (accountLifecycle && !accountLifecycle.current()) return;
  if (statisticsResult.status === "fulfilled") {
    state.statistics = statisticsResult.value;
    renderStatisticsBody();
  } else {
    const slot = document.getElementById("zilchStatisticsBody");
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Statistiken nicht verfügbar"))}</h2><p>${escapeHtml(t("Bitte versuche es später erneut oder kehre zur Zilch-Lobby zurück."))}</p>${zilchNavigationButton(zilchPath("/"), t("Zur Zilch-Lobby"))}</section>`;
  }
  if (achievementsResult.status === "fulfilled") {
    const [achievements, rankLegend] = achievementsResult.value;
    if (achievementRequestVersion === state.accountAchievementsRequestVersion || !state.achievements) {
      state.achievements = achievements;
    }
    state.achievementRankLegend = rankLegend;
    renderZilchAccountRank(state.achievements);
    renderAchievementsBody();
  } else {
    const slot = document.getElementById("zilchAchievementsBody");
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Awards nicht verfügbar"))}</h2><p>${escapeHtml(t("Bitte versuche es später erneut oder kehre zur Zilch-Lobby zurück."))}</p></section>`;
  }
}

async function fetchZilchPlayerAchievements(username) {
  const response = await fetch(`/api/zilch/players/${encodeURIComponent(username)}/achievements`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return achievementProjection(await response.json());
}

async function renderPlayerAchievements() {
  if (!content || !playerAchievementsUsername) return;
  const requestedName = String(playerAchievementsUsername || "").trim();
  content.innerHTML = `<section class="zilch-game-head zilch-achievements-head">
      <div><p class="eyebrow">${escapeHtml(t("Zilch-Sammlung"))}</p><h1>${escapeHtml(t("Zilch-Awards eines Spielers"))}</h1><p>${escapeHtml(t("Hier dreht sich alles um Zilch-Awards, Zilch-Punkte und Zilch-Ränge. ZDWA bleibt ein eigener Tisch."))}</p></div>
      ${zilchNavigationButton(zilchPath("/konto#achievements"), t("Meine Zilch-Awards"))}
    </section>
    <div id="zilchPlayerAchievementsBody"><section class="zilch-card zilch-loading-card" role="status"><p>${escapeHtml(t("Zilch-Awards werden geladen …"))}</p></section></div>`;
  try {
    const [playerAchievements, rankLegend] = await Promise.all([
      fetchZilchPlayerAchievements(requestedName),
      fetchZilchAchievementRanks().catch(() => null),
    ]);
    state.playerAchievements = playerAchievements;
    state.achievementRankLegend = rankLegend;
    const slot = document.getElementById("zilchPlayerAchievementsBody");
    const displayName = String(state.playerAchievements.player?.username || state.playerAchievements.player?.display_name || requestedName);
    document.title = `${displayName} – ${t("Zilch-Awards")}`;
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-achievement-profile" aria-labelledby="zilchAchievementProfileTitle"><p class="eyebrow">${escapeHtml(t("Zilch-Sammlung"))}</p><div class="avatar-profile-heading">${avatarMarkup(state.playerAchievements.player, { size: "large" })}<h2 id="zilchAchievementProfileTitle">${escapeHtml(displayName)}</h2>${adminProfileMarkup(state.playerAchievements.player)}</div><div id="zilchProfileAllowlist"></div></section>${achievementRankSummaryMarkup(state.playerAchievements)}${abandonmentStatisticsMarkup(state.playerAchievements.abandonment_statistics)}${achievementRankLegendMarkup(state.playerAchievements, state.achievementRankLegend)}${achievementsCatalogMarkup(state.playerAchievements)}`;
    mountProfileAllowlist(document.getElementById("zilchProfileAllowlist"), { userId: state.playerAchievements.player?.id, context: "zilch" });
  } catch (_) {
    const slot = document.getElementById("zilchPlayerAchievementsBody");
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Awards nicht verfügbar"))}</h2><p>${escapeHtml(t("Dieser Zilch-Spieler konnte nicht gefunden werden."))}</p>${zilchNavigationButton(zilchPath("/konto#achievements"), t("Meine Zilch-Awards"))}</section>`;
  }
}

// Statistics and ranking values are intentionally rendered as a projection of
// the account-scoped API response. The browser never combines results, derives a
// win rate, or rebuilds a ranking tuple: all of that stays in the typed Zilch
// statistics service.
function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function statisticValue(sources, keys) {
  const lookup = Array.isArray(sources) ? sources : [sources];
  for (const source of lookup) {
    const object = plainObject(source);
    for (const key of keys) {
      const value = object[key];
      if (value !== null && value !== undefined && value !== "") return value;
    }
  }
  return null;
}

function statisticSources(value) {
  const source = plainObject(value);
  return [source, plainObject(source.metrics), plainObject(source.values), plainObject(source.summary)];
}

function statisticEntry(label, source, keys, format = "number") {
  const value = statisticValue(statisticSources(source), keys);
  if (value === null) return null;
  return { label, value, format };
}

function matchRecordStatisticEntry(source) {
  const wins = statisticValue(statisticSources(source), ["wins"]);
  const losses = statisticValue(statisticSources(source), ["losses"]);
  const ties = statisticValue(statisticSources(source), ["ties", "draws"]);
  if ([wins, losses, ties].every(value => value === null)) return null;
  return {
    label: t("Bilanz (S–N–U)"),
    value: [wins, losses, ties].map(value => number(value ?? 0)).join("–"),
    format: "text",
  };
}

function formattedPercentage(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value || t("Nicht verfügbar"));
  const percent = Math.abs(numeric) <= 1 ? numeric : numeric / 100;
  return new Intl.NumberFormat(window.ZDWA_I18N?.locale?.() || "de-CH", {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(percent);
}

function formattedStatistic(value, format = "number") {
  if (value === null || value === undefined || value === "") return t("Nicht verfügbar");
  if (format === "duration") return formattedDuration(value);
  if (format === "datetime") return formattedDateTime(value);
  if (format === "percentage") return formattedPercentage(value);
  if (format === "achievement-rank") {
    const rank = plainObject(value);
    const stars = Math.max(0, Math.min(6, Math.trunc(Number(rank.stars) || 0)));
    const title = localizedAchievementValue(rank.title_key || rank.title || rank.name, "Zilch-Rang");
    return `${stars ? `${"★".repeat(stars)} ` : ""}${title}`;
  }
  if (format === "text") return String(value);
  return number(value);
}

function statisticsProjection(payload) {
  const outer = plainObject(payload);
  return plainObject(outer.statistics && typeof outer.statistics === "object" ? outer.statistics : outer);
}

async function fetchZilchStatistics() {
  const response = await fetch("/api/zilch/statistics", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return statisticsProjection(await response.json());
}

function statisticsScope(statistics, key) {
  const source = plainObject(statistics);
  if (key === "overview") return plainObject(source.overview);
  if (key === "multiplayer") return plainObject(source.multiplayer);
  if (key === "cpu") return plainObject(source.cpu);
  if (key === "solo") return plainObject(source.solo);
  return {};
}

function modeLabel(mode) {
  if (mode === "multiplayer") return t("Zwei Spieler");
  if (mode === "cpu") return t("Gegen den Würfelwirt");
  if (mode === "solo") return t("Solo");
  return t("Übersicht");
}

function statisticsTabMarkup() {
  const tabs = ["overview", "multiplayer", "cpu", "solo"];
  return `<div class="zilch-stats-tabs" role="tablist" aria-label="${escapeHtml(t("Statistikbereich auswählen"))}">
    ${tabs.map(mode => `<button id="zilchStatsTab-${mode}" type="button" class="zilch-stats-tab${state.statisticsMode === mode ? " is-active" : ""}" role="tab" data-zilch-stats-mode="${mode}" aria-selected="${String(state.statisticsMode === mode)}" aria-controls="zilchStatisticsPanel" tabindex="${state.statisticsMode === mode ? "0" : "-1"}">${escapeHtml(modeLabel(mode))}</button>`).join("")}
  </div>`;
}

function metricsMarkup(entries) {
  const present = entries.filter(Boolean);
  if (!present.length) return `<p class="zilch-muted">${escapeHtml(t("Keine vergleichbaren Daten verfügbar."))}</p>`;
  return `<dl class="zilch-stat-metrics">${present.map(entry => `<div><dt>${escapeHtml(entry.label)}</dt><dd>${escapeHtml(formattedStatistic(entry.value, entry.format))}</dd></div>`).join("")}</dl>`;
}

function statisticsSection({ eyebrow, title, description, entries, extra = "", className = "" }) {
  return `<section class="zilch-card zilch-statistics-card${className ? ` ${className}` : ""}">
    <p class="eyebrow">${escapeHtml(eyebrow)}</p>
    <h2>${escapeHtml(title)}</h2>
    ${description ? `<p class="zilch-statistics-card__description">${escapeHtml(description)}</p>` : ""}
    ${metricsMarkup(entries)}
    ${extra}
  </section>`;
}

function hasStatisticRecords(source, keys = ["games", "runs", "completed_records"]) {
  const value = statisticValue(statisticSources(source), keys);
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

function statisticsEmptyMarkup(title, description) {
  return `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p></section>`;
}

function gamesByModeMarkup(source) {
  const modes = plainObject(statisticValue(statisticSources(source), ["games_by_mode", "completed_by_mode", "modes"]));
  const entries = ["multiplayer", "cpu", "solo"].map(mode => {
    const value = statisticValue([modes], [mode]);
    return value === null ? null : { label: modeLabel(mode), value };
  }).filter(Boolean);
  if (!entries.length) return "";
  return `<section class="zilch-card zilch-statistics-card zilch-statistics-card--compact zilch-statistics-card--by-mode"><p class="eyebrow">${escapeHtml(t("Nach Spielart"))}</p><h2>${escapeHtml(t("Partien nach Spielart"))}</h2>${metricsMarkup(entries)}</section>`;
}

function favoriteOpponentsMarkup(statistics) {
  const opponents = Array.isArray(statistics.favorite_opponents) ? statistics.favorite_opponents : [];
  const rows = opponents.map(opponent => `<li class="zilch-opponent-row">
    <strong translate="no">${escapeHtml(opponent.username)}</strong>
    <dl><div><dt>${escapeHtml(t("Siege"))}</dt><dd>${escapeHtml(number(opponent.wins))}</dd></div><div><dt>${escapeHtml(t("Niederlagen"))}</dt><dd>${escapeHtml(number(opponent.losses))}</dd></div><div><dt>${escapeHtml(t("Unentschieden"))}</dt><dd>${escapeHtml(number(opponent.ties))}</dd></div></dl>
  </li>`).join("");
  return `<section class="zilch-card zilch-favorite-opponents" aria-labelledby="zilchFavoriteOpponentsTitle">
    <h2 id="zilchFavoriteOpponentsTitle">${escapeHtml(t("Deine Lieblingsgegner"))}</h2>
    <p>${escapeHtml(t("Hier erscheinen Spieler nach mehr als 10 abgeschlossenen Duellen gegeneinander."))}</p>
    ${rows ? `<ul>${rows}</ul>` : `<p>${escapeHtml(t("Noch keine Lieblingsgegner. Spiel öfter gegen dieselbe Person, um eure Bilanz zu sehen."))}</p>`}
  </section>`;
}

function renderOverviewStatistics(statistics) {
  const overview = statisticsScope(statistics, "overview");
  if (!hasStatisticRecords(overview, ["completed_records", "completed_games_and_runs", "completed", "games"])) {
    return `${statisticsEmptyMarkup(t("Noch keine Zilch-Partien"), t("Schließe eine Zilch-Partie ab, damit hier deine getrennten Werte erscheinen."))}${favoriteOpponentsMarkup(statistics)}`;
  }
  const entries = [
    statisticEntry(t("Abgeschlossene Partien und Läufe"), overview, ["completed_records", "completed_games_and_runs", "completed", "completed_count", "games"]),
  ];
  return `${statisticsSection({
    eyebrow: t("Übersicht"),
    title: t("Deine Zilch-Statistiken"),
    description: t("Hier zählt, was du in deinen abgeschlossenen Zilch-Partien erspielt hast."),
    entries,
    className: "zilch-statistics-card--overview",
  })}${gamesByModeMarkup(overview)}${favoriteOpponentsMarkup(statistics)}`;
}

function renderMultiplayerStatistics(statistics) {
  const multiplayer = statisticsScope(statistics, "multiplayer");
  if (!hasStatisticRecords(multiplayer, ["games", "completed_games"])) {
    return statisticsEmptyMarkup(t("Noch keine Duelle am Tisch"), t("Spiel ein Duell am Tisch, damit hier deine Bilanz erscheint."));
  }
  return statisticsSection({
    eyebrow: t("Zwei Spieler"),
    title: t("Duell am Tisch"),
    description: t("Solo-Läufe und Partien gegen den Würfelwirt zählen hier nicht mit."),
    entries: [
      statisticEntry(t("Spiele"), multiplayer, ["games", "completed_games"]),
      matchRecordStatisticEntry(multiplayer),
      statisticEntry(t("Siegquote"), multiplayer, ["win_rate", "win_percentage"], "percentage"),
      statisticEntry(t("Höchste Endpunktzahl"), multiplayer, ["highest_final_score", "best_final_score"]),
    ],
  });
}

function cpuStrategyLabel(strategy) {
  return strategyLabel(strategy) || t("Alle Spielweisen");
}

function cpuStrategyTabsMarkup(cpu) {
  const byStrategy = plainObject(cpu.by_strategy);
  const available = ["all", "conservative", "normal", "aggressive"].filter(strategy => (
    strategy === "all" || Object.prototype.hasOwnProperty.call(byStrategy, strategy)
  ));
  return `<div class="zilch-stat-subtabs" role="tablist" aria-label="${escapeHtml(t("Spielweise des Würfelwirts wählen"))}">
    ${available.map(strategy => `<button type="button" class="zilch-stat-subtab${state.statisticsCpuStrategy === strategy ? " is-active" : ""}" role="tab" data-zilch-stats-cpu-strategy="${strategy}" aria-selected="${String(state.statisticsCpuStrategy === strategy)}" aria-controls="zilchStatisticsPanel" tabindex="${state.statisticsCpuStrategy === strategy ? "0" : "-1"}">${escapeHtml(cpuStrategyLabel(strategy))}</button>`).join("")}
  </div>`;
}

function renderCpuStatistics(statistics) {
  const cpu = statisticsScope(statistics, "cpu");
  const byStrategy = plainObject(cpu.by_strategy);
  const selected = state.statisticsCpuStrategy;
  const scope = selected === "all" ? plainObject(cpu.overall || cpu) : plainObject(byStrategy[selected]);
  const noGames = !hasStatisticRecords(scope, ["games", "completed_games"]);
  if (noGames) {
    return `${cpuStrategyTabsMarkup(cpu)}${statisticsEmptyMarkup(
      selected === "all" ? t("Noch keine Partien gegen den Würfelwirt") : t("Noch keine Partien gegen diese Spielweise"),
      t("Eröffne eine Partie gegen den Würfelwirt, damit hier deine Bilanz erscheint."),
    )}`;
  }
  return `${cpuStrategyTabsMarkup(cpu)}${statisticsSection({
    eyebrow: t("Gegen den Würfelwirt"),
    title: selected === "all" ? t("Alle Partien gegen den Würfelwirt") : `${t("Spielweise des Würfelwirts")}: ${cpuStrategyLabel(selected)}`,
    description: t("Der Würfelwirt spielt ausser Konkurrenz. Jede Spielweise hat ihre eigene Bilanz."),
    entries: [
      statisticEntry(t("Spiele"), scope, ["games", "completed_games"]),
      matchRecordStatisticEntry(scope),
      statisticEntry(t("Siegquote"), scope, ["win_rate", "win_percentage"], "percentage"),
      statisticEntry(t("Höchste Endpunktzahl"), scope, ["highest_final_score", "best_final_score"]),
    ],
  })}`;
}

function personalBestMarkup(solo) {
  const best = plainObject(statisticValue(statisticSources(solo), ["personal_best", "best_run"]));
  if (!Object.keys(best).length) return "";
  const entries = [
    statisticEntry(t("Züge"), best, ["turns", "turn_count"]),
    statisticEntry(t("Würfe"), best, ["rolls", "roll_count"]),
    statisticEntry(t("Zilch-Runden"), best, ["zilchs", "zilch_count"]),
  ];
  return statisticsSection({
    eyebrow: t("Persönliche Bestleistung"),
    title: t("10’000-Punkte-Sprint"),
    description: t("Vergleichbar sind Solo-Sprints mit demselben Ziel."),
    entries,
  });
}

function renderSoloStatistics(statistics) {
  const solo = statisticsScope(statistics, "solo");
  if (!hasStatisticRecords(solo, ["runs", "saved_runs", "started_runs"])) {
    return statisticsEmptyMarkup(t("Noch keine gewerteten Solo-Läufe"), t("Starte einen Solo-Sprint, damit Fortschritt und Bestleistung hier erscheinen."));
  }
  return `${statisticsSection({
    eyebrow: t("Solo"),
    title: t("Solo-Sprint"),
    description: t("Aufgegebene Läufe bleiben in deiner Historie, sind aber nicht für die Bestenliste qualifiziert."),
    entries: [
      statisticEntry(t("Gewertete Läufe"), solo, ["saved_runs", "runs", "started_runs"]),
      statisticEntry(t("Abgeschlossen"), solo, ["completed", "completed_runs"]),
    ],
  })}${personalBestMarkup(solo)}`;
}

function statisticsContentMarkup(statistics) {
  if (state.statisticsMode === "multiplayer") return renderMultiplayerStatistics(statistics);
  if (state.statisticsMode === "cpu") return renderCpuStatistics(statistics);
  if (state.statisticsMode === "solo") return renderSoloStatistics(statistics);
  return renderOverviewStatistics(statistics);
}

function bindStatisticsTabs() {
  const tabs = [...document.querySelectorAll("[data-zilch-stats-mode]")];
  const activate = (button, { focus = false } = {}) => {
    state.statisticsMode = String(button?.dataset?.zilchStatsMode || "overview");
    renderStatisticsBody();
    if (focus) document.querySelector(`[data-zilch-stats-mode="${state.statisticsMode}"]`)?.focus();
  };
  tabs.forEach((button, index) => {
    button.addEventListener("click", () => activate(button, { focus: true }));
    button.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let target = index;
      if (event.key === "ArrowLeft") target = (index - 1 + tabs.length) % tabs.length;
      if (event.key === "ArrowRight") target = (index + 1) % tabs.length;
      if (event.key === "Home") target = 0;
      if (event.key === "End") target = tabs.length - 1;
      activate(tabs[target], { focus: true });
    });
  });
  const cpuTabs = [...document.querySelectorAll("[data-zilch-stats-cpu-strategy]")];
  const activateCpu = (button, { focus = false } = {}) => {
    state.statisticsCpuStrategy = String(button?.dataset?.zilchStatsCpuStrategy || "all");
    renderStatisticsBody();
    if (focus) document.querySelector(`[data-zilch-stats-cpu-strategy="${state.statisticsCpuStrategy}"]`)?.focus();
  };
  cpuTabs.forEach((button, index) => {
    button.addEventListener("click", () => activateCpu(button, { focus: true }));
    button.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let target = index;
      if (event.key === "ArrowLeft") target = (index - 1 + cpuTabs.length) % cpuTabs.length;
      if (event.key === "ArrowRight") target = (index + 1) % cpuTabs.length;
      if (event.key === "Home") target = 0;
      if (event.key === "End") target = cpuTabs.length - 1;
      activateCpu(cpuTabs[target], { focus: true });
    });
  });
}

function renderStatisticsBody() {
  const slot = document.getElementById("zilchStatisticsBody");
  if (!slot) return;
  slot.innerHTML = `${statisticsTabMarkup()}<div id="zilchStatisticsPanel" class="zilch-statistics-panel" role="tabpanel" aria-live="polite" aria-labelledby="zilchStatsTab-${escapeHtml(state.statisticsMode)}">${statisticsContentMarkup(state.statistics || {})}</div>`;
  bindStatisticsTabs();
}

async function renderStatistics() {
  if (!content) return;
  content.innerHTML = `<section class="zilch-game-head zilch-statistics-head">
      <div><p class="eyebrow">${escapeHtml(t("Deine Bilanz"))}</p><h1>${escapeHtml(t("Zilch-Statistiken"))}</h1><p>${escapeHtml(t("Hier siehst du, was du in abgeschlossenen Zilch-Partien erspielt hast. ZDWA bleibt ein eigener Tisch."))}</p></div>
      ${zilchNavigationButton(zilchPath("/bestenlisten"), t("Zu den Bestenlisten"))}
    </section>
    <div id="zilchStatisticsBody" aria-live="polite">${statisticsTabMarkup()}<section class="zilch-card zilch-loading-card"><p>${escapeHtml(t("Zilch-Statistiken werden geladen …"))}</p></section></div>`;
  try {
    const statistics = await fetchZilchStatistics();
    if (accountLifecycle && !accountLifecycle.current()) return;
    state.statistics = statistics;
    renderStatisticsBody();
  } catch (_) {
    if (accountLifecycle && !accountLifecycle.current()) return;
    const slot = document.getElementById("zilchStatisticsBody");
    if (slot) slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Statistiken nicht verfügbar"))}</h2><p>${escapeHtml(t("Bitte versuche es später erneut oder kehre zur Zilch-Lobby zurück."))}</p>${zilchNavigationButton(zilchPath("/"), t("Zur Zilch-Lobby"))}</section>`;
  }
}

function normalizedLeaderboardCategory(value) {
  const category = String(value || "").toLowerCase();
  return ZILCH_LEADERBOARD_CATEGORIES.has(category) ? category : "solo_sprint";
}

function leaderboardCategoryLabel(category) {
  if (category === "multiplayer_wins") return t("Zwei Spieler · Siege");
  if (category === "cpu_wins") return t("Würfelwirt · Siege");
  if (category === "achievement_points") return t("Zilch-Punkte");
  return t("Solo-Sprint");
}

function leaderboardCategoryDetail(category) {
  if (category === "multiplayer_wins") return t("Die meisten Siege im Duell am Tisch.");
  if (category === "cpu_wins") return t("Die meisten Siege gegen den Würfelwirt.");
  if (category === "achievement_points") return t("Die meisten gesammelten Zilch-Punkte.");
  return t("10’000 Punkte in möglichst wenigen Zügen.");
}

function leaderboardSortingDescription(category) {
  if (category === "multiplayer_wins") return t("Reihenfolge: zuerst Siege, dann weniger Niederlagen, mehr Gleichstände, höhere Endpunktzahl und die beste Runde. Bei Gleichstand teilt ihr euch den Platz.");
  if (category === "cpu_wins") return t("Reihenfolge: zuerst Siege gegen die gewählte Spielweise, dann weniger Niederlagen, mehr Gleichstände, höhere Endpunktzahl und die beste Runde. Bei Gleichstand teilt ihr euch den Platz.");
  if (category === "achievement_points") return t("Reihenfolge: die meisten Zilch-Punkte zuerst. Bei Gleichstand teilt ihr euch den Platz.");
  return t("Reihenfolge: weniger Züge, weniger Würfe, weniger Zilchs, kürzere aktive Zeit – danach zählt der frühere Abschluss.");
}

function leaderboardProjection(payload) {
  const outer = plainObject(payload);
  return plainObject(outer.leaderboard && typeof outer.leaderboard === "object" ? outer.leaderboard : outer);
}

async function fetchZilchLeaderboard() {
  const params = new URLSearchParams({
    category: state.leaderboardCategory,
    limit: String(ZILCH_LEADERBOARD_LIMIT),
    offset: "0",
  });
  if (state.leaderboardCategory === "cpu_wins") params.set("strategy", state.leaderboardStrategy);
  const response = await fetch(`/api/zilch/leaderboards?${params.toString()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return leaderboardProjection(await response.json());
}

function leaderboardEntrySources(entry) {
  const source = plainObject(entry);
  return [source, plainObject(source.values), plainObject(source.tie_breaks), plainObject(source.metrics)];
}

function leaderboardEntryValue(entry, keys) {
  return statisticValue(leaderboardEntrySources(entry), keys);
}

function leaderboardColumns(category) {
  if (category === "achievement_points") {
    return [
      { key: "points", label: t("Zilch-Punkte"), aliases: ["achievement_points", "points", "primary_value"] },
      { key: "achievement-rank", label: t("Zilch-Rang"), aliases: ["zilch_achievement_rank", "achievement_rank"], format: "achievement-rank" },
      { key: "games", label: t("Spiele"), aliases: ["games"] },
    ];
  }
  if (category === "solo_sprint") {
    return [
      { key: "turns", label: t("Züge"), aliases: ["turns", "turn_count"] },
      { key: "rolls", label: t("Würfe"), aliases: ["rolls", "roll_count"] },
      { key: "zilchs", label: t("Zilch-Runden"), aliases: ["zilchs", "zilch_count"] },
      { key: "duration", label: t("Aktive Dauer"), aliases: ["active_duration_seconds", "active_duration"], format: "duration" },
      { key: "finished", label: t("Abgeschlossen am"), aliases: ["finished_at"], format: "datetime" },
    ];
  }
  if (category === "multiplayer_wins") {
    return [
      { key: "wins", label: t("Siege"), aliases: ["wins", "primary_value"] },
      { key: "games", label: t("Spiele"), aliases: ["games"] },
      { key: "losses", label: t("Niederlagen"), aliases: ["losses"] },
      { key: "ties", label: t("Gleichstände"), aliases: ["ties", "draws"] },
      { key: "rate", label: t("Siegquote"), aliases: ["win_rate", "win_percentage"], format: "percentage" },
      { key: "best", label: t("Beste Endpunktzahl"), aliases: ["best_final_score", "highest_final_score", "best_score"] },
      { key: "highest", label: t("Höchste gesicherte Runde"), aliases: ["highest_banked_round", "highest_round"] },
    ];
  }
  return [
    { key: "wins", label: t("Siege"), aliases: ["wins", "primary_value"] },
    { key: "games", label: t("Spiele"), aliases: ["games"] },
    { key: "losses", label: t("Niederlagen"), aliases: ["losses"] },
    { key: "ties", label: t("Gleichstände"), aliases: ["ties", "draws"] },
    { key: "rate", label: t("Siegquote"), aliases: ["win_rate", "win_percentage"], format: "percentage" },
    { key: "best", label: t("Beste Endpunktzahl"), aliases: ["best_final_score", "highest_final_score", "best_score"] },
    { key: "highest", label: t("Höchste gesicherte Runde"), aliases: ["highest_banked_round", "highest_round"] },
  ];
}

function isOwnLeaderboardEntry(entry) {
  if (entry?.is_current_user === true) return true;
  const ownId = state.auth?.user?.id;
  return ownId !== null && ownId !== undefined && samePresentId(entry?.user_id, ownId);
}

function zilchPlayerAchievementLink(entry) {
  return playerCollectionMarkup(entry, {
    avatarKey: JSON.stringify(["leaderboard", entry.user_id || entry.username || entry.player_username || entry.name]),
  });
}

function leaderboardTableMarkup(leaderboard) {
  const entries = Array.isArray(leaderboard.entries)
    ? leaderboard.entries.slice(0, ZILCH_LEADERBOARD_LIMIT)
    : [];
  const columns = leaderboardColumns(state.leaderboardCategory);
  if (!entries.length) return `<section class="zilch-empty-state"><h2>${escapeHtml(t("Noch keine vergleichbaren Ergebnisse"))}</h2><p>${escapeHtml(t("Sobald eine passende Zilch-Partie abgeschlossen ist, erscheint sie hier."))}</p></section>`;
  const compact = state.leaderboardCategory === "achievement_points";
  return `<div class="zilch-leaderboard-table-wrap${compact ? " zilch-leaderboard-table-wrap--compact" : ""}" tabindex="0" aria-label="${escapeHtml(t("Zilch-Bestenliste"))}">
    <table class="zilch-leaderboard-table">
      <thead><tr><th scope="col">${escapeHtml(t("Rang"))}</th><th scope="col">${escapeHtml(t("Spieler"))}</th>${columns.map(column => `<th scope="col">${escapeHtml(column.label)}</th>`).join("")}</tr></thead>
      <tbody>${entries.map(entry => {
        const own = isOwnLeaderboardEntry(entry);
        const rank = leaderboardEntryValue(entry, ["rank"]);
        return `<tr${own ? ' class="is-own" data-own-entry="true" aria-label="' + escapeHtml(t("Dein Eintrag")) + '"' : ""}>
          <td data-label="${escapeHtml(t("Rang"))}">${escapeHtml(rank === null ? "—" : number(rank))}</td>
          <th scope="row" data-label="${escapeHtml(t("Spieler"))}">${zilchPlayerAchievementLink(entry)}${own ? `<span class="zilch-own-marker">${escapeHtml(t("Du"))}</span>` : ""}</th>
          ${columns.map(column => {
            const value = leaderboardEntryValue(entry, column.aliases);
            return `<td data-label="${escapeHtml(column.label)}">${escapeHtml(value === null ? "—" : formattedStatistic(value, column.format))}</td>`;
          }).join("")}
        </tr>`;
      }).join("")}</tbody>
    </table>
  </div>`;
}

function ownLeaderboardEntryMarkup(leaderboard) {
  const own = plainObject(leaderboard.own_entry);
  const entries = Array.isArray(leaderboard.entries)
    ? leaderboard.entries.slice(0, ZILCH_LEADERBOARD_LIMIT)
    : [];
  if (!Object.keys(own).length || entries.some(entry => isOwnLeaderboardEntry(entry))) return "";
  const rank = leaderboardEntryValue(own, ["rank"]);
  const primary = leaderboardEntryValue(own, state.leaderboardCategory === "achievement_points"
    ? ["achievement_points", "points", "primary_value"]
    : ["primary_value"]);
  const primaryLabel = state.leaderboardCategory === "achievement_points" && primary !== null
    ? zilchPointsText(primary)
    : primary === null ? "" : formattedStatistic(primary);
  return `<aside class="zilch-card zilch-own-leaderboard-entry" aria-label="${escapeHtml(t("Dein Eintrag"))}"><p class="eyebrow">${escapeHtml(t("Dein Eintrag"))}</p><h2>${zilchPlayerAchievementLink(own)}</h2><p><strong>${escapeHtml(t("Rang"))} ${escapeHtml(rank === null ? "—" : number(rank))}</strong>${primaryLabel ? ` · ${escapeHtml(primaryLabel)}` : ""}</p></aside>`;
}

function leaderboardControlsMarkup() {
  const category = state.leaderboardCategory;
  const cpu = category === "cpu_wins";
  return `<form id="zilchLeaderboardFilters" class="zilch-leaderboard-filters" aria-label="${escapeHtml(t("Bestenliste filtern"))}">
    <fieldset class="zilch-leaderboard-categories"><legend>${escapeHtml(t("Welche Rangliste soll's sein?"))}</legend><div class="zilch-leaderboard-categories__grid" role="group" aria-label="${escapeHtml(t("Welche Rangliste soll's sein?"))}">
      ${["solo_sprint", "multiplayer_wins", "cpu_wins", "achievement_points"].map(value => `<button type="button" class="zilch-leaderboard-category${value === category ? " is-active" : ""}" data-zilch-leaderboard-category="${value}" aria-pressed="${String(value === category)}"><strong>${escapeHtml(leaderboardCategoryLabel(value))}</strong><span>${escapeHtml(leaderboardCategoryDetail(value))}</span></button>`).join("")}
    </div></fieldset>
    <label id="zilchLeaderboardStrategyFilter"${cpu ? "" : " hidden"}><span>${escapeHtml(t("Spielweise des Würfelwirts"))}</span><select name="strategy">
      ${["conservative", "normal", "aggressive"].map(value => `<option value="${value}"${value === state.leaderboardStrategy ? " selected" : ""}>${escapeHtml(strategyLabel(value))}</option>`).join("")}
    </select></label>
  </form>`;
}

function leaderboardObjectiveMarkup(leaderboard) {
  const objective = plainObject(leaderboard?.objective);
  const objectiveId = String(objective.id || "").trim();
  const version = objective.version;
  if (!objectiveId || version === null || version === undefined || version === "") return "";
  const title = objectiveId === SOLO_SPRINT_OBJECTIVE_ID
    ? t("10’000-Punkte-Sprint")
    : objectiveId;
  return `<p class="zilch-leaderboard-objective"><strong>${escapeHtml(t("Ziel"))}:</strong> ${escapeHtml(title)} · ${escapeHtml(t("Version"))} ${escapeHtml(String(version))}</p>`;
}

function updateLeaderboardLocation() {
  const params = new URLSearchParams({ category: state.leaderboardCategory });
  if (state.leaderboardCategory === "cpu_wins") params.set("strategy", state.leaderboardStrategy);
  const query = params.toString();
  window.history.replaceState({}, "", zilchPath(`/bestenlisten${query ? `?${query}` : ""}${window.location.hash}`));
}

function showPendingLeaderboardCategory(category) {
  document.querySelectorAll("[data-zilch-leaderboard-category]").forEach(button => {
    const active = button.dataset.zilchLeaderboardCategory === category;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function spatialLeaderboardCategoryTarget(buttons, index, key) {
  const current = buttons[index];
  if (!current) return null;
  const currentRect = current.getBoundingClientRect();
  const center = rect => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  const currentCenter = center(currentRect);
  const measured = buttons.map((button, buttonIndex) => ({
    button,
    index: buttonIndex,
    rect: button.getBoundingClientRect(),
  }));
  const sameRow = candidate => Math.abs(center(candidate.rect).y - currentCenter.y) < Math.max(2, currentRect.height / 2);
  const vertical = key === "ArrowUp" || key === "ArrowDown";
  const forward = key === "ArrowRight" || key === "ArrowDown";
  let candidates = measured.filter(candidate => candidate.index !== index && (vertical ? !sameRow(candidate) : sameRow(candidate)));
  candidates = candidates.filter(candidate => {
    const candidateCenter = center(candidate.rect);
    return vertical
      ? (forward ? candidateCenter.y > currentCenter.y + 1 : candidateCenter.y < currentCenter.y - 1)
      : (forward ? candidateCenter.x > currentCenter.x + 1 : candidateCenter.x < currentCenter.x - 1);
  });
  if (!candidates.length && vertical) {
    // Wrap only between real rows. On a one-row desktop grid, Up/Down keep
    // the current tile rather than jumping sideways through the categories.
    const otherRows = measured.filter(candidate => candidate.index !== index && !sameRow(candidate));
    if (!otherRows.length) return current;
    const edge = forward
      ? Math.min(...otherRows.map(candidate => center(candidate.rect).y))
      : Math.max(...otherRows.map(candidate => center(candidate.rect).y));
    candidates = otherRows.filter(candidate => Math.abs(center(candidate.rect).y - edge) < 2);
  }
  if (!candidates.length && !vertical) {
    const row = measured.filter(candidate => sameRow(candidate));
    const edge = forward
      ? Math.min(...row.map(candidate => center(candidate.rect).x))
      : Math.max(...row.map(candidate => center(candidate.rect).x));
    candidates = row.filter(candidate => Math.abs(center(candidate.rect).x - edge) < 2);
  }
  candidates.sort((first, second) => {
    const firstCenter = center(first.rect);
    const secondCenter = center(second.rect);
    const firstPrimary = Math.abs((vertical ? firstCenter.y : firstCenter.x) - (vertical ? currentCenter.y : currentCenter.x));
    const secondPrimary = Math.abs((vertical ? secondCenter.y : secondCenter.x) - (vertical ? currentCenter.y : currentCenter.x));
    if (firstPrimary !== secondPrimary) return firstPrimary - secondPrimary;
    return Math.abs((vertical ? firstCenter.x : firstCenter.y) - (vertical ? currentCenter.x : currentCenter.y))
      - Math.abs((vertical ? secondCenter.x : secondCenter.y) - (vertical ? currentCenter.x : currentCenter.y));
  });
  return candidates[0]?.button || current;
}

function bindLeaderboardControls() {
  const form = document.getElementById("zilchLeaderboardFilters");
  if (form) form.addEventListener("change", event => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.name !== "strategy" || !CPU_STRATEGIES.has(target.value)) return;
    state.leaderboardStrategy = target.value;
    updateLeaderboardLocation();
    void refreshLeaderboard({ focusSelector: '#zilchLeaderboardFilters select[name="strategy"]' });
  });
  if (form) form.addEventListener("click", event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("[data-zilch-leaderboard-category]");
    if (!(button instanceof HTMLButtonElement)) return;
    const category = normalizedLeaderboardCategory(button.dataset.zilchLeaderboardCategory);
    if (category === state.leaderboardCategory) return;
    state.leaderboardCategory = category;
    showPendingLeaderboardCategory(category);
    updateLeaderboardLocation();
    void refreshLeaderboard({ focusSelector: `[data-zilch-leaderboard-category="${category}"]` });
  });
  const categoryButtons = [...document.querySelectorAll("[data-zilch-leaderboard-category]")];
  categoryButtons.forEach((button, index) => button.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Home") {
      categoryButtons[0]?.focus();
      return;
    }
    if (event.key === "End") {
      categoryButtons[categoryButtons.length - 1]?.focus();
      return;
    }
    spatialLeaderboardCategoryTarget(categoryButtons, index, event.key)?.focus();
  }));
}

function renderLeaderboardBody() {
  const slot = document.getElementById("zilchLeaderboardBody");
  if (!slot) return;
  const leaderboard = state.leaderboard || {};
  const total = Number(leaderboard.total);
  const title = Number.isFinite(total) && total > ZILCH_LEADERBOARD_LIMIT
    ? `${t("Top 10")} · ${leaderboardCategoryLabel(state.leaderboardCategory)}`
    : leaderboardCategoryLabel(state.leaderboardCategory);
  replaceChildrenPreservingAvatars(slot, `<section class="zilch-card zilch-leaderboard-card">
      <div class="zilch-section-heading"><div><p class="eyebrow">${escapeHtml(t("Bestenlisten"))}</p><h2>${escapeHtml(title)}</h2></div><p class="zilch-leaderboard-sorting">${escapeHtml(leaderboardSortingDescription(state.leaderboardCategory))}</p></div>
      ${leaderboardObjectiveMarkup(leaderboard)}
      ${leaderboardControlsMarkup()}
      ${leaderboardTableMarkup(leaderboard)}
    </section>${ownLeaderboardEntryMarkup(leaderboard)}`);
  bindLeaderboardControls();
}

async function refreshLeaderboard({ focusSelector = "" } = {}) {
  const slot = document.getElementById("zilchLeaderboardBody");
  if (!slot) return;
  const requestVersion = state.leaderboardRequestVersion + 1;
  state.leaderboardRequestVersion = requestVersion;
  slot.setAttribute("aria-busy", "true");
  try {
    const leaderboard = await fetchZilchLeaderboard();
    if (requestVersion !== state.leaderboardRequestVersion) return;
    state.leaderboard = leaderboard;
    renderLeaderboardBody();
    if (focusSelector) document.querySelector(focusSelector)?.focus();
  } catch (_) {
    if (requestVersion !== state.leaderboardRequestVersion) return;
    slot.innerHTML = `<section class="zilch-card zilch-empty-state" role="status"><h2>${escapeHtml(t("Zilch-Bestenliste nicht verfügbar"))}</h2><p>${escapeHtml(t("Bitte versuche es später erneut oder kehre zur Zilch-Lobby zurück."))}</p>${zilchNavigationButton(zilchPath("/"), t("Zur Zilch-Lobby"))}</section>`;
  } finally {
    if (requestVersion === state.leaderboardRequestVersion) slot.removeAttribute("aria-busy");
  }
}

async function renderLeaderboards() {
  if (!content) return;
  const params = new URLSearchParams(window.location.search);
  state.leaderboardsView = window.location.hash !== "#player-search" && params.get("view") === "achievements" ? "achievements" : "rankings";
  state.leaderboardCategory = normalizedLeaderboardCategory(params.get("category"));
  const strategy = String(params.get("strategy") || state.leaderboardStrategy).toLowerCase();
  state.leaderboardStrategy = CPU_STRATEGIES.has(strategy) ? strategy : "conservative";
  content.innerHTML = `<section class="zilch-game-head zilch-leaderboards-head">
      <div><p class="eyebrow">${escapeHtml(t("Spieler & Ranking"))}</p><h1>${escapeHtml(t("Zilch-Bestenlisten"))}</h1><p>${escapeHtml(t("Vergleiche Ranglisten und entdecke die neuesten Erfolge der Zilch-Community."))}</p></div>
      <div class="zilch-actions">${zilchNavigationButton(zilchPath("/konto#statistics"), t("Meine Statistiken"), "small zilch-header-action")}${zilchNavigationButton(zilchPath("/konto#achievements"), t("Meine Erfolge"), "small zilch-header-action")}</div>
    </section>
    <div class="community-view-switch" role="tablist" aria-label="${escapeHtml(t("Spieler und Ranking"))}">
      <button id="zilchRankingsTab" type="button" role="tab" data-achievement-tab="rankings" aria-controls="zilchRankingsPanel" aria-selected="true">${escapeHtml(t("Rankings"))}</button>
      <button id="zilchRecentAchievementsTab" type="button" role="tab" data-achievement-tab="achievements" aria-controls="zilchRecentAchievementsPanel" aria-selected="false" tabindex="-1">${escapeHtml(t("Neueste Erfolge"))}</button>
    </div>
    <div id="zilchRankingsPanel" class="community-view-panel" data-achievement-view="rankings" role="tabpanel" aria-labelledby="zilchRankingsTab">
      <section id="player-search" class="zilch-card"></section>
      <div id="zilchLeaderboardBody" aria-live="polite"><section class="zilch-card zilch-loading-card"><p>${escapeHtml(t("Zilch-Bestenliste wird geladen …"))}</p></section></div>
    </div>
    <section id="zilchRecentAchievementsPanel" class="zilch-card community-view-panel achievement-feed-card" data-achievement-view="achievements" role="tabpanel" aria-labelledby="zilchRecentAchievementsTab" hidden></section>`;
  mountPlayerSearch(document.getElementById("player-search"), { context: "zilch" });
  const feed = mountAchievementFeed(document.getElementById("zilchRecentAchievementsPanel"), {
    endpoint: "/api/zilch/achievements/recent",
    context: "zilch",
    linkGames: false,
    autoload: false,
  });
  let rankingLoaded = false;
  const tabs = [...document.querySelectorAll("[data-achievement-tab]")];
  const panels = [...document.querySelectorAll("[data-achievement-view]")];
  const activateView = (view, { updateLocation = true, focus = false } = {}) => {
    state.leaderboardsView = view === "achievements" ? "achievements" : "rankings";
    tabs.forEach(tab => {
      const active = tab.dataset.achievementTab === state.leaderboardsView;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    });
    panels.forEach(panel => { panel.hidden = panel.dataset.achievementView !== state.leaderboardsView; });
    if (state.leaderboardsView === "achievements") void feed?.load();
    else if (!rankingLoaded) {
      rankingLoaded = true;
      void refreshLeaderboard();
    }
    if (!updateLocation) return;
    const url = new URL(window.location.href);
    if (state.leaderboardsView === "achievements") {
      url.searchParams.set("view", "achievements");
      if (url.hash === "#player-search") url.hash = "";
    }
    else url.searchParams.delete("view");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activateView(tab.dataset.achievementTab, { focus: true }));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      activateView(tabs[target].dataset.achievementTab, { focus: true });
    });
  });
  activateView(state.leaderboardsView, { updateLocation: false });
  window.addEventListener("hashchange", () => {
    if (window.location.hash !== "#player-search" || !panels[0]?.isConnected) return;
    activateView("rankings");
    document.getElementById("zilchPlayerSearchInput")?.focus({ preventScroll: true });
  });
}

function ruleNumber(value) {
  return Number.isFinite(Number(value)) ? number(value) : t("Nicht verfügbar");
}

async function fetchZilchRules() {
  const response = await fetch("/api/zilch/rules", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  return payload && typeof payload === "object" ? payload : null;
}

function rulesTableRow(label, value, detail) {
  return `<tr><th scope="row">${escapeHtml(label)}</th><td><strong>${escapeHtml(value)}</strong><span>${escapeHtml(detail)}</span></td></tr>`;
}

function renderRulesContent(facts) {
  const scoring = facts?.scoring && typeof facts.scoring === "object" ? facts.scoring : {};
  const target = ruleNumber(facts?.target_score);
  const objective = interpolated("Erreiche {target} Punkte. Danach spielt die andere Person noch einen vollständigen Zug; anschliessend gewinnt der höchste Punktestand.", { target });
  // Core rules come first; optional tours and app help follow them so the
  // rendered page and its static no-JS summary lead with the same game rules.
  const head = `<section class="zilch-game-head zilch-rules-head">
      <div><p class="eyebrow">${escapeHtml(t("Spielhilfe"))}</p><h1>${escapeHtml(t("Zilch-Regeln"))}</h1><p>${escapeHtml(t("Alles Wichtige für deine nächste Partie auf einen Blick."))}</p></div>
    </section>`;
  const tours = `<section class="zilch-card zilch-rules-section">
      <h2>${escapeHtml(t("Einsteigertouren"))}</h2>
      <p>${escapeHtml(t("Beim ersten eigenen Spiel wird dir eine freiwillige kurze Tour angeboten. Sie erklärt passende Aktionen direkt am Spieltisch und lässt sich jederzeit mit Tour beenden, × oder Escape schliessen. Deine Partie läuft weiter."))}</p>
      <p>${escapeHtml(t("Unter Konto → Einstellungen → Hilfe & Neuigkeiten → Einsteigertouren kannst du die Tour erneut starten, als Beispiel anschauen oder automatische Angebote ausschalten. Als Gast findest du Einsteigertouren unter Einstellungen in der Lobby; deine Wahl bleibt in diesem Browser."))}</p>
    </section>`;
  const overview = `<section class="zilch-card zilch-rules-overview">
      <h2>${escapeHtml(t("Ziel der Partie"))}</h2>
      <p>${escapeHtml(objective)}</p>
      <p class="zilch-rules-overview__note">${escapeHtml(t("Pro Zug entscheidest du: Punkte sichern oder weiterwürfeln. Bei Zilch verfallen nur die noch nicht gesicherten Punkte."))}</p>
      <p class="zilch-rules-overview__note">${escapeHtml(t("Bei einem Spezialwurf nennt Alle Punktewürfel den Wurf und zeigt den Stempel „Freier Wurf“."))}</p>
      <p class="zilch-rules-overview__note">${escapeHtml(t("Aktueller Wurf zeigt bisher gehaltene und aktuell ausgewählte Punkte getrennt. Stand beim Sichern rechnet diese Punkte zu deinem bereits geschriebenen Gesamtstand hinzu."))}</p>
      <p class="zilch-rules-overview__note">${escapeHtml(t("In einer Zwei-Personen-Partie sehen beide Seiten dieselben Empfehlungen, bereits gehaltenen Rundenpunkte und die gerade gewählte gültige Wertung. Nur die Person am Zug kann sie ändern."))}</p>
      <p class="zilch-rules-overview__note">${escapeHtml(t("Die größeren Empfehlungskacheln zeigen die passenden Würfel: gleiche Augen mit Anzahl, gemischte Kombinationen mit allen beteiligten Würfeln. Ab 1’000 Punkten hilft ein goldener Akzent beim Erkennen. Antippen wählt nur vor; erst Weiterwürfeln oder Sichern übernimmt die Auswahl."))}</p>
    </section>`;
  const accountHelp = `<section class="zilch-card zilch-rules-section">
      <h2>${escapeHtml(t("Adminhilfe und Fairplay"))}</h2>
      <p>${escapeHtml(t("Ein kleines Schild am Profilbild kennzeichnet Admins in Lobby, Partie und Chat. Angemeldete Mitspieler können in ihrer Partie Admin rufen. Pro Konto bleibt ein Ruf offen; erneutes Klicken sendet keine weitere Benachrichtigung."))}</p>
      <p>${escapeHtml(t("Übernimmt ein Admin die Hilfe, erhält er Zuschauerzugang zu genau dieser Partie. Seine eigene Partie pausiert mit einem Hinweis zum Admin-Einsatz; Sitz und Spielstand bleiben erhalten. Rückkehr oder Abschluss entfernen den Hinweis. Ein Einsatz endet spätestens nach einer Stunde."))}</p>
      <p>${escapeHtml(t("Berechtigte und versehentliche Rufe bleiben ohne Sperre. Missbrauch sperrt weitere Hilferufe, bis ein Admin die Sperre aufhebt. Admins können Spielzugang und Hilferufe getrennt für 3, 5, 7, 14, 30 oder 60 Tage oder dauerhaft sperren und jederzeit wieder freigeben. Grund und Ablauf siehst du im Konto."))}</p>
      <p>${escapeHtml(t("Admins erhalten Hilferuf-Push unabhängig von anderen Push-Arten. Die eigene Einstellung ist anfangs aktiviert und lässt sich im Konto ausschalten. Browserfreigabe und ein angemeldetes Push-Gerät sind erforderlich."))}</p>
    </section>
    <section class="zilch-card zilch-rules-section">
      <h2>${escapeHtml(t("Lobby-Chat und Einladungen"))}</h2>
      <p>${escapeHtml(t("Auch Änderungen an E-Mail und Passwort sowie das Hinzufügen oder Entfernen von Passkeys bestätigst du bevorzugt mit einem vorhandenen Passkey. Ohne nutzbaren Passkey steht die Passwortbestätigung bereit. Beim ersten Einrichten eines Passkeys brauchst du noch dein aktuelles Passwort."))}</p>
      <p>${escapeHtml(t("Unter Konto → Einstellungen kannst du deinen Benutzernamen bevorzugt mit einem eingerichteten Passkey bestätigen. Dein aktuelles Passwort bleibt als Alternative verfügbar. Der neue Name gilt überall: für Anmeldung, Profil und neue Partien. Statistiken, Erfolge und Spielerauswahl bleiben erhalten. Auch abgeschlossene Partien zeigen deinen aktuellen Kontonamen. Gastnamen und Nachrichtentexte bleiben unverändert. Dein Profillink ändert sich; der alte Name wird wieder frei."))}</p>
      <p>${escapeHtml(t("Der gemeinsame Lobby-Chat für alle unsere Spiele ist für angemeldete Konten verfügbar. Mit den Schnellfiltern siehst du alle Spiele oder gezielt ein Spiel. Du siehst nur Nachrichten, für die du beim Senden verbunden und berechtigt warst; nach drei Tagen werden sie gelöscht. Chat und Lobby-Popups lassen sich im Konto ausschalten."))}</p>
      <p>${escapeHtml(t("Ein geöffneter Spiel-Chat und ein begonnener Text bleiben bei Live-Nachrichten, Spielstandsaktualisierungen und Wiederverbindungen erhalten."))}</p>
      <p>${escapeHtml(t("Im Lobby-Chat sind höchstens 400 Zeichen je Nachricht und fünf Nachrichten pro Konto in 30 Sekunden erlaubt. Admins können Konten stummschalten oder vom Chat ausschließen."))}</p>
      <p>${escapeHtml(t("Mitspieler benachrichtigen sendet auf deinen Klick eine Einladung für einen öffentlichen, wartenden Spielraum. Erlaubt ist ein Versuch pro Konto und Minute, zusätzlich eine Einladung pro Raum in zehn Minuten. Du erhältst einen kurzen Hinweis im Spiel, keine eigene Push-Nachricht."))}</p>
      <p>${escapeHtml(t("Push-Einladungen empfängst du erst nach Aktivierung im Konto und Freigabe im Browser. Melde jedes Gerät einzeln an; Ausschalten gilt für alle Geräte. Auf iPhone und iPad nutzt du dafür die installierte Home-Bildschirm-App."))}</p>
      <p>${escapeHtml(t("Im Konto kannst du Spielerinnerungen separat aktivieren. Nur wenn du heute noch keines unserer Spiele gespielt hast, kommt höchstens eine Erinnerung zu einer täglich zufälligen Zeit zwischen 17 und 21 Uhr (Schweizer Zeit). Ein gültiger Spielzug zählt bereits – du musst die Partie nicht beenden. Jedes Spiel hat eigene, wechselnde Texte; ein Klick öffnet dessen Lobby. Sind mehrere Spiele für Push angemeldet, wechseln sie sich ab. Manuell ausgelöste Mitspieler-Einladungen bleiben unabhängig von Uhrzeit und Spielaktivität möglich."))}</p>
    </section>
    <section class="zilch-card zilch-rules-section">
      <p>${escapeHtml(t("Tippe auf einen Spielernamen und wähle im Profil Zur Spielerauswahl hinzufügen. Gespeichert wird das feste Konto, nicht ein eingetippter Name. Unter Konto → Einstellungen → Deine Spielerauswahl kannst du bis zu 100 Spieler verwalten, einzeln entfernen und Einladungen auf sie begrenzen. Eine leere Liste mit dem Filter Nur ausgewählte Spieler blockiert alle Mitspieler-Einladungen. Die private Auswahl gilt für alle unsere Spiele, ohne Freundschaftsanfrage; Hinzufügen aktiviert kein Push. Erinnerungen und Versionshinweise bleiben unabhängig."))}</p>
      <p>${escapeHtml(t("Spieler finden öffnet die Suche, auch für Konten ohne abgeschlossene Partie. Alle Spieler anzeigen und Weitere Spieler laden machen weitere Profile erreichbar. Spielerauswahl im Konto verwalten führt vom Profil direkt zum geöffneten Einstellungsbereich zurück."))}</p>
      <p>${escapeHtml(t("Im Konto kannst du ein kleines Profilbild für alle unsere Spiele hinterlegen. Erlaubt sind JPG, PNG oder WebP bis 8 MB und 4’096 × 4’096 Pixel; gespeichert wird ausschließlich eine neu erzeugte, quadratische WebP-Version ohne Metadaten. Das Bild erscheint neben deinem Namen in Profilen, Chats, Spielräumen und Statistiken. Nachrichten über Spielstarts aus deiner privaten Spielerauswahl lassen sich dort ebenfalls ein- oder ausschalten. Sie sind nur live, nur in den Lobbys und öffnen außerhalb eines Spiels eine öffentliche, zuschauerfähige Partie – ohne Push und ohne Verlauf."))}</p>
      <p>${escapeHtml(t("In Zilch findest du deine Spielhistorie unter Konto → Statistiken → Deine Historie. In ZDWA steht sie unter Konto → Statistik. „Rückblick“ wird erst beim Öffnen der eigenen Historie verdient."))}</p>
      <p>${escapeHtml(t("Versionshinweise sind separat aktivierbar und anfangs ausgeschaltet. Nach einem erfolgreichen Update erhältst du pro Version höchstens einen Hinweis je angemeldetem Gerät des ausgewählten Spiels: zu neuen Funktionen oder Verbesserungen an der Stabilität. Ein Klick öffnet dessen Lobby. Frühere Versionen werden nicht nachträglich gemeldet."))}</p>
      <p>${escapeHtml(t("Unter Neuigkeiten & Versionen steht auch die aktuelle gemeinsame Version aller unserer Spiele. Die drei Zahlen stehen für große Produktmeilensteine, neue Funktionen und Fehlerkorrekturen. Stille Updates ändern die Versionsnummer ohne zusätzliche Meldung."))}</p>
    </section>
    <section class="zilch-card zilch-rules-section">
      <h2>${escapeHtml(t("Neuigkeiten & Versionen"))}</h2>
      <p>${escapeHtml(t("Unabhängig von Push erklärt dir die App neue Versionen in einer kurzen Meldung in Lobby oder Konto, nie mitten im Spielraum. Verstanden bestätigt den Hinweis für dein Konto auf allen Geräten und in allen unseren Spielen; Gäste bestätigen im jeweiligen Browser. Später verschiebt ihn nur für den aktuellen Seitenbesuch. Unter Konto → Einstellungen → Neuigkeiten & Versionen findest du die letzten zehn Releases. Hilfe & weitere Details enthält Links zu Fehlermeldungen auf GitHub und zur ausführlichen Versionshistorie."))}</p>
    </section>`;
  const scoringTable = `<section class="zilch-card zilch-rules-section" aria-labelledby="zilchScoringTitle">
      <p class="eyebrow">${escapeHtml(t("Wertung"))}</p><h2 id="zilchScoringTitle">${escapeHtml(t("Was Punkte bringt"))}</h2>
      <div class="zilch-rule-table-wrap"><table class="zilch-rule-table"><tbody>
        ${rulesTableRow(t("Einzelne Einsen"), `${ruleNumber(scoring.single_one)} ${t("Punkte")}`, t("Jede einzeln gehaltene 1 zählt."))}
        ${rulesTableRow(t("Einzelne Fünfen"), `${ruleNumber(scoring.single_five)} ${t("Punkte")}`, t("Jede einzeln gehaltene 5 zählt."))}
        ${rulesTableRow(t("Drei Einsen"), `${ruleNumber(scoring.three_ones)} ${t("Punkte")}`, t("Ein Drilling Einsen erfordert danach einen Bestätigungswurf."))}
        ${rulesTableRow(t("Drillinge 2 bis 6"), t("Augenzahl × 100"), t("Drei gleiche Würfel werden als Drilling gewertet."))}
        ${rulesTableRow(t("Vier Gleiche (2 bis 6)"), t("Doppelter Drillingwert"), t("Vier gleiche Würfel zählen doppelt so viel wie der passende Drilling."))}
        ${rulesTableRow(t("Fünf Gleiche (2 bis 6)"), t("Vierfacher Drillingwert"), t("Fünf gleiche Würfel zählen viermal so viel wie der passende Drilling."))}
        ${rulesTableRow(t("Sechs Gleiche (2 bis 6)"), t("Achtfacher Drillingwert"), t("Sechs gleiche Würfel zählen achtmal so viel wie der passende Drilling und eröffnen einen freien Wurf."))}
        ${rulesTableRow(t("Vier oder mehr Einsen"), t("Keine eigene Gruppe"), t("Einsen bleiben beim 1’000-Punkte-Drilling; zusätzliche Einsen zählen einzeln, Vierlinge oder mehr werden nicht als eigene Gruppe gewertet."))}
        ${rulesTableRow(t("Straße 1–6"), `${ruleNumber(scoring.straight)} ${t("Punkte")}`, t("Alle sechs Würfel werden gehalten."))}
        ${rulesTableRow(t("Drei Paare"), `${ruleNumber(scoring.three_pairs)} ${t("Punkte")}`, t("Drei verschiedene Paare mit allen sechs Würfeln."))}
        ${rulesTableRow(t("Zwei Drillinge"), t("Summe beider Drillinge"), t("Zum Beispiel drei Zweien und drei Vieren ergeben 600 Punkte."))}
        ${rulesTableRow(t("500 für nichts"), `${ruleNumber(scoring.nothing_bonus)} ${t("Punkte")}`, t("Nur mit sechs freien Würfeln ohne andere Wertung; dies ist kein Zilch."))}
      </tbody></table></div>
    </section>`;
  const coreGrid = `<section class="zilch-rules-grid">
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Wertungen auswählen"))}</h2><p>${escapeHtml(t("Die Vorschläge stehen auf allen Geräten untereinander. Der stärkste Vorschlag steht direkt über Alle Punktewürfel."))}</p><p>${escapeHtml(t("Tippe eine Wertung oder einzelne Würfel an. Die Auswahl bleibt bis zum Weiterwürfeln oder Sichern änderbar."))}</p><p>${escapeHtml(t("Nur eine gemeinsam wertende Auswahl kann übernommen werden; ungültig gewordene Würfel fallen aus der Auswahl."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Würfeln oder sichern"))}</h2><p>${escapeHtml(t("Nach dem dritten Wurf müssen mindestens 300 Rundenpunkte gehalten sein. Sichern ist ab 400 Punkten möglich, solange kein Bestätigungswurf offen ist."))}</p><p>${escapeHtml(t("Vor dem Sichern kannst du deine Würfelauswahl jederzeit anpassen."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Freier Wurf (Hot Dice) und Bestätigungswurf"))}</h2><p>${escapeHtml(t("Wenn alle sechs Würfel Punkte bringen, werden sie wieder frei: ein freier Wurf. Die Rundenpunkte bleiben stehen."))}</p><p>${escapeHtml(t("Alle Punktewürfel hält alle Würfel, die gerade Punkte bringen. Ein möglicher Freier Wurf erscheint als Stempel; erst Weiterwürfeln übernimmt die Auswahl."))}</p><p>${escapeHtml(t("Nach drei Einsen oder einem vollen Wurf mit allen sechs Würfeln muss ein weiterer Punktewurf von mindestens 50 Punkten bestätigt werden, bevor du sichern darfst."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Zilch-Serie"))}</h2><p>${escapeHtml(t("Ein Wurf ohne gültige Wertung – oder eine nicht erreichbare 300er-Regel nach Wurf drei – beendet den Zug als Zilch. Ungesicherte Punkte verfallen."))}</p><p>${escapeHtml(t("Bei einem Zilch bleibt der letzte Wurf sichtbar, bis der nächste Wurf ausgeführt wird."))}</p><p>${escapeHtml(t("Bei jedem dritten Zilch in Folge – also beim dritten, sechsten, neunten und so weiter – werden 500 Punkte abgezogen, niemals unter null."))}</p></section>
    </section>`;
  const helpGrid = `<section class="zilch-rules-grid">
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Spielweise des Würfelwirts"))}</h2><p>${escapeHtml(t("Für jede neue Partie wird seine Spielweise zufällig ausgelost: Konservativ sichert ab 500 Punkten eher früh, Normal ab 600 Punkten solide Runden, Aggressiv jagt ab 700 Punkten größere Runden. Auch eine neue Runde lost neu aus; laufende Partien behalten ihre Spielweise."))}</p><p>${escapeHtml(t("Alle drei würfeln fair nach denselben Regeln wie du. Bei wenigen freien Würfeln oder einem sicheren Sieg sichert der Würfelwirt früher."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Offline spielen"))}</h2><p>${escapeHtml(t("Offline spielst du solo oder gegen den Würfelwirt. Jeder Einstieg und der Rückweg zu Online-Spielen werden bestätigt. Spielstand und Bestwerte bleiben auf diesem Gerät; es gibt keine Erfolge, Ranglistenwertung oder Übertragung an dein Konto."))}</p><p>${escapeHtml(t("Spielstand und Bestwerte bleiben in diesem Browser. Öffne den Offline-Bereich einmal mit Internet, bis die Dateien bereit sind. Eine unterbrochene Online-Partie wird nicht automatisch zum Offline-Spiel."))}</p><a class="button-link small" href="${zilchPath("/offline-spielen")}">${escapeHtml(t("Offline spielen"))}</a></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Pause und Ablauf"))}</h2><p>${escapeHtml(t("Über Spiel verlassen pausierst du eine Partie bis zur angezeigten Frist oder beendest sie für alle ohne Ergebnis und kehrst zur Lobby zurück. Im Spiel bleiben schließt den Dialog; Zuschauer gehen direkt zur Lobby."))}</p><p>${escapeHtml(t("Bleibt am Tisch eine Stunde lang alles still – egal ob er wartet, läuft oder pausiert –, bricht der Wirt die Partie ab. Wer als Spieler oder Zuschauer noch verbunden ist, sieht den Hinweis und findet direkt zurück in die Lobby."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Selbst abgebrochene Partien"))}</h2><p>${escapeHtml(t("Ein selbst ausgelöster Abbruch zählt erst, wenn mindestens ein abgeschlossener Zug im Punktebuch steht. Auch ein Zilch mit 0 zählt; bloßes Würfeln oder Halten ohne Eintrag im Punktebuch genügt nicht. Nur das ausdrücklich abbrechende Konto erhält den öffentlichen Abbruchzähler im Profil. Timeouts, Verbindungsabbrüche, abgesagte Warteräume und Abbrüche durch Mitspieler zählen nicht. Die Ergebniswertung bleibt unverändert."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Zuschauen"))}</h2><p>${escapeHtml(t("Laufende Zwei-Personen-Partien werden in der Lobby mit beiden Spielern angezeigt. Über Zuschauen öffnest du eine Live-Ansicht; Würfeln, Halten und Sichern bleiben den beiden Teilnehmern vorbehalten."))}</p></section>
      <section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Spielauswahl"))}</h2><p>${escapeHtml(t("Die Spielauswahl im Kopfbereich zeigt freigeschaltete Spiele mit Symbol und Namen. Das aktuelle Spiel ist markiert. Alt+Shift+Z öffnet die Auswahl ausserhalb von Eingabefeldern. Wähle ein Spiel, um seine Lobby zu öffnen."))}</p><p>${escapeHtml(t("Am Zilch-Spieltisch nutzt du zuerst Spiel verlassen. In der Lobby kannst du anschliessend ein anderes Spiel auswählen."))}</p></section>
    </section>`;
  const finish = `<section class="zilch-card zilch-rules-section"><h2>${escapeHtml(t("Start und Spielende"))}</h2><ol class="zilch-rule-steps"><li>${escapeHtml(t("Beide Teilnehmer würfeln zu Beginn einmal. Der höhere Wurf beginnt; Gleichstände werden wiederholt."))}</li><li>${escapeHtml(t("Erreicht ein Teilnehmer mindestens das Ziel, beginnt die Schlussrunde."))}</li><li>${escapeHtml(t("Der andere Teilnehmer spielt einen vollständigen normalen Gegenzug."))}</li><li>${escapeHtml(t("Danach gewinnt der höchste Gesamtstand. Bei Gleichstand gibt es keinen Stechwurf."))}</li></ol><p>${escapeHtml(t("Die Startwürfe erscheinen als kleine Würfel. Beide Ergebnisse bleiben kurz sichtbar, bevor das Spiel oder der nächste Startversuch beginnt."))}</p><p>${escapeHtml(t("Im LCARS-Punktebuch steht der aktive Verlauf oben. Unten bleibt der andere Spieler mit Name und Gesamtstand sichtbar; beim Zugwechsel gleitet sein Blatt nach oben. Der Würfelwirt lässt nach seinen Würfen kurz Zeit zum Lesen."))}</p><p>${escapeHtml(t("Am Spielende bleibt der letzte Wurf nach der Animation noch etwa eine Sekunde sichtbar. Danach öffnet sich dein Ergebnis. Dort startest du ein neues Solo oder eine neue Runde im bisherigen Modus oder kehrst zur Lobby zurück. Erfolge werden im Hintergrund geprüft, ohne einen zusätzlichen Prüfdialog einzublenden."))}</p><p class="zilch-muted">${escapeHtml(t("Wähle Würfel und entscheide dann: weiterwürfeln oder sichern."))}</p></section>`;
  const solo = `<section class="zilch-card zilch-rules-section zilch-rules-section--solo"><p class="eyebrow">${escapeHtml(t("Solo"))}</p><h2>${escapeHtml(t("10’000-Punkte-Sprint"))}</h2><p>${escapeHtml(t("Im Solo-Sprint erreichst du mindestens 10’000 Punkte in möglichst wenigen eigenen Zügen. Der Lauf beginnt direkt mit deinem ersten normalen Zug – ohne Startwurf, Gegner, Schlussrunde oder Gegenzug."))}</p><p>${escapeHtml(t("Bei gleicher Zielerreichung werden später zuerst weniger Züge, dann weniger Würfe, weniger Zilchs und eine kürzere aktive Dauer verglichen. Pausenzeit zählt nicht zur aktiven Dauer."))}</p><p>${escapeHtml(t("Du kannst einen Solo-Lauf nach Bestätigung aufgeben. Er bleibt mit dem Status „Aufgegeben“ in deiner Historie erhalten."))}</p></section>`;
  const recentAchievements = `<section class="zilch-card zilch-rules-section"><p class="eyebrow">${escapeHtml(t("Community"))}</p><h2>${escapeHtml(t("Neueste Erfolge"))}</h2><p>${escapeHtml(t("Unter Spieler & Ranking → Neueste Erfolge siehst du die jüngsten Freischaltungen mit Spieler, Zeitpunkt und Schwierigkeit, jeweils 20 pro Seite. Leicht, Mittel und Schwer lassen sich einzeln ein- und durch erneutes Antippen wieder ausschalten. Jeder Eintrag zeigt eine Kurzbeschreibung und öffnet beim Antippen seine Details. Private Zilch-Partien und ihre Ergebnislinks werden in dieser öffentlichen Liste nie offengelegt."))}</p><a class="button-link small" href="${zilchPath("/bestenlisten?view=achievements")}">${escapeHtml(t("Neueste Erfolge"))}</a></section>`;
  const examples = `<section class="zilch-card zilch-rules-examples"><p class="eyebrow">${escapeHtml(t("Beispiele"))}</p><h2>${escapeHtml(t("Gültige Auswahlen"))}</h2><ul><li><code>5–5–5–5–2–3</code> — ${escapeHtml(t("Drilling Fünfen = 500; vier Fünfen = 1’000; nur eine Fünf = 50."))}</li><li><code>1–1–1–5–5–2</code> — ${escapeHtml(t("Drei Einsen und zwei einzelne Fünfen = 1’100; danach ist ein Bestätigungswurf nötig."))}</li><li><code>1–2–3–4–5–6</code> — ${escapeHtml(t("Straße, 2’000 Punkte, freier Wurf und Bestätigungswurf."))}</li><li><code>2–2–3–4–6–6</code> — ${escapeHtml(t("500 für nichts: alle Würfel werden wieder frei, der Zug läuft weiter."))}</li></ul></section>`;
  return [head, overview, scoringTable, coreGrid, finish, solo, examples, tours, helpGrid, accountHelp, recentAchievements].join("\n    ");
}

async function renderRules() {
  if (!content) return;
  document.title = t("Zilch-Regeln und Punktetabelle – Zilch die Wand an");
  // Public rules are already useful before JavaScript or the rules API loads.
  // Keep that identical core guidance readable when a crawler cannot fetch
  // /api/ or a visitor temporarily loses their connection.
  const publicSummary = content.querySelector("[data-zilch-rules-summary]");
  if (!publicSummary) renderNotice("Zilch-Regeln werden geladen …");
  try {
    state.rules = await fetchZilchRules();
    if (!state.rules) throw new Error("zilch_rules_unavailable");
    content.innerHTML = renderRulesContent(state.rules);
  } catch (_) {
    if (!publicSummary) renderNotice("Zilch-Regeln sind derzeit nicht verfügbar.", { kind: "error" });
  }
}

function notebookRound(entry) {
  if (!entry || typeof entry !== "object") return "";
  const event = String(entry.event || entry.type || "");
  const total = number(entry.total_after);
  if (event === "bank") {
    return `<span class="zilch-notebook-entry__change">+${number(entry.points)}</span><span class="zilch-notebook-entry__divider" aria-hidden="true"></span><span class="zilch-notebook-entry__total"><strong>${total}<span class="zilch-notebook-entry__unit"> ${escapeHtml(t("Punkte"))}</span></strong></span>`;
  }
  if (event === "zilch") {
    const penalty = Number(entry.penalty || 0);
    const change = penalty ? `−${number(penalty)}` : "+0";
    return `<span class="zilch-notebook-entry__change">${change}</span><span class="zilch-notebook-entry__divider" aria-hidden="true"></span><span class="zilch-notebook-entry__total"><strong>${total}<span class="zilch-notebook-entry__unit"> ${escapeHtml(t("Punkte"))}</span></strong><em>(${escapeHtml(t("Zilch"))})</em></span>`;
  }
  return `${escapeHtml(t("Runde"))} ${number(entry.round)}`;
}

function activeNotebookPlayerId(snapshot) {
  const boards = snapshot?._zilch_boards || {};
  const active = Object.entries(boards).find(([_playerId, board]) => Boolean(board?.active));
  return String(active?.[0] || snapshot?._turn?.player_id || "");
}

function latestZilchRound(snapshot, playerId) {
  const rounds = snapshot?._zilch_boards?.[playerId]?.rounds;
  if (!Array.isArray(rounds)) return null;
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const entry = rounds[index];
    if (String(entry?.event || entry?.type || "") === "zilch") return { entry, index };
  }
  return null;
}

function zilchEventKey(snapshot, event, fallbackPlayerId = "") {
  const playerId = String(event?.player_id || fallbackPlayerId || "");
  const latest = latestZilchRound(snapshot, playerId);
  const roundIdentity = latest?.entry?.turn_id ?? latest?.entry?.round ?? latest?.index ?? "unknown";
  const total = latest?.entry?.total_after ?? snapshot?._zilch_boards?.[playerId]?.total_points ?? "unknown";
  return `${playerId || "unknown"}:${roundIdentity}:${Number(event?.penalty || 0)}:${total}`;
}

function positionZilchEventOverlay() {
  const overlay = document.querySelector("[data-zilch-event-overlay]");
  const notebook = document.querySelector(".zilch-play-layout__notebook");
  if (!overlay || overlay.hidden || !notebook) return;
  const bounds = notebook.getBoundingClientRect();
  overlay.style.left = `${bounds.left}px`;
  overlay.style.top = `${bounds.top}px`;
  overlay.style.width = `${bounds.width}px`;
  overlay.style.height = `${bounds.height}px`;
}

function ensureZilchEventOverlay() {
  let overlay = document.querySelector("[data-zilch-event-overlay]");
  if (overlay) return overlay;
  overlay = document.createElement("div");
  overlay.className = "zilch-event-overlay";
  overlay.dataset.zilchEventOverlay = "";
  overlay.setAttribute("aria-hidden", "true");
  overlay.hidden = true;
  document.body.append(overlay);
  return overlay;
}

function syncZilchEventOverlay() {
  const overlay = ensureZilchEventOverlay();
  const moment = state.zilchMoment;
  if (!moment || moment.phase !== "overlay" || !document.querySelector(".zilch-play-layout__notebook")) {
    overlay.hidden = true;
    overlay.classList.remove("is-visible");
    overlay.dataset.eventKey = "";
    return;
  }
  if (overlay.dataset.eventKey !== moment.key) {
    overlay.dataset.eventKey = moment.key;
    overlay.innerHTML = `<strong>ZILCH!</strong>${moment.penalty ? `<span>−${number(moment.penalty)}</span>` : ""}`;
    overlay.classList.remove("is-visible");
    void overlay.offsetWidth;
    overlay.classList.add("is-visible");
  }
  overlay.hidden = false;
  positionZilchEventOverlay();
}

function beginZilchMoment(snapshot, event, { previousPlayerId = "", nextPlayerId = "" } = {}) {
  if (String(event?.type || "") !== "zilch") return false;
  const playerId = String(event?.player_id || previousPlayerId || "");
  const key = zilchEventKey(snapshot, event, playerId);
  if (state.presentedZilchEvents.has(key)) return false;
  state.presentedZilchEvents.add(key);
  if (state.presentedZilchEvents.size > 80) {
    state.presentedZilchEvents.delete(state.presentedZilchEvents.values().next().value);
  }
  window.clearTimeout(state.zilchMomentTimer);
  state.notebookTransition = null;
  const eventDice = Array.isArray(event?.rolled_dice) ? event.rolled_dice.map(Number) : [];
  const rolledDice = eventDice.length === 6 && eventDice.every(value => Number.isInteger(value) && value >= 1 && value <= 6)
    ? eventDice
    : null;
  const heldDiceIndices = rolledDice
    ? normalizedIndices(event?.held_dice_indices).filter(index => index < rolledDice.length)
    : [];
  const baseMoment = {
    key,
    playerId,
    nextPlayerId: String(nextPlayerId || ""),
    penalty: Number(event?.penalty || 0),
    endsAt: performance.now() + (rolledDice ? ZILCH_ROLL_REVEAL_DURATION_MS : 0) + ZILCH_EVENT_OVERLAY_DURATION_MS,
  };
  const finishMoment = () => {
    const completedMoment = state.zilchMoment;
    if (!completedMoment || completedMoment.key !== key) return;
    state.zilchMoment = null;
    state.zilchMomentTimer = null;
    const activePlayerId = activeNotebookPlayerId(state.game) || completedMoment.nextPlayerId;
    if (completedMoment.playerId && activePlayerId && !sameId(completedMoment.playerId, activePlayerId)) {
      state.notebookTransition = { from: completedMoment.playerId, to: activePlayerId };
    }
    if (state.game) renderGameState();
    else syncZilchEventOverlay();
  };
  const beginOverlay = () => {
    const currentMoment = state.zilchMoment;
    if (!currentMoment || currentMoment.key !== key) return;
    state.zilchMoment = { ...baseMoment, phase: "overlay" };
    state.zilchMomentTimer = window.setTimeout(finishMoment, ZILCH_EVENT_OVERLAY_DURATION_MS);
    if (state.game) renderGameState();
    else syncZilchEventOverlay();
  };
  if (rolledDice) {
    state.zilchMoment = {
      ...baseMoment,
      phase: "reveal",
      rolledDice,
      heldDiceIndices,
    };
    state.zilchMomentTimer = window.setTimeout(beginOverlay, ZILCH_ROLL_REVEAL_DURATION_MS);
  } else {
    state.zilchMoment = { ...baseMoment, phase: "overlay" };
    state.zilchMomentTimer = window.setTimeout(finishMoment, ZILCH_EVENT_OVERLAY_DURATION_MS);
  }
  return true;
}

function rememberNotebookScroll() {
  for (const log of document.querySelectorAll("[data-zilch-round-log]")) {
    const playerId = String(log.dataset.zilchRoundLog || "");
    if (!playerId) continue;
    const distanceFromBottom = Math.max(0, log.scrollHeight - log.clientHeight - log.scrollTop);
    const resized = log._zilchReading && log.clientHeight !== log._zilchReading.height;
    state.notebookScroll.set(playerId, {
      top: log.scrollTop,
      followLatest: resized ? log._zilchReading.followLatest : distanceFromBottom < 12,
    });
  }
}

function trackNotebookReading(log, followLatest) {
  const wasTracked = Boolean(log._zilchReading);
  log._zilchReading = { height: log.clientHeight, top: log.scrollTop, followLatest };
  if (wasTracked) return;
  log.addEventListener("scroll", () => {
    const reading = log._zilchReading;
    const maximum = Math.max(0, log.scrollHeight - log.clientHeight);
    const resized = log.clientHeight !== reading.height;
    // A browser can clamp scrollTop while resizing. A different position is
    // an actual reading change, including one made before the observer runs.
    if (!resized || Math.abs(log.scrollTop - Math.min(reading.top, maximum)) > 1) {
      reading.followLatest = maximum - log.scrollTop < 12;
    }
    reading.top = log.scrollTop;
  }, { passive: true });
  notebookResizeObserver ||= new ResizeObserver(entries => {
    for (const { target: list } of entries) {
      if (!list.isConnected || !list._zilchReading) continue;
      const reading = list._zilchReading;
      if (reading.height === list.clientHeight) continue;
      if (reading.followLatest) list.scrollTop = list.scrollHeight;
      reading.height = list.clientHeight;
      reading.top = list.scrollTop;
    }
  });
  notebookResizeObserver.observe(log);
}

function restoreNotebookScroll({ followLatest = false } = {}) {
  // Restore before another socket/draft render can remember the freshly
  // replaced list's temporary scrollTop=0. Layout is complete at this point.
  for (const log of document.querySelectorAll("[data-zilch-round-log]")) {
    const playerId = String(log.dataset.zilchRoundLog || "");
    const remembered = state.notebookScroll.get(playerId);
    const keepLatest = followLatest || !remembered || remembered.followLatest;
    if (keepLatest) {
      log.scrollTop = log.scrollHeight;
    } else {
      log.scrollTop = Math.min(remembered.top, Math.max(0, log.scrollHeight - log.clientHeight));
    }
    trackNotebookReading(log, keepLatest);
  }
}

function scoreNotebook(players, boards, {
  solo = false,
  target = 10000,
  transition = null,
  activePlayerId = "",
} = {}) {
  if (!players.length) return "";
  const entriesByPlayer = players.map(player => {
    const board = boards?.[player.id] || {};
    return Array.isArray(board.rounds) ? board.rounds : [];
  });
  const lineCount = Math.max(8, ...entriesByPlayer.map(entries => entries.length));
  const switching = Boolean(!solo && transition?.from && transition?.to && !sameId(transition.from, transition.to));
  const slideStyle = switching && Number.isFinite(transition.startedAt)
    ? ` style="--zilch-notebook-slide-duration:${ZILCH_NOTEBOOK_SLIDE_DURATION_MS}ms;--zilch-notebook-slide-delay:-${Math.max(0, performance.now() - transition.startedAt)}ms"`
    : "";
  return `<section class="zilch-score-notebook${solo ? " zilch-score-notebook--solo" : " zilch-score-notebook--duel"}${switching ? " is-turn-switching" : ""}"${slideStyle} aria-label="${escapeHtml(t("Punktebuch"))}">${players.map((player, playerIndex) => {
    const board = boards?.[player.id] || {};
    const rounds = entriesByPlayer[playerIndex];
    const active = activePlayerId ? sameId(player.id, activePlayerId) : Boolean(board.active);
    const cpu = isCpuParticipant(player);
    const offline = !cpu && board?.connected === false;
    const entering = switching && sameId(player.id, transition.to);
    const leaving = switching && sameId(player.id, transition.from);
    const classes = [
      "zilch-notebook-player",
      "zilch-board",
      active ? "is-active zilch-board--active" : "is-inactive",
      entering ? "is-turn-entering" : "",
      leaving ? "is-turn-leaving" : "",
      cpu ? "zilch-board--cpu" : "",
      offline ? "zilch-board--offline" : "",
    ].filter(Boolean).join(" ");
    const marker = board?.final_round_triggered_by
      ? t("Schlussrunde ausgelöst")
      : board?.final_reply_pending
      ? t("Gegenzug offen")
        : "";
    const boardLabel = [player?.name || t("Spieler"), marker, active ? t("Am Zug") : ""].filter(Boolean).join(", ");
    const scoreTotal = solo ? `${number(board.total_points)} / ${number(target)}` : number(board.total_points);
    return `<article class="${classes}" data-zilch-board-id="${escapeHtml(player.id)}" aria-label="${escapeHtml(boardLabel)}">
      <header><h2>${playerCollectionMarkup(player, { includeRank: false, showAdminBadge: Boolean(gameId), avatarKey: JSON.stringify(["notebook", player.id]) })} ${participantMeta(player, { compact: true })}</h2><span class="zilch-notebook-total" data-zilch-total="${number(board.total_points)}"><span class="visually-hidden">${escapeHtml(t("Stand"))}: </span>${escapeHtml(scoreTotal)}</span></header>
      <ol data-zilch-round-log="${escapeHtml(player.id)}" style="--zilch-round-rows:${lineCount}">${Array.from({ length: lineCount }, (_unused, index) => {
        const entry = rounds[index];
        return entry ? `<li>${notebookRound(entry)}</li>` : '<li class="zilch-notebook-entry--blank" aria-hidden="true"></li>';
      }).join("")}</ol>
    </article>`;
  }).join("")}</section>`;
}

function resultPlayerForId(result, playerId) {
  return resultParticipants(result).find(player => sameId(resultPlayerId(player), playerId));
}

function resultNonNegativeInteger(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : null;
}

function resultBoardHistory(board) {
  return Array.isArray(board?.rounds) ? board.rounds.filter(entry => entry && typeof entry === "object") : [];
}

function resultRawTotalFor(result, player, board) {
  const totals = resultTotals(result);
  const playerId = resultPlayerId(player);
  const candidates = [
    totals?.[playerId],
    board?.total_points,
    board?.final_total_points,
    player?.total_points,
  ];
  for (const candidate of candidates) {
    const value = resultNonNegativeInteger(candidate);
    if (value !== null) return value;
  }
  return 0;
}

function resultDurationText(value) {
  const seconds = resultNonNegativeInteger(value);
  if (seconds === null) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const parts = [];
  if (hours) parts.push(`${number(hours)} ${t("Std.")}`);
  if (minutes || (hours && !remainder)) parts.push(`${number(minutes)} ${t("Min.")}`);
  if ((!hours && !minutes) || (!hours && remainder)) parts.push(`${number(remainder)} ${t("Sek.")}`);
  return parts.join(" ");
}

function resultRoundEntries(result) {
  return resultParticipants(result).flatMap(player => resultBoardHistory(resultBoardFor(result, player)));
}

function resultRollCount(result) {
  const metrics = result?.metrics && typeof result.metrics === "object" ? result.metrics : {};
  const reported = resultNonNegativeInteger(metrics.rolls);
  if (reported !== null) return reported;
  const rolls = resultRoundEntries(result)
    .map(entry => resultNonNegativeInteger(entry.rolls_used))
    .filter(value => value !== null);
  return rolls.length ? rolls.reduce((total, value) => total + value, 0) : null;
}

function resultTurnCount(result) {
  const metrics = result?.metrics && typeof result.metrics === "object" ? result.metrics : {};
  const reported = resultNonNegativeInteger(metrics.turns);
  if (reported !== null) return reported;
  const rounds = resultRoundEntries(result);
  return rounds.length ? rounds.length : null;
}

function resultScoreGap(result) {
  if (resultIsTied(result)) return null;
  const totals = resultParticipants(result)
    .map(player => resultRawTotalFor(result, player, resultBoardFor(result, player)))
    .sort((first, second) => second - first);
  if (totals.length < 2) return null;
  const gap = totals[0] - totals[1];
  return gap > 0 ? gap : null;
}

function resultModeLabel(result) {
  if (isSoloGame(result)) return t("Solo");
  const players = resultParticipants(result);
  const cpu = players.find(player => participantType(player) === "cpu");
  if (!cpu) return t("Duell am Tisch");
  const strategy = strategyLabel(cpu?.cpu_strategy || cpu?.strategy);
  return strategy ? `${t("Gegen den Würfelwirt")} · ${strategy}` : t("Gegen den Würfelwirt");
}

function resultMetricEntries(result) {
  const metrics = result?.metrics && typeof result.metrics === "object" ? result.metrics : {};
  const solo = isSoloGame(result);
  const entries = [];
  const duration = resultDurationText(solo ? metrics.active_duration_seconds : result?.duration_seconds);
  const turns = resultTurnCount(result);
  const rolls = resultRollCount(result);
  const highestBank = resultNonNegativeInteger(metrics.highest_banked_round);
  const zilches = resultNonNegativeInteger(metrics.zilch_count);
  const hotDice = resultNonNegativeInteger(metrics.hot_dice_events);
  const hotDiceComplete = metrics.hot_dice_events_complete === true;
  const penalties = Array.isArray(metrics.zilch_penalties)
    ? metrics.zilch_penalties.reduce((total, penalty) => total + (resultNonNegativeInteger(penalty?.points) || 0), 0)
    : 0;
  const remaining = resultNonNegativeInteger(metrics.remaining_points);

  if (duration) entries.push({ label: t(solo ? "Aktive Dauer" : "Spielzeit"), value: duration });
  if (turns !== null) entries.push({ label: t(solo ? "Züge" : "Züge am Tisch"), value: number(turns) });
  if (rolls !== null) entries.push({ label: t("Würfe"), value: number(rolls) });
  if (highestBank !== null) entries.push({ label: t("Höchste gesicherte Runde"), value: `${number(highestBank)} ${t("Punkte")}` });
  if (hotDiceComplete && hotDice !== null) entries.push({ label: t("Freie Würfe"), value: number(hotDice) });
  if (zilches !== null) entries.push({ label: t("Zilch-Runden"), value: number(zilches) });
  if (penalties > 0) entries.push({ label: t("Gesamter Abzug"), value: `−${number(penalties)} ${t("Punkte")}` });
  if (solo && soloOutcomeStatus(result) === "abandoned" && remaining !== null) {
    entries.push({ label: t("Noch fehlende Punkte"), value: `${number(remaining)} ${t("Punkte")}` });
  }
  return entries;
}

function resultMetricsMarkup(result) {
  const entries = resultMetricEntries(result);
  if (!entries.length) return "";
  return `<section class="zilch-card zilch-result-metrics" aria-labelledby="zilchResultMetricsTitle">
    <div class="zilch-result-section-heading"><div><p class="eyebrow">${escapeHtml(t("Tischbilanz"))}</p><h2 id="zilchResultMetricsTitle">${escapeHtml(t("Die Bilanz des Abends"))}</h2></div></div>
    <dl class="zilch-result-metric-list">${entries.map(entry => `<div><dt>${escapeHtml(entry.label)}</dt><dd>${escapeHtml(entry.value)}</dd></div>`).join("")}</dl>
  </section>`;
}

function resultMomentAwardMarkup(playerNameValue, award) {
  const title = localizedAchievementText(award, "title", "Zilch-Award");
  const description = localizedAchievementText(award, "description", "Zilch-Leistung");
  const icon = achievementIconKey(award);
  return `<article class="zilch-result-moment">
    <span class="zilch-result-moment__icon zilch-achievement-card__icon zilch-achievement-card__icon--${escapeHtml(icon)}" aria-hidden="true"></span>
    <div><p class="zilch-result-moment__player">${escapeHtml(playerNameValue)}</p><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p><span class="zilch-result-moment__points">${escapeHtml(achievementPointsText(award))}</span></div>
  </article>`;
}

function resultMomentRankMarkup(playerNameValue, upgrade) {
  const previous = upgrade?.previous && typeof upgrade.previous === "object" ? upgrade.previous : {};
  const current = upgrade?.current && typeof upgrade.current === "object" ? upgrade.current : {};
  const previousKey = String(previous?.key || "").trim();
  const currentKey = String(current?.key || "").trim();
  if (!previousKey || !currentKey || previousKey === currentKey) return "";
  const previousTitle = localizedAchievementValue(previous?.title_key || previous?.title || previous?.name, "Zilch-Rang");
  const currentTitle = localizedAchievementValue(current?.title_key || current?.title || current?.name, "Zilch-Rang");
  const stars = achievementRankStars(current?.stars);
  return `<article class="zilch-result-moment zilch-result-moment--rank">
    <span class="zilch-result-moment__stars" aria-hidden="true">${escapeHtml(stars)}</span>
    <div><p class="zilch-result-moment__player">${escapeHtml(playerNameValue)}</p><h3>${escapeHtml(`${t("Rangaufstieg")}: ${currentTitle}`)}</h3><p>${escapeHtml(`${previousTitle} → ${currentTitle}`)}</p></div>
  </article>`;
}

function resultMomentsMarkup(result) {
  const projection = result?.moments && typeof result.moments === "object" ? result.moments : {};
  const status = String(projection?.status || "").toLowerCase();
  // A pending achievement projection has no player action. Show real moments
  // once ready without briefly inserting a separate checking card.
  if (status !== "ready") return "";
  const moments = objectArray(projection?.participants).flatMap(participant => {
    const player = resultPlayerForId(result, participant?.participant_id);
    const playerNameValue = player ? resultPlayerName(player) : t("Spieler");
    return [
      ...objectArray(participant?.awards).map(award => resultMomentAwardMarkup(playerNameValue, award)),
      ...objectArray(participant?.rank_ups).map(upgrade => resultMomentRankMarkup(playerNameValue, upgrade)).filter(Boolean),
    ];
  });
  if (!moments.length) return "";
  return `<section class="zilch-card zilch-result-moments" aria-labelledby="zilchResultMomentsTitle">
    <div class="zilch-result-section-heading"><div><p class="eyebrow">${escapeHtml(t("Tischmomente"))}</p><h2 id="zilchResultMomentsTitle">${escapeHtml(t("Was an diesem Tisch gefeiert wurde"))}</h2></div><p>${escapeHtml(t("Ehrungen und Rangaufstiege aus genau dieser Partie."))}</p></div>
    <div class="zilch-result-moments__list">${moments.join("")}</div>
  </section>`;
}

function resultBoardCard(result, player) {
  const board = resultBoardFor(result, player);
  const history = resultBoardHistory(board).slice().reverse();
  const penalties = history.filter(entry => String(entry?.event || entry?.type || "") === "zilch" && Number(entry?.penalty ?? entry?.zilch_penalty ?? 0) > 0);
  const playerNameValue = resultPlayerName(player);
  const winner = resultWinnerIds(result).some(id => sameId(id, resultPlayerId(player)));
  const rounds = history.length;
  const rolls = history
    .map(entry => resultNonNegativeInteger(entry.rolls_used))
    .filter(value => value !== null)
    .reduce((total, value) => total + value, 0);
  const zilches = resultNonNegativeInteger(board?.zilch_count) ?? history.filter(entry => String(entry?.event || entry?.type || "") === "zilch").length;
  const penaltyTotal = resultNonNegativeInteger(board?.penalty_total) ?? penalties.reduce((total, entry) => total + Number(entry?.penalty ?? entry?.zilch_penalty ?? 0), 0);
  return `<article class="zilch-board zilch-result-board${winner ? " is-winner" : ""}">
    <header class="zilch-board-head"><div><p class="zilch-result-board__eyebrow">${escapeHtml(winner ? t("Hat den Tisch gewonnen") : t("Spielzettel"))}</p><h3>${escapeHtml(playerNameValue)}</h3></div><div class="zilch-participant-badges">${resultParticipantMeta(player)}</div></header>
    <dl>
      <div><dt>${escapeHtml(t("Gesamtpunkte"))}</dt><dd>${resultTotalFor(result, player, board)}</dd></div>
      <div><dt>${escapeHtml(t("Runden am Tisch"))}</dt><dd>${number(rounds)}</dd></div>
      <div><dt>${escapeHtml(t("Würfe"))}</dt><dd>${number(rolls)}</dd></div>
      <div><dt>${escapeHtml(t("Zilch-Runden"))}</dt><dd>${number(zilches)}</dd></div>
      ${penaltyTotal > 0 ? `<div><dt>${escapeHtml(t("Gesamter Abzug"))}</dt><dd>−${number(penaltyTotal)}</dd></div>` : ""}
    </dl>
    <details class="zilch-result-history">
      <summary><span>${escapeHtml(t("Was am Tisch geschah"))}</span><span class="zilch-result-history__count">${escapeHtml(`${number(rounds)} ${t("Runden")}`)}</span></summary>
      <ol class="zilch-result-history__list" aria-label="${escapeHtml(`${t("Was am Tisch geschah")} ${playerNameValue}`)}">${history.length
        ? history.map(entry => `<li>${escapeHtml(resultRoundHistory(entry))}</li>`).join("")
        : `<li class="zilch-muted">${escapeHtml(t("Keine Rundenhistorie verfügbar"))}</li>`}</ol>
    </details>
  </article>`;
}

function resultStartRollAttempts(result) {
  const start = result?.start_roll || result?.start_rolls || {};
  const attempts = Array.isArray(start?.attempts) ? start.attempts : Array.isArray(start) ? start : [];
  if (attempts.length) return attempts;
  if (start?.rolls && typeof start.rolls === "object") return [{ rolls: start.rolls, tied: start.tied }];
  return [];
}

function resultStartRollCard(result) {
  if (isSoloGame(result)) return "";
  const attempts = resultStartRollAttempts(result);
  if (!attempts.length) return "";
  const rows = attempts.map((attempt, attemptIndex) => {
    const rolls = attempt?.rolls && typeof attempt.rolls === "object" ? attempt.rolls : {};
    const values = Object.entries(rolls).map(([playerId, value]) => {
      const player = resultPlayerForId(result, playerId);
      const name = player ? resultPlayerName(player) : t("Spieler");
      return `<li><span>${escapeHtml(name)}</span><strong class="zilch-start-roll-value">${number(value)}</strong></li>`;
    }).join("");
    const rollValues = Object.values(rolls);
    const tied = Boolean(attempt?.tied) || (rollValues.length > 1 && new Set(rollValues.map(String)).size === 1);
    const tie = tied ? `<p class="zilch-muted">${escapeHtml(t("Gleichstand – Startwurf wiederholt"))}</p>` : "";
    return `<div class="zilch-result-start-attempt"><h3>${escapeHtml(`${t("Startwurf")} ${attempts.length > 1 ? `· ${attemptIndex + 1}` : ""}`)}</h3><ol class="zilch-start-rolls">${values}</ol>${tie}</div>`;
  }).join("");
  return `<section class="zilch-card zilch-result-start-roll" aria-labelledby="zilchResultStartRollTitle"><p class="eyebrow">${escapeHtml(t("Startwurf"))}</p><h2 id="zilchResultStartRollTitle">${escapeHtml(t("Wer den ersten Wurf hatte"))}</h2>${rows}</section>`;
}

function resultFinalRoundCard(result) {
  if (isSoloGame(result)) return "";
  const finalRound = result?.final_round || result?.outcome?.final_round || {};
  const triggeredBy = finalRound?.triggered_by || finalRound?.triggered_by_id || result?.outcome?.final_round_triggered_by;
  const replyPlayerIds = finalRound?.reply_player_ids
    || finalRound?.reply_participant_ids
    || finalRound?.completed_player_ids
    || finalRound?.participants_with_reply
    || (triggeredBy ? resultParticipants(result).map(resultPlayerId).filter(playerId => !sameId(playerId, triggeredBy)) : []);
  const hasReplyPlayers = Array.isArray(replyPlayerIds) ? replyPlayerIds.length > 0 : Boolean(replyPlayerIds);
  if (!triggeredBy && !hasReplyPlayers) return "";
  const triggerPlayer = resultPlayerForId(result, triggeredBy);
  const replyNames = (Array.isArray(replyPlayerIds) ? replyPlayerIds : [replyPlayerIds])
    .map(playerId => resultPlayerForId(result, playerId))
    .filter(Boolean)
    .map(resultPlayerName);
  const replyMarkup = replyNames.map(name => escapeHtml(name)).join(", ");
  const replySentence = replyNames.length === 1
    ? t("hat den letzten Wurf gemacht.")
    : t("haben den letzten Wurf gemacht.");
  return `<section class="zilch-card zilch-result-final-round" aria-labelledby="zilchResultFinalRoundTitle">
    <p class="eyebrow">${escapeHtml(t("Schlussrunde"))}</p>
    <h2 id="zilchResultFinalRoundTitle">${escapeHtml(t("Die letzte Runde"))}</h2>
    ${triggerPlayer ? `<p><strong>${escapeHtml(resultPlayerName(triggerPlayer))}</strong> ${escapeHtml(t("hat die letzte Runde eingeläutet."))}</p>` : ""}
    ${replyNames.length
      ? `<p><strong>${replyMarkup}</strong> ${escapeHtml(replySentence)}</p>`
      : `<p>${escapeHtml(t("Kein letzter Wurf war mehr nötig."))}</p>`}
  </section>`;
}

function resultHeadline(result) {
  if (isSoloGame(result)) return soloOutcomeLabel(result);
  if (resultIsTied(result)) return t("Gleichstand");
  const winnerIds = resultWinnerIds(result);
  const participants = resultParticipants(result);
  const cpuGame = participants.some(player => participantType(player) === "cpu");
  const cpuWon = winnerIds.some(id => participants.some(player => (
    sameId(id, resultPlayerId(player)) && participantType(player) === "cpu"
  )));
  if (cpuGame && cpuWon) return t("Der Würfelwirt gewinnt");
  if (cpuGame) return t("Sieg gegen den Würfelwirt");
  const names = participants
    .filter(player => winnerIds.some(id => sameId(id, resultPlayerId(player))))
    .map(resultPlayerName);
  return names.length ? `${names.join(", ")} ${t("gewinnt die Partie.")}` : t("Spiel beendet");
}

function resultSummary(result) {
  const solo = isSoloGame(result);
  const participants = resultParticipants(result);
  const target = resultNonNegativeInteger(result?.target_score);
  const scoreCards = participants.map(player => {
    const board = resultBoardFor(result, player);
    const winner = resultWinnerIds(result).some(id => sameId(id, resultPlayerId(player)));
    const cardLabel = winner ? t("Gewonnen") : t("Endstand");
    return `<article class="zilch-result-score${winner ? " is-winner" : ""}"><div><p>${escapeHtml(cardLabel)}</p><h3>${escapeHtml(resultPlayerName(player))}</h3>${resultParticipantMeta(player)}</div><strong>${resultTotalFor(result, player, board)}<span>${escapeHtml(t("Punkte"))}</span></strong></article>`;
  }).join("");
  return `<section class="zilch-card zilch-final-result zilch-result-summary" role="status" aria-labelledby="zilchResultTitle">
    <h2 id="zilchResultTitle" class="visually-hidden">${escapeHtml(solo ? t("Solo-Ergebnis") : t("Endstand"))}</h2>
    ${scoreCards ? `<div class="zilch-result-scoreboard" aria-label="${escapeHtml(t("Endstand"))}">${scoreCards}</div>` : ""}
    ${solo ? `<dl class="zilch-result-facts zilch-result-objective"><div><dt>${escapeHtml(t("Solo-Ziel"))}</dt><dd>${escapeHtml(target !== null ? `${soloObjectiveTitle(result)} · ${number(target)} ${t("Punkte")}` : soloObjectiveTitle(result))}</dd></div></dl>` : ""}
  </section>`;
}

function resultFactsMarkup(result) {
  const solo = isSoloGame(result);
  const target = resultNonNegativeInteger(result?.target_score);
  const gap = resultScoreGap(result);
  const duration = solo ? "" : resultDurationText(result?.duration_seconds);
  return `<section class="zilch-card zilch-result-info" aria-label="${escapeHtml(t("Partiedaten"))}"><dl class="zilch-result-facts">
    ${!solo && target !== null ? `<div><dt>${escapeHtml(t("Ziel"))}</dt><dd>${escapeHtml(`${number(target)} ${t("Punkte")}`)}</dd></div>` : ""}
    ${gap !== null ? `<div><dt>${escapeHtml(t("Vorsprung"))}</dt><dd>${escapeHtml(`${number(gap)} ${t("Punkte")}`)}</dd></div>` : ""}
    ${duration ? `<div><dt>${escapeHtml(t("Spielzeit"))}</dt><dd>${escapeHtml(duration)}</dd></div>` : ""}
    <div><dt>${escapeHtml(t("Beendet am"))}</dt><dd>${escapeHtml(formattedDateTime(result?.finished_at))}</dd></div>
  </dl></section>`;
}

function resultNextRoundLabel(result) {
  return isSoloGame(result) ? t("Neues Solo") : t("Neue Runde");
}

function resultActionsMarkup(result) {
  // The real award/rank queue still precedes result actions, without a
  // separate preparation message or dialog while its projection loads.
  if (state.awardPresentationActive) return "";
  return `<nav class="zilch-result-actions" aria-label="${escapeHtml(t("Nächster Schritt"))}">
    <button type="button" class="button-link zilch-result-actions__new-round" data-zilch-new-round>${escapeHtml(resultNextRoundLabel(result))}</button>
    <a class="button-link zilch-result-actions__lobby" href="${escapeHtml(zilchPath("/"))}">${escapeHtml(t("Zur Zilch-Lobby"))}</a>
  </nav>`;
}

function bindResultActions(result) {
  content?.querySelector("[data-zilch-new-round]")?.addEventListener("click", event => {
    void createNewZilchRound(result, event.currentTarget);
  });
}

function resultDurationFromSnapshot(snapshot) {
  const started = new Date(snapshot?._started_at || "").getTime();
  const finished = new Date(snapshot?._finished_at || "").getTime();
  return Number.isFinite(started) && Number.isFinite(finished) && finished >= started
    ? Math.floor((finished - started) / 1_000)
    : undefined;
}

function terminalResultRecord(snapshot) {
  const participants = snapshotParticipants(snapshot).map(participant => ({
    ...participant,
    participant_id: resultPlayerId(participant),
    display_name: resultPlayerName(participant),
    participant_type: participantType(participant),
  }));
  return {
    game_id: String(snapshot?._id || gameId || ""),
    game_name: String(snapshot?._name || "Zilch"),
    play_mode: zilchPlayMode(snapshot),
    mode: String(snapshot?._mode || ""),
    target_score: snapshot?._target_score,
    was_locked: Boolean(snapshot?.locked),
    started_at: snapshot?._started_at,
    finished_at: snapshot?._finished_at,
    duration_seconds: resultDurationFromSnapshot(snapshot),
    participants,
    boards: snapshot?._zilch_boards || {},
    totals: snapshot?._total_points || {},
    objective: snapshot?._zilch_solo_objective || {},
    outcome: snapshot?._zilch_outcome || {},
    metrics: snapshot?._zilch_solo_metrics || snapshot?._zilch_metrics || {},
    start_roll: snapshot?._zilch_start_roll || {},
    final_round: snapshot?._zilch_final_round || {},
  };
}

function renderResultContent(result) {
  if (!content) return;
  // Award acknowledgements can refresh the result while its report is read.
  const detailsOpen = content.querySelector(".zilch-result-details")?.open === true;
  notebookResizeObserver?.disconnect();
  const participants = resultParticipants(result);
  const solo = isSoloGame(result);
  const gameName = String(result?.game_name || result?.name || "Zilch");
  document.title = `${gameName} – ${t("Zilch-Ergebnis")}`;
  content.innerHTML = `<div class="zilch-result-overview">
    <section class="zilch-game-head zilch-result-head">
      <div><p class="eyebrow">${escapeHtml(solo ? t("Solo-Ergebnis") : t("Der Tisch ist abgerechnet"))}</p><h1>${escapeHtml(resultHeadline(result))}</h1><p class="zilch-result-head__meta"><strong>${escapeHtml(gameName)}</strong> · ${escapeHtml(resultModeLabel(result))}</p></div>
    </section>
    ${resultSummary(result)}
    ${resultActionsMarkup(result)}
    </div>
    <details class="zilch-result-details"${detailsOpen ? " open" : ""}>
      <summary class="button-link"><span>${escapeHtml(t("Details zur Partie"))}</span><span class="zilch-result-details__arrow" aria-hidden="true">›</span></summary>
      <div class="zilch-result-details__body">
        ${resultFactsMarkup(result)}
        ${resultMetricsMarkup(result)}
        ${resultMomentsMarkup(result)}
        <section class="zilch-board-grid zilch-result-board-grid${solo ? " zilch-result-board-grid--solo" : ""}" aria-label="${escapeHtml(t("Zilch-Ergebnisboards"))}">${participants.map(player => resultBoardCard(result, player)).join("") || `<p class="zilch-muted">${escapeHtml(t("Keine Teilnehmerdaten verfügbar"))}</p>`}</section>
        ${resultStartRollCard(result)}
        ${resultFinalRoundCard(result)}
      </div>
    </details>`;
  bindResultActions(result);
}

function prepareTerminalResultChrome() {
  root?.classList.remove("zilch-shell--game");
  root?.querySelector("[data-zilch-game-chat]")?.remove();
  state.chatOpen = false;
  document.getElementById("zilchRoomContext")?.setAttribute("hidden", "");
  document.getElementById("zilchLeaveGameBtn")?.setAttribute("hidden", "");
  document.getElementById("zilchRoomRules")?.setAttribute("hidden", "");
  document.getElementById("zilchShareGameBtn")?.setAttribute("hidden", "");
  document.querySelector("[data-zilch-abandon-solo-header]")?.remove();
}

function renderTerminalResultScreen(snapshot) {
  const result = terminalResultRecord(snapshot);
  state.result = result;
  prepareTerminalResultChrome();
  renderResultContent(result);
}

async function fetchZilchResult(id) {
  const response = await fetch(`/api/zilch/results/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  return resultRecord(payload);
}

async function renderResult() {
  if (!content || !resultId) return;
  renderNotice("Zilch-Ergebnis wird geladen …");
  try {
    const result = await fetchZilchResult(resultId);
    if (!result || resultIdFor(result) !== resultId) {
      renderNotice("Zilch-Ergebnis nicht verfügbar.", { kind: "error" });
      return;
    }
    state.result = result;
    renderResultContent(result);
  } catch (_) {
    // The server intentionally answers participant-scoped result access with an opaque
    // failure; preserve that non-disclosing behaviour in the view as well.
    renderNotice("Zilch-Ergebnis nicht verfügbar.", { kind: "error" });
  }
}

function diePips(value, index) {
  const positions = {
    1: [[50, 50]],
    2: [[28, 28], [72, 72]],
    3: [[28, 28], [50, 50], [72, 72]],
    4: [[28, 28], [72, 28], [28, 72], [72, 72]],
    5: [[28, 28], [72, 28], [50, 50], [28, 72], [72, 72]],
    6: [[28, 28], [28, 50], [28, 72], [72, 28], [72, 50], [72, 72]],
  };
  const dots = (positions[value] || []).map(([x, y]) => `<circle cx="${x}" cy="${y}" r="11.2"></circle>`).join("");
  const mark = value
    ? `<g class="zilch-die__pips">${dots}</g>`
    : '<path class="zilch-die__dash" d="M35 50h30" />';
  const gradientId = `zilchDieFace${index}`;
  return `<svg class="zilch-die__face" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><defs><linearGradient id="${gradientId}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#63391f"/><stop offset=".42" stop-color="#321a0f"/><stop offset="1" stop-color="#160b07"/></linearGradient></defs><rect class="zilch-die__body" x="5" y="5" width="90" height="90" rx="18" fill="url(#${gradientId})" stroke="#d7a64c" stroke-width="3.5"/><path class="zilch-die__highlight" d="M22 13h53c7 0 12 5 13 11"/><path class="zilch-die__shade" d="M88 73c0 9-6 15-15 15H27"/>${mark}</svg>`;
}

function holdDraftKey(turnState) {
  return [turnState?.turn_id || "", turnState?.version || "", turnState?.roll_id || ""].join(":");
}

function normalizedIndices(indices) {
  return [...new Set((Array.isArray(indices) ? indices : []).map(Number).filter(Number.isInteger))].sort((first, second) => first - second);
}

function draftHoldIndices(turnState) {
  const key = holdDraftKey(turnState);
  return state.draftHoldKey === key ? state.draftHoldIndices : [];
}

function setDraftHoldIndices(turnState, indices) {
  state.draftHoldKey = holdDraftKey(turnState);
  state.draftHoldIndices = normalizedIndices(indices);
}

function sharedDraftHoldIndices(snapshot, turnState) {
  const preview = snapshot?._zilch_draft_preview;
  if (
    !preview
    || !turnState?.can_select_hold
    || !sameId(preview.player_id, snapshot?._turn?.player_id)
    || Number(preview.turn_id) !== Number(turnState?.turn_id)
    || Number(preview.version) !== Number(turnState?.version)
    || Number(preview.roll_id) !== Number(turnState?.roll_id)
  ) return [];
  const raw = preview.dice_indices;
  if (!Array.isArray(raw) || raw.some(index => !Number.isInteger(index))) return [];
  const indices = normalizedIndices(raw);
  return indices.length === raw.length ? indices : [];
}

function visibleDraftHoldIndices(snapshot, turnState, isMyTurn) {
  return isMyTurn ? draftHoldIndices(turnState) : sharedDraftHoldIndices(snapshot, turnState);
}

function restoreOwnDraftPreview(snapshot) {
  const turnState = snapshot?._zilch_turn_state;
  if (spectatorRoute || !turnState?.can_select_hold || !localPlayerIs(snapshot, snapshot?._turn?.player_id)) return;
  if (state.draftHoldKey === holdDraftKey(turnState)) return;
  setDraftHoldIndices(turnState, sharedDraftHoldIndices(snapshot, turnState));
}

function publishDraftPreview(turnState, indices) {
  if (!turnState?.can_select_hold || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  state.socket.send(JSON.stringify({
    action: "zilch_preview_selection",
    turn_id: turnState.turn_id,
    version: turnState.version,
    roll_id: turnState.roll_id,
    dice_indices: normalizedIndices(indices),
  }));
}

function sameIndices(first, second) {
  const left = normalizedIndices(first);
  const right = normalizedIndices(second);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function draftCanContain(options, indices) {
  return options.some(option => {
    const candidate = normalizedIndices(option?.dice_indices);
    return indices.every(index => candidate.includes(index));
  });
}

function exactOptionForDraft(options, indices) {
  if (!indices.length) return null;
  return orderedQuickHolds(options).find(option => sameIndices(option?.dice_indices, indices)) || null;
}

function combinedScoringOption(options) {
  // The server enumerates every valid non-overlapping scoring selection. The
  // union of all scoreable dice is therefore safe only when it is also one of
  // those exact, server-authoritative options.
  const scoreable = normalizedIndices((Array.isArray(options) ? options : []).flatMap(option => option?.dice_indices || []));
  return scoreable.length ? exactOptionForDraft(options, scoreable) : null;
}

function normalizedDraftAfterRemoval(options, remainingIndices) {
  const remaining = normalizedIndices(remainingIndices);
  if (!remaining.length || exactOptionForDraft(options, remaining)) return remaining;
  const validSubsets = orderedQuickHolds(options).filter(option => (
    normalizedIndices(option?.dice_indices).every(index => remaining.includes(index))
  ));
  validSubsets.sort((first, second) => (
    normalizedIndices(second?.dice_indices).length - normalizedIndices(first?.dice_indices).length
    || Number(second?.points || 0) - Number(first?.points || 0)
    || String(first?.id || "").localeCompare(String(second?.id || ""))
  ));
  return normalizedIndices(validSubsets[0]?.dice_indices);
}

function dieState(index, value, turnState, quickHolds, draft) {
  const held = Array.isArray(turnState?.held_dice_indices) && turnState.held_dice_indices.includes(index);
  const serverScoring = quickHolds.some(option => Array.isArray(option.dice_indices) && option.dice_indices.includes(index));
  const selected = draft.includes(index);
  if (!value) return "zilch-die--unrolled";
  if (held) return "zilch-die--held zilch-die--unavailable";
  if (selected) return "zilch-die--selected";
  if (turnState?.phase === "awaiting_hold" && !serverScoring) return "zilch-die--non-scoring";
  return "zilch-die--available";
}

function dieDescription(index, value, turnState, quickHolds, draft) {
  const held = Array.isArray(turnState?.held_dice_indices) && turnState.held_dice_indices.includes(index);
  const selected = draft.includes(index);
  const scoreable = quickHolds.some(option => Array.isArray(option.dice_indices) && option.dice_indices.includes(index));
  const stateLabel = turnState?.phase === "zilch_reveal"
    ? t("Letzter Zilch-Wurf")
    : !value
    ? t("Noch nicht gewürfelt")
    : held
      ? t("Verbindlich gehalten")
      : selected
        ? t("Ausgewählt – noch änderbar")
        : turnState?.phase === "awaiting_hold" && !scoreable
          ? t("Nicht wertend")
          : t("Verfügbar");
  const valueLabel = value ? `${t("zeigt")} ${value}` : t("Noch nicht gewürfelt");
  return `${t("Würfel")} ${index + 1}: ${valueLabel}. ${stateLabel}.`;
}

function rollActionLabel(turnState) {
  return turnState?.phase === "awaiting_hold"
    ? t("Weiterwürfeln")
    : turnState?.confirmation_required
      ? t("Bestätigen")
      : turnState?.rolls_used
        ? t("Weiterwürfeln")
        : t("Würfeln");
}

function diceDisplay(snapshot) {
  if (Array.isArray(state.terminalRollMoment?.dice)) return { source: "terminal", ...state.terminalRollMoment };
  const revealMoment = state.zilchMoment?.phase === "reveal" ? state.zilchMoment : null;
  if (Array.isArray(revealMoment?.rolledDice)) return { source: "reveal", dice: revealMoment.rolledDice, heldDiceIndices: revealMoment.heldDiceIndices };
  const currentDice = Array.isArray(snapshot._dice) ? snapshot._dice.slice(0, 6) : [0, 0, 0, 0, 0, 0];
  const retainedRack = snapshot?._zilch_last_zilch_dice;
  const retainedDice = Array.isArray(retainedRack?.dice) ? retainedRack.dice.map(Number) : [];
  if (currentDice.every(value => !Number(value))
    && retainedDice.length === 6
    && retainedDice.every(value => Number.isInteger(value) && value >= 1 && value <= 6)) {
    return { source: "retained", dice: retainedDice, heldDiceIndices: normalizedIndices(retainedRack.held_dice_indices), playerId: retainedRack.player_id };
  }
  return { source: "current", dice: currentDice };
}

function diceRack(snapshot, turnState, quickHolds, isMyTurn, canInteract, display) {
  const revealMoment = display.source === "reveal";
  const hasRetainedZilchRack = display.source === "retained";
  const dice = display.dice.slice(0, 6);
  while (dice.length < 6) dice.push(0);
  const displayTurnState = display.source === "terminal" || revealMoment
    ? { ...turnState, phase: "awaiting_hold", held_dice_indices: display.heldDiceIndices }
    : hasRetainedZilchRack
      ? { ...turnState, phase: "zilch_reveal", held_dice_indices: display.heldDiceIndices }
    : turnState;
  const displayQuickHolds = revealMoment || hasRetainedZilchRack ? [] : quickHolds;
  const displayDraft = revealMoment || hasRetainedZilchRack
    ? []
    : visibleDraftHoldIndices(snapshot, turnState, isMyTurn);
  const rolling = state.pendingAction === "zilch_roll_dice";
  const motion = activeDiceMotion();
  const elapsed = motion ? Math.max(0, performance.now() - motion.startedAt) : 0;
  return `<div class="zilch-dice${rolling ? " is-rolling" : ""}${motion ? " is-landing" : ""}${revealMoment ? " is-zilch-reveal" : ""}${hasRetainedZilchRack ? " is-zilch-retained" : ""}" style="--zilch-roll-elapsed:-${elapsed}ms" aria-label="${escapeHtml(t("Sechs Würfel"))}" aria-busy="${rolling ? "true" : "false"}">${dice.map((die, index) => {
    const baseLabel = dieDescription(index, die, displayTurnState, displayQuickHolds, displayDraft);
    const label = hasRetainedZilchRack ? `${t("Letzter Zilch-Wurf")}. ${baseLabel}` : baseLabel;
    const held = Array.isArray(displayTurnState?.held_dice_indices) && displayTurnState.held_dice_indices.includes(index);
    const scoreable = displayQuickHolds.some(option => Array.isArray(option.dice_indices) && option.dice_indices.includes(index));
    const selectable = Boolean(!revealMoment && !hasRetainedZilchRack && canInteract && displayTurnState?.can_select_hold && die && !held && scoreable && !snapshot._paused && !snapshot._finished && !state.pendingAction);
    const rollable = Boolean(!revealMoment && !hasRetainedZilchRack && canInteract && displayTurnState?.can_roll && !die && !snapshot._paused && !snapshot._finished && !state.pendingAction);
    const classes = `zilch-die ${dieState(index, die, displayTurnState, displayQuickHolds, displayDraft)}${hasRetainedZilchRack ? " zilch-die--zilch-retained" : ""}${state.pendingAction ? " zilch-die--pending" : ""}`;
    const face = diePips(die, index);
    return selectable
      ? `<button type="button" class="${classes}" style="--die-index:${index}" data-zilch-die-index="${index}" aria-keyshortcuts="${index + 1}" aria-pressed="${displayDraft.includes(index) ? "true" : "false"}" aria-label="${escapeHtml(label)}">${face}</button>`
      : rollable
        ? `<button type="button" class="${classes}" style="--die-index:${index}" data-zilch-roll-die-index="${index}" aria-label="${escapeHtml(`${label} ${rollActionLabel(displayTurnState)}.`)}">${face}</button>`
      : `<span class="${classes}" style="--die-index:${index}" role="img" aria-label="${escapeHtml(label)}">${face}</span>`;
  }).join("")}</div>`;
}

function optionTitle(option) {
  if (!option || typeof option !== "object") return t("Wertung");
  return localizedServerMessage(
    option.label_key,
    { ...(option.label_params || {}), points: number(option.points) },
    t("Wertung"),
  );
}

function compactOptionTitle(option) {
  const values = Array.isArray(option?.dice_values)
    ? option.dice_values.map(Number).filter(value => Number.isInteger(value) && value >= 1 && value <= 6)
    : [];
  const face = values[0];
  if (face && values.length && values.every(value => value === face)) {
    const count = values.length;
    const english = String(window.ZDWA_I18N?.getLanguage?.() || document.documentElement.lang || "de").startsWith("en");
    if (english) {
      const names = { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six" };
      const singular = names[face] || String(face);
      const plural = `${singular}s`;
      return `${count} ${count === 1 ? singular : plural}`;
    }
    const name = face === 1 ? "Einser" : face === 5 ? "Fünfer" : `${face}er`;
    return `${count} ${name}`;
  }
  return optionTitle(option).replace(/\s*·\s*[+−-]?[\d'’.,\s]+$/, "").trim();
}

function orderedQuickHolds(options) {
  return [...options].sort((first, second) => (
    Number(Boolean(second.all_available_dice)) - Number(Boolean(first.all_available_dice))
    || Number(Boolean(second.hot_dice)) - Number(Boolean(first.hot_dice))
    || Number(second.points || 0) - Number(first.points || 0)
  ));
}

function isLeanRecommendation(option) {
  const components = Array.isArray(option?.components) ? option.components : [];
  if (components.length <= 1) return true;
  const componentTypes = components.map(component => String(component?.combination_type || ""));
  return componentTypes.length > 0
    && (componentTypes.every(type => type === "single_one") || componentTypes.every(type => type === "single_five"));
}

function recommendationOptions(snapshot, options, draft) {
  const dice = Array.isArray(snapshot?._dice) ? snapshot._dice : [];
  const unique = [];
  const signatures = new Set();
  const source = options.filter(option => (
    optionMatchesDraft(option, draft)
    && (isLeanRecommendation(option) || sameIndices(option?.dice_indices, draft))
  ));
  for (const option of source) {
    const values = normalizedIndices(option?.dice_indices).map(index => Number(dice[index] || 0)).sort((a, b) => a - b);
    const signature = [
      Number(option?.points || 0),
      option?.combination_type || "",
      Number(Boolean(option?.hot_dice)),
      Number(Boolean(option?.all_available_dice)),
      values.join(","),
    ].join("|");
    if (signatures.has(signature)) continue;
    signatures.add(signature);
    unique.push(option);
  }
  unique.sort((first, second) => {
    const firstExact = Number(sameIndices(first?.dice_indices, draft));
    const secondExact = Number(sameIndices(second?.dice_indices, draft));
    const firstExtra = normalizedIndices(first?.dice_indices).length - draft.length;
    const secondExtra = normalizedIndices(second?.dice_indices).length - draft.length;
    return secondExact - firstExact
      || (draft.length ? firstExtra - secondExtra : 0)
      || Number(Boolean(second?.hot_dice)) - Number(Boolean(first?.hot_dice))
      || Number(Boolean(second?.all_available_dice)) - Number(Boolean(first?.all_available_dice))
      || Number(second?.points || 0) - Number(first?.points || 0);
  });
  if (unique.length <= ZILCH_RECOMMENDATION_SHORTCUTS.length) return unique;

  // Keep the thumb rail focussed on one clear, holdable group per card.
  // Reserve room for the selected draft, a free roll, and both single-die
  // families before filling the remaining bounded slots.
  const reserved = [];
  const reserve = predicate => {
    const option = unique.find(predicate);
    if (option && !reserved.includes(option)) reserved.push(option);
  };
  reserve(option => sameIndices(option?.dice_indices, draft));
  reserve(option => Boolean(option?.hot_dice || option?.all_available_dice));
  reserve(option => option?.combination_type === "single_one");
  reserve(option => option?.combination_type === "single_five");
  for (const option of unique) {
    if (reserved.length >= ZILCH_RECOMMENDATION_SHORTCUTS.length) break;
    if (!reserved.includes(option)) reserved.push(option);
  }
  const rank = new Map(unique.map((option, index) => [option, index]));
  return reserved.sort((first, second) => rank.get(first) - rank.get(second));
}

function optionMatchesDraft(option, indices) {
  const selected = normalizedIndices(indices);
  const candidate = normalizedIndices(option?.dice_indices);
  return selected.every(index => candidate.includes(index));
}

function recommendationPreview(snapshot, option, recommendationIndex) {
  const values = normalizedIndices(option.dice_indices).map(index => Number(snapshot._dice?.[index]))
    .filter(value => Number.isInteger(value) && value >= 1 && value <= 6).sort((a, b) => a - b);
  if (!values.length) return "";
  const sameFace = values.every(value => value === values[0]);
  const dice = sameFace ? values.slice(0, 1) : values;
  return `<span class="zilch-recommendation__visual${sameFace ? " is-single-face" : " is-dice-group"}${values.length === 6 && !sameFace ? " is-six-dice" : ""}" aria-hidden="true" data-zilch-preview-values="${values.join(",")}">${dice.map((value, index) => diePips(value, `recommendation-${recommendationIndex}-${index}`)).join("")}${sameFace && values.length > 1 ? `<b class="zilch-recommendation__count">×${values.length}</b>` : ""}</span>`;
}

function recommendationCards(snapshot, turnState, isMyTurn, canInteract) {
  const options = Array.isArray(snapshot._zilch_quick_holds) ? snapshot._zilch_quick_holds : [];
  const selectable = Boolean(canInteract && turnState?.can_select_hold && !snapshot._paused && !snapshot._finished && !state.pendingAction);
  if (!options.length) return "";
  // The server validates and broadcasts the active player's reversible draft
  // for the other live viewers. The active player still renders immediately
  // from their local copy while the round remains fully uncommitted.
  const draft = visibleDraftHoldIndices(snapshot, turnState, isMyTurn);
  const recommendations = recommendationOptions(snapshot, orderedQuickHolds(options), draft);
  if (!recommendations.length) return "";
  return `<div class="zilch-recommendations__rail"><ol class="zilch-recommendations__list">${recommendations.map((option, index) => {
    const selected = sameIndices(option.dice_indices, draft);
    const hotDice = Boolean(option.hot_dice);
    const label = compactOptionTitle(option);
    const shortcut = ZILCH_RECOMMENDATION_SHORTCUTS[index];
    const accessibleLabel = `+${number(option.points)} ${label}${hotDice ? ` · ${t("Freier Wurf")}` : ""}`;
    return `<li><button type="button" class="zilch-recommendation${selected ? " is-selected" : ""}${hotDice ? " is-hot" : ""}${Number(option.points) >= 1000 ? " is-high-value" : ""}${isMyTurn ? "" : " is-viewing"}" data-zilch-recommendation="${escapeHtml(option.id)}" data-zilch-shortcut="${shortcut}" ${selectable ? "" : "disabled"}${selectable ? ` aria-keyshortcuts="${shortcut}"` : ""} aria-label="${escapeHtml(accessibleLabel)}" aria-pressed="${selected ? "true" : "false"}">
      <strong aria-hidden="true">${selected ? "✓ " : ""}+${number(option.points)}</strong><span class="zilch-recommendation__label" aria-hidden="true">${escapeHtml(label)}</span>${recommendationPreview(snapshot, option, index)}${selectable ? `<kbd class="zilch-recommendation__shortcut" aria-hidden="true">${shortcut.toUpperCase()}</kbd>` : ""}
    </button></li>`;
  }).join("")}</ol>
  </div>`;
}

function turnScoreMarkup(snapshot, turnState, quickHolds, isMyTurn, canInteract) {
  // ``round_points`` contains every already committed hold. A draft is not
  // yet authoritative, so only the exact server option selected in the draft
  // may be added to the visible total. Never prefill it from the combined
  // action: that would show points the player has not chosen to hold.
  if (!turnState || snapshot?._finished || snapshot?._paused || state.zilchMoment) return "";
  // The opponent gets the same current-roll tile, including the active
  // player's server-validated display draft. It remains an uncommitted hold.
  const draft = visibleDraftHoldIndices(snapshot, turnState, isMyTurn);
  const heldPoints = Math.max(0, Number(turnState.round_points) || 0);
  const combined = combinedScoringOption(quickHolds);
  const selected = exactOptionForDraft(quickHolds, draft);
  const selectedPoints = Math.max(0, Number(selected?.points) || 0);
  const potential = heldPoints + selectedPoints;
  const activePlayer = playerForId(snapshot, snapshot?._turn?.player_id);
  const writtenPoints = Number(snapshot?._zilch_boards?.[activePlayer?.id || snapshot?._turn?.player_id]?.total_points) || 0;
  const totalIfBanked = writtenPoints + potential;
  // Keep the all-scoreable action reachable on a fresh roll, while showing a
  // truthful zero until the player actually selects a valid hold.
  if (!potential && !combined) return "";
  const selectable = Boolean(
    combined
    && canInteract
    && turnState?.can_select_hold
    && !state.pendingAction,
  );
  const combinedSelected = Boolean(combined && sameIndices(combined.dice_indices, draft));
  const freeRoll = Boolean(combined?.hot_dice);
  // A named all-dice special (for example three pairs) is more useful than
  // the generic combined-score label. Ordinary mixed holds retain that label.
  const combinedLabel = freeRoll && combined?.combination_type !== "combined"
    ? compactOptionTitle(combined)
    : t("Alle Punktewürfel");
  const accessibleLabel = `${combinedLabel}: +${number(combined?.points)}${freeRoll ? ` · ${t("Freier Wurf")}` : ""}`;
  return `<div class="zilch-play-layout__current-score"><section class="zilch-turn-score${isMyTurn ? "" : " is-viewing"}" aria-live="polite" aria-label="${escapeHtml(t("Aktueller Wurf"))}">
    <span>${escapeHtml(t("Aktueller Wurf"))}</span>
    <strong>${escapeHtml(number(potential))}</strong>
    <small class="zilch-turn-score__breakdown"><span>${escapeHtml(t("Bisher gehalten"))}: ${escapeHtml(number(heldPoints))}</span><span>${escapeHtml(t("Aktuell gehalten"))}: ${escapeHtml(number(selectedPoints))}</span></small>
    <small class="zilch-turn-score__bank-total"><span>${escapeHtml(t("Stand beim Sichern"))}</span><b data-zilch-bank-total="${totalIfBanked}">${escapeHtml(number(totalIfBanked))}</b></small>
  </section></div>${combined ? `<div class="zilch-play-layout__combined-score"><button type="button" class="zilch-combined-score${combinedSelected ? " is-selected" : ""}${freeRoll ? " is-hot" : ""}${isMyTurn ? "" : " is-viewing"}" data-zilch-combined-score ${selectable ? "" : "disabled"} aria-label="${escapeHtml(accessibleLabel)}" aria-pressed="${combinedSelected ? "true" : "false"}">
    <span aria-hidden="true">${escapeHtml(combinedLabel)}</span><strong aria-hidden="true">+${escapeHtml(number(combined.points))}</strong>${freeRoll ? `<span class="zilch-combined-score__stamp" aria-hidden="true"><strong>${escapeHtml(t("Freier Wurf!"))}</strong></span>` : ""}
  </button></div>` : ""}`;
}

function waitingRoomPanel(snapshot) {
  if (isSoloGame(snapshot)) return "";
  if (snapshot?._started || snapshot?._finished) return "";
  const participants = snapshotParticipants(snapshot);
  const expected = Number(snapshot?._expected_participants || snapshot?._expected || 2);
  const invite = canRequestZilchGameInvite(snapshot, { inRoom: true }) ? zilchGameInviteButtonMarkup(gameId) : "";
  const playerRows = participants.map(player => `<li><span>${playerCollectionMarkup(player, { showAdminBadge: true, avatarKey: JSON.stringify(["waiting-player", player.id]) })} ${participantMeta(player, { compact: true })}</span><strong>${escapeHtml(participantStatusLabel(player))}</strong></li>`).join("");
  return `<section class="zilch-card zilch-start-roll" aria-labelledby="zilchWaitingRoomTitle">
    <p class="eyebrow">${escapeHtml(t("Wartesaal"))}</p>
    <h2 id="zilchWaitingRoomTitle">${escapeHtml(t("Bereit für den Startwurf"))}</h2>
    <p>${escapeHtml(participants.length < expected
      ? t("Sobald ihr zu zweit seid, bestimmt ein Startwurf, wer beginnt.")
      : t("Beide Teilnehmer sind da. Der Startwurf wird vorbereitet."))}</p>
    <ol class="zilch-start-rolls">${playerRows || `<li class="zilch-muted">${escapeHtml(t("Noch keine Spieler"))}</li>`}</ol>
    <p class="zilch-muted">${escapeHtml(`${t("Teilnehmer")}: ${participants.length}/${expected}`)}</p>
    ${invite}
  </section>`;
}

function openingRollPanel(snapshot) {
  if (isSoloGame(snapshot)) return "";
  const start = snapshot._zilch_start_roll;
  if (!snapshot._started || !start) return "";
  const moment = state.startRollMoment;
  // Only a live transition gets a brief result view. Rejoining an already
  // running game must not replay an obsolete opening roll.
  if (start.phase === "resolved" && !moment) return "";
  const playerIds = moment?.playerIds || (Array.isArray(start.player_ids) ? start.player_ids : []);
  const pending = moment ? [] : (Array.isArray(start.pending_player_ids) ? start.pending_player_ids : []);
  const rolls = moment?.rolls || start.rolls || {};
  const ownParticipantId = localParticipantId(snapshot);
  const humanTurn = Boolean(ownParticipantId && pending.some(playerId => sameId(playerId, ownParticipantId)));
  const cpuPending = pending.some(playerId => isCpuParticipant(participantForId(snapshot, playerId)));
  const disabled = Boolean(moment) || !humanTurn || snapshot._paused || Boolean(state.pendingAction);
  const attemptRows = playerIds.map((playerId, index) => {
    const player = playerForId(snapshot, playerId);
    const rolled = Number(rolls[playerId] || 0);
    const motion = state.startRollMotions.get(String(playerId));
    const elapsed = motion ? Math.max(0, performance.now() - motion.startedAt) : ZILCH_ROLL_REVEAL_DURATION_MS;
    const animating = elapsed < ZILCH_ROLL_REVEAL_DURATION_MS;
    const result = rolled >= 1 && rolled <= 6
      ? `<span class="zilch-start-roll-die${animating ? " is-landing" : ""}" style="--zilch-roll-elapsed:-${elapsed}ms" data-start-roll-value="${rolled}" role="img" aria-label="${escapeHtml(`${t("Würfel")}: ${rolled}`)}">${diePips(rolled, `opening-${index}`)}</span>`
      : `<strong>${escapeHtml(t("wartet"))}</strong>`;
    return `<li data-start-roll-player="${escapeHtml(playerId)}"><span>${playerCollectionMarkup(player, { showAdminBadge: true, avatarKey: JSON.stringify(["start-roll", playerId]) })} ${participantMeta(player, { compact: true })}</span>${result}</li>`;
  }).join("");
  const priorTie = start.tied ? `<p class="zilch-event zilch-event--zilch">${escapeHtml(t("Gleichstand beim Startwurf – beide würfeln erneut."))}</p>` : "";
  const resultMessage = moment && !moment.tied
    ? `<p role="status">${escapeHtml(interpolated("{player} beginnt.", { player: playerForId(snapshot, moment.winnerId)?.name || t("Spieler") }))}</p>`
    : "";
  return `<section class="zilch-card zilch-start-roll" ${moment ? 'data-start-roll-result' : ""} aria-labelledby="zilchStartRollTitle">
      <p class="eyebrow">${escapeHtml(t("Startwurf"))}</p>
      <h2 id="zilchStartRollTitle">${escapeHtml(moment ? (moment.tied ? t("Gleichstand") : t("Startwurf abgeschlossen")) : t("Wer höher würfelt, beginnt."))}</h2>
      <p>${escapeHtml(t("Beide würfeln einmal. Bei Gleichstand wird wiederholt."))}</p>
      ${priorTie}
      <ol class="zilch-start-rolls">${attemptRows}</ol>
      ${resultMessage}
      <button type="button" data-zilch-start-roll aria-keyshortcuts="Space" ${disabled ? "disabled" : ""}>${escapeHtml(moment ? t("Startwurf abgeschlossen") : humanTurn ? t("Startwurf ausführen") : cpuPending ? t("Der Würfelwirt würfelt um den Start …") : t("Warte auf den anderen Startwurf"))}</button>
  </section>`;
}

function clearStartRollMoment() {
  window.clearTimeout(state.startRollMomentTimer);
  state.startRollMoment = null;
  state.startRollMomentTimer = null;
}

function beginStartRollMoment(previousSnapshot, snapshot, incomingEvent) {
  if (snapshot?._paused || snapshot?._finished || snapshot?._aborted) {
    clearStartRollMoment();
    return;
  }
  const previous = previousSnapshot?._zilch_start_roll;
  const next = snapshot?._zilch_start_roll;
  if (previous?.phase !== "awaiting_rolls" || !next || isSoloGame(snapshot)) return;
  const eventType = String(incomingEvent?.type || "");
  const playerId = String(incomingEvent?.player_id || "");
  if (["start_roll", "start_roll_tie", "start_roll_resolved"].includes(eventType) && playerId) {
    const key = JSON.stringify([playerId, incomingEvent?.attempt, next.version, incomingEvent?.value]);
    if (state.startRollMotions.get(playerId)?.key !== key && Number(next.version) !== Number(previous.version)) {
      state.startRollMotions.set(playerId, { key, startedAt: performance.now() });
    }
  }
  const attempts = Array.isArray(next.attempts) ? next.attempts : [];
  const resolved = next.phase === "resolved";
  const tied = next.phase === "awaiting_rolls" && next.tied && (
    Number(next.attempt) > Number(previous.attempt || 1)
    || attempts.length > (previous.attempts?.length || 0)
  );
  if (!resolved && !tied) return;
  // A reconnect may skip the opening result and already contain a later
  // turn. Only present the current event, never revive a missed old result.
  if (eventType !== (resolved ? "start_roll_resolved" : "start_roll_tie")) return;
  const playerIds = Array.isArray(next.player_ids) ? next.player_ids : [];
  const rolls = resolved ? next.rolls : attempts.at(-1)?.rolls;
  if (playerIds.length !== 2 || !playerIds.every(id => (
    Number.isInteger(rolls?.[id]) && rolls[id] >= 1 && rolls[id] <= 6
  ))) return;
  clearStartRollMoment();
  state.startRollMoment = { playerIds: [...playerIds], rolls: { ...rolls }, winnerId: next.winner_id, tied };
  state.startRollMomentTimer = window.setTimeout(() => {
    clearStartRollMoment();
    // Do not restore a saved snapshot here: newer socket frames and chat
    // remain authoritative throughout this presentation-only reading pause.
    if (!state.stopped && state.game) renderGameState();
  }, ZILCH_START_ROLL_RESULT_DURATION_MS);
}

function finalResultActions(resultLink) {
  if (spectatorRoute) {
    return `<div class="zilch-final-actions" role="group" aria-label="${escapeHtml(t("Nächster Schritt"))}">
      <a class="zilch-final-action zilch-final-action--quiet" href="${escapeHtml(zilchPath("/"))}">${escapeHtml(t("Zur Zilch-Lobby"))}</a>
    </div>`;
  }
  if (state.awardPresentationActive) return "";
  return `<div class="zilch-final-actions" role="group" aria-label="${escapeHtml(t("Nächster Schritt"))}">
    <button type="button" class="zilch-final-action zilch-final-action--primary" data-zilch-new-round>${escapeHtml(t("Neue Runde"))}</button>
    ${resultLink}
    <a class="zilch-final-action zilch-final-action--quiet" href="${escapeHtml(zilchPath("/"))}">${escapeHtml(t("Zur Zilch-Lobby"))}</a>
  </div>`;
}

function abortedGameTitle(snapshot) {
  return snapshot?._abort_reason === "inactivity_timeout"
    ? t("Partie wegen langer Pause beendet")
    : t("Partie abgebrochen");
}

function abortedGameDetail(snapshot) {
  return snapshot?._abort_reason === "inactivity_timeout"
    ? t("Nach einer Stunde ohne Aktivität wurde diese Partie abgebrochen.")
    : t("Diese Partie wurde abgebrochen.");
}

function abortedGameActions() {
  return `<div class="zilch-final-actions" role="group" aria-label="${escapeHtml(t("Nächster Schritt"))}">
    <a class="zilch-final-action zilch-final-action--primary" href="${escapeHtml(zilchPath("/"))}">${escapeHtml(t("Zur Zilch-Lobby"))}</a>
  </div>`;
}

function abortedGameMarkup(snapshot) {
  return `<section class="zilch-card zilch-final-result zilch-final-result--aborted" role="status"><p class="eyebrow">${escapeHtml(t("Partie abgebrochen"))}</p><h2>${escapeHtml(abortedGameTitle(snapshot))}</h2><p>${escapeHtml(abortedGameDetail(snapshot))}</p>${abortedGameActions()}</section>`;
}

function renderAbortedGameDetails(details) {
  if (!content) return;
  notebookResizeObserver?.disconnect();
  const terminal = { _abort_reason: details?.abort_reason };
  const name = String(details?.name || "Zilch");
  content.innerHTML = `<h1 class="visually-hidden">${escapeHtml(`${name} · ${abortedGameTitle(terminal)}`)}</h1>${abortedGameMarkup(terminal)}`;
}

function zilchResultRoute(candidate) {
  const normalized = normalizeZilchPageUrl(candidate);
  if (!normalized) return null;
  const url = new URL(normalized, window.location.origin);
  const route = zilchRoutePath(url.pathname);
  return route && /^\/ergebnis\/[^/?#]+$/.test(route) ? normalized : null;
}

function finalResultAwards(snapshot) {
  const result = plainObject(snapshot?._zilch_result);
  const currentGameId = String(result.game_id || gameId || "").trim();
  if (!currentGameId || !sameId(state.terminalAwardGameId, currentGameId)) return "";
  const awards = awardQueue(state.terminalAwards)
    .filter(award => sameId(awardPresentationGameId(award), currentGameId));
  if (!awards.length) return "";
  return `<section class="zilch-final-awards" aria-labelledby="zilchFinalAwardsTitle">
    <h3 id="zilchFinalAwardsTitle">${escapeHtml(t("In dieser Partie erreicht"))}</h3>
    <ul>${awards.map(award => {
      const title = localizedAchievementText(award, "title", "Zilch-Award");
      const description = localizedAchievementText(award, "description", "Zilch-Leistung");
      const icon = achievementIconKey(award);
      return `<li class="zilch-final-award">
        <span class="zilch-achievement-card__icon zilch-achievement-card__icon--${escapeHtml(icon)}" aria-hidden="true"></span>
        <span class="zilch-final-award__copy"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(description)}</small><small class="zilch-final-award__points">${escapeHtml(achievementPointsText(award))}</small></span>
      </li>`;
    }).join("")}</ul>
  </section>`;
}

function finalResult(snapshot) {
  if (!snapshot._finished) return "";
  if (snapshot._aborted) {
    return abortedGameMarkup(snapshot);
  }
  const outcome = snapshot._zilch_outcome;
  if (!outcome) return "";
  if (isSoloGame(snapshot)) {
    const completed = soloOutcomeStatus(snapshot) === "completed";
    const detail = authenticatedZilchPlayer() && completed
      ? t("Du hast das Solo-Ziel erreicht. Dein Ergebnis wird privat gespeichert.")
      : authenticatedZilchPlayer()
        ? t("Dieser Solo-Lauf wurde aufgegeben. Dein Ergebnis bleibt privat in deiner Zilch-Historie.")
        : "";
    const candidateResultRoute = snapshot?._zilch_result?.route || snapshot?._zilch_result?.result_route || snapshot?._zilch_result?.result_url;
    const resultRoute = zilchResultRoute(candidateResultRoute);
    const resultLink = !spectatorRoute && authenticatedZilchPlayer() && resultRoute
      ? `<a class="zilch-final-action zilch-final-action--secondary" data-zilch-final-result-link href="${escapeHtml(resultRoute)}">${escapeHtml(t("Ergebnis ansehen"))}</a>`
      : "";
    return `<section class="zilch-card zilch-final-result zilch-final-result--solo" role="status"><p class="eyebrow">${escapeHtml(t("Solo-Ergebnis"))}</p><h2>${escapeHtml(soloOutcomeLabel(snapshot))}</h2>${detail ? `<p>${escapeHtml(detail)}</p>` : ""}${spectatorRoute ? "" : finalResultAwards(snapshot)}${finalResultActions(resultLink)}</section>`;
  }
  const winners = Array.isArray(outcome.winner_ids) ? outcome.winner_ids : [];
  const participants = snapshotParticipants(snapshot);
  const cpuGame = participants.some(isCpuParticipant);
  const cpuWon = winners.some(playerId => isCpuParticipant(playerForId(snapshot, playerId)));
  const winnerNames = winners.map(playerId => playerName(playerForId(snapshot, playerId))).join(", ");
  const headline = outcome.tied
    ? t("Gleichstand")
    : cpuGame && cpuWon
      ? t("Der Würfelwirt gewinnt")
      : cpuGame
        ? t("Sieg gegen den Würfelwirt")
        : t("Spiel beendet");
  const detail = outcome.tied
    ? t("Die Schlussrunde endet mit Gleichstand.")
    : `${winnerNames} ${t("gewinnt die Partie.")}`;
  const candidateResultRoute = snapshot?._zilch_result?.route || snapshot?._zilch_result?.result_route || snapshot?._zilch_result?.result_url;
  const resultRoute = zilchResultRoute(candidateResultRoute);
  const resultLink = !spectatorRoute && authenticatedZilchPlayer() && resultRoute
    ? `<a class="zilch-final-action zilch-final-action--secondary" data-zilch-final-result-link href="${escapeHtml(resultRoute)}">${escapeHtml(t("Ergebnis ansehen"))}</a>`
    : "";
  return `<section class="zilch-card zilch-final-result" role="status"><p class="eyebrow">${escapeHtml(t("Endstand"))}</p><h2>${escapeHtml(headline)}</h2><p>${escapeHtml(detail)}</p>${spectatorRoute ? "" : finalResultAwards(snapshot)}${finalResultActions(resultLink)}</section>`;
}

async function createNewZilchRound(snapshot, button) {
  if (state.awardPresentationActive) return;
  const persistedResult = Boolean(resultIdFor(snapshot) && snapshot?.outcome && typeof snapshot.outcome === "object");
  if (spectatorRoute || (!snapshot?._finished && !persistedResult) || button?.disabled) return;
  const playMode = zilchPlayMode(snapshot);
  const sourceGameId = resultIdFor(snapshot) || gameId;
  let passphrase = playMode === "solo" ? "" : (state.gamePassphrase || storedPassphrase(sourceGameId));
  const lockStatusUnknown = persistedResult
    && !Object.prototype.hasOwnProperty.call(snapshot || {}, "was_locked")
    && !Object.prototype.hasOwnProperty.call(snapshot || {}, "locked");
  const protectedRematch = snapshot?.was_locked === true || snapshot?.locked === true || lockStatusUnknown;
  if (button) button.disabled = true;
  try {
    if (playMode !== "solo" && protectedRematch && !passphrase) {
      const provided = await requestRematchPassphrase(String(snapshot?._name || snapshot?.game_name || snapshot?.name || ""));
      if (provided === null) {
        if (button) button.disabled = false;
        return;
      }
      passphrase = String(provided || "").trim();
      if (!passphrase) {
        window.ZDWA_UI?.toast?.(t("Für eine neue geschützte Runde brauchst du den Raumcode."), { kind: "warning" });
        if (button) button.disabled = false;
        return;
      }
      rememberPassphrase(sourceGameId, passphrase);
    }
    const response = await apiFetch("/api/games", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: String(snapshot?._name || snapshot?.game_name || snapshot?.name || `Zilch · ${state.auth?.user?.username || t("Gast")}`).slice(0, 80),
        mode: playMode === "solo" ? "1" : "2",
        game_type: "zilch",
        play_mode: playMode,
        ...(playMode !== "solo" ? { pass: passphrase } : {}),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.game_id) throw new Error(payload.detail || "zilch_create_failed");
    rememberPassphrase(payload.game_id, passphrase);
    if (payload.host_token) rememberGuestHostToken(payload.game_id, payload.host_token);
    rememberActiveGame(payload.game_id);
    window.location.assign(zilchPath(`/spiel/${encodeURIComponent(payload.game_id)}`));
  } catch (_) {
    window.ZDWA_UI?.toast?.(t("Neue Runde konnte nicht erstellt werden"), { kind: "error" });
    if (button) button.disabled = false;
  }
}

function nextStepText(snapshot, turnState, quickHolds, isMyTurn) {
  // This is a prompt for the current decision, not another event log. In
  // particular, a previous "roll completed" message cannot hide the action.
  if (snapshot._paused || snapshot._finished || snapshot._zilch_cpu_error || state.zilchMoment
    || state.startRollMoment || state.terminalRollMoment) return "";
  if (!turnState) return "";
  const draft = visibleDraftHoldIndices(snapshot, turnState, isMyTurn);
  const selected = exactOptionForDraft(quickHolds, draft);
  const needsConfirmation = Boolean(selected ? selected.requires_confirmation : turnState.confirmation_required);
  if (!isMyTurn) {
    if (needsConfirmation) return t("Ein Punktewurf muss diesen Zug noch bestätigen.");
    return turnState.phase === "awaiting_hold"
      ? t("Die Punktewürfel werden ausgewählt. Du siehst die Auswahl live.")
      : t("Gleich rollen die Würfel wieder.");
  }
  if (turnState.can_select_hold && !selected) return t("Tippe Punktewürfel oder eine Wertung an.");
  if (needsConfirmation) return t("Würfle noch einmal: Ein Punktewürfel bestätigt deinen Zug.");
  const canBank = Boolean(selected ? optionAllows(selected, "zilch_bank_points") : turnState.can_bank);
  const heldPoints = Math.max(0, Number(turnState.round_points) || 0) + Math.max(0, Number(selected?.points) || 0);
  if (canBank) {
    const actor = playerForId(snapshot, snapshot?._turn?.player_id);
    const board = snapshot?._zilch_boards?.[actor?.id] || {};
    const total = (Number(board.total_points) || 0) + heldPoints;
    if (board.final_reply_pending) {
      const opponentTotal = Math.max(0, ...Object.entries(snapshot._zilch_boards || {})
        .filter(([id]) => !sameId(id, actor?.id)).map(([, other]) => Number(other.total_points) || 0));
      if (total > opponentTotal) return t("Mit Sichern liegst du vorn.");
      if (total === opponentTotal) return t("Mit Sichern erreichst du Gleichstand.");
      return t("Zum Überholen brauchst du noch mehr Punkte.");
    }
    if (total >= Number(snapshot._target_score || 10000)) return t("Mit Sichern erreichst du das Ziel.");
    return t("Sichere deine Punkte oder riskiere einen weiteren Wurf.");
  }
  if (heldPoints > 0) return t("Sammle mindestens 400 Punkte in diesem Zug, bevor du sicherst.");
  return t("Würfle los und sammle deine ersten Punkte.");
}

function statusText(snapshot, turnState) {
  if (spectatorRoute) return t("Du schaust diesem Spiel zu.");
  if (snapshot?._zilch_cpu_error) return t("Die Partie gegen den Würfelwirt geht gerade nicht weiter.");
  if (snapshot._paused) {
    return hasOfflineHuman(snapshot)
      ? t("Ein Mitspieler ist gerade nicht am Tisch. Die Partie wartet, bis er wieder da ist.")
      : t("Spiel pausiert");
  }
  if (snapshot._finished) {
    if (snapshot._aborted) return abortedGameTitle(snapshot);
    return isSoloGame(snapshot)
      ? soloOutcomeLabel(snapshot)
      : snapshot._zilch_outcome?.tied ? t("Gleichstand") : t("Spiel beendet");
  }
  if (isSoloGame(snapshot) && !snapshot._started) return t("Solo-Lauf wird vorbereitet.");
  const start = snapshot._zilch_start_roll;
  if (!snapshot._started) return t("Wartet auf zweiten Teilnehmer");
  if (start?.phase === "awaiting_rolls") return t("Startspieler wird ermittelt.");
  const current = playerForId(snapshot, snapshot?._turn?.player_id);
  if (isCpuParticipant(current) && state.statusKind !== "error") return t("Der Würfelwirt überlegt …");
  if (state.status) return state.status;
  if (turnState?.confirmation_required) return t("Bestätigungswurf erforderlich");
  if (turnState?.phase === "awaiting_hold") return t("Wähle eine Wertung.");
  return current ? `${current.name} ${t("ist am Zug.")}` : t("Spielstand wird aktualisiert.");
}

function hasOfflineHuman(snapshot) {
  const offline = Array.isArray(snapshot?._offline_players) ? snapshot._offline_players : [];
  return offline.some(playerId => {
    const participant = participantForId(snapshot, playerId);
    return !participant || !isCpuParticipant(participant);
  });
}

function eventActor(snapshot, event) {
  return participantForId(
    snapshot,
    event?.actor_participant_id || event?.participant_id || event?.actor_id || event?.player_id,
  );
}

function cpuReasonText(event, fallback = "") {
  const key = String(event?.cpu_reason_key || "");
  // CPU rationale is a controlled server vocabulary. Unknown keys deliberately
  // stay invisible instead of turning internal or stale protocol values into
  // user-facing text.
  if (!key.startsWith("zilch.cpu_reason.")) return fallback;
  return localizedServerMessage(key, event?.cpu_reason_params || {}, fallback);
}

function cpuEventText(snapshot, event) {
  const actor = eventActor(snapshot, event);
  if (!isCpuParticipant(actor)) return "";
  const actorName = actor?.name || t("Würfelwirt");
  const actorLabel = actor?.name ? `${t("Würfelwirt")} ${actorName}` : actorName;
  const eventType = String(event?.type || event?.action || "");
  const points = Number(event?.points ?? event?.banked_points ?? event?.option?.points);
  let text = "";
  if (eventType === "hold") {
    text = `${actorLabel} ${t("hält")} ${optionTitle(event?.option)}.`;
  } else if (eventType === "roll") {
    text = `${actorLabel} ${t("würfelt weiter.")}`;
  } else if (eventType === "bank") {
    text = Number.isFinite(points) ? `${actorLabel} ${t("sichert")} ${number(points)} ${t("Punkte")}.` : `${actorLabel} ${t("sichert Punkte.")}`;
  } else if (eventType === "zilch") {
    text = `${actorLabel} ${t("hat Zilch.")}`;
  } else if (["start_roll", "start_roll_tie", "start_roll_resolved"].includes(eventType)) {
    text = t("Der Würfelwirt würfelt um den Start …");
  } else if (eventType === "cpu_thinking") {
    text = t("Der Würfelwirt überlegt …");
  }
  // The start-roll event already says exactly what the CPU is doing. Avoid
  // announcing that sentence twice when the runner adds its explanatory key.
  const reason = ["start_roll", "start_roll_tie", "start_roll_resolved"].includes(eventType)
    ? ""
    : cpuReasonText(event);
  return [text, reason].filter(Boolean).join(" · ");
}

function optionActionPayload(option) {
  if (!option) return {};
  return {
    roll_id: option.roll_id,
    option_id: option.id,
    dice_indices: option.dice_indices,
    points: option.points,
    combination_type: option.combination_type,
  };
}

function optionAllows(option, action) {
  return Array.isArray(option?.follow_up_actions) && option.follow_up_actions.includes(action);
}

function actionCards(snapshot, turnState, quickHolds, isMyTurn) {
  const unavailable = Boolean(snapshot._paused || snapshot._finished || !isMyTurn);
  const selectedOption = exactOptionForDraft(quickHolds, draftHoldIndices(turnState));
  // The server's turn state is authoritative. In particular, do not derive the
  // highlighted roll state from the transient Zilch reveal/turn animation:
  // that animation may still be visible after the next player can already roll.
  const rollAvailable = Boolean(!unavailable && (
    turnState?.can_roll
    || (turnState?.can_select_hold && selectedOption && optionAllows(selectedOption, "zilch_roll_dice"))
  ));
  const bankAvailable = Boolean(!unavailable && (
    turnState?.can_bank
    || (turnState?.can_select_hold && selectedOption && optionAllows(selectedOption, "zilch_bank_points"))
  ));
  const canRoll = Boolean(rollAvailable && !state.pendingAction && !state.zilchMoment);
  const canBank = Boolean(bankAvailable && !state.pendingAction && !state.zilchMoment);
  const rollLabel = rollActionLabel(turnState);
  return `<section class="zilch-action-cards" aria-label="${escapeHtml(t("Spielaktionen"))}">
    <button type="button" class="zilch-action-card zilch-action-card--bank" data-zilch-bank aria-keyshortcuts="b B" ${canBank ? "" : "disabled"}>
      <strong>${escapeHtml(t("Sichern"))}</strong>
    </button>
    <button type="button" class="zilch-action-card zilch-action-card--roll${canRoll ? " is-roll-ready" : ""}" data-zilch-roll aria-keyshortcuts="Space" aria-label="${escapeHtml(`${rollLabel}${canRoll ? ` · ${t("Du bist am Zug")}` : ""}`)}" ${canRoll ? "" : "disabled"}>
      <strong>${escapeHtml(rollLabel)}</strong>
    </button>
  </section>`;
}

function reconnectControl() {
  if (
    state.stopped
    || state.game?._aborted
    || !state.game
    || (state.socket && state.socket.readyState === WebSocket.OPEN)
  ) return "";
  return `<button type="button" class="small ghost" data-zilch-reconnect>${escapeHtml(t("Wieder an den Tisch"))}</button>`;
}

function updateGameHeader(snapshot) {
  const context = document.getElementById("zilchRoomContext");
  if (!context) return;
  const current = playerForId(snapshot, snapshot?._turn?.player_id);
  const currentLabel = state.startRollMoment
    ? t("Startwurf abgeschlossen")
    : state.zilchMoment
    ? (state.zilchMoment.phase === "reveal" ? t("Letzter Wurf") : "ZILCH!")
    : snapshot?._finished
      ? (snapshot?._aborted ? abortedGameTitle(snapshot) : isSoloGame(snapshot) ? soloOutcomeLabel(snapshot) : t("Spiel beendet"))
      : snapshot?._paused
        ? t("Spiel pausiert")
        : current
          ? (spectatorRoute
            ? `${t("Zuschauen")}: ${current.name || t("Spieler")} · ${t("Am Zug")}`
            : localPlayerIs(snapshot, snapshot?._turn?.player_id) ? t("Dein Zug") : `${current.name || t("Spieler")} · ${t("Am Zug")}`)
          : spectatorRoute ? t("Du schaust diesem Spiel zu.") : t("Wartet auf zweiten Teilnehmer");
  context.innerHTML = `<strong>${escapeHtml(snapshot?._name || "Zilch")}</strong><span>${escapeHtml(currentLabel)}</span>`;
  context.hidden = false;
}

function canShareZilchInvite(snapshot) {
  return Boolean(
    gameId
    && !spectatorRoute
    && zilchPlayMode(snapshot) === "multiplayer"
    && Number(snapshot?._expected_participants || snapshot?._expected || 0) === 2
    && localParticipantId(snapshot),
  );
}

function syncZilchShareControl(snapshot) {
  const button = document.getElementById("zilchShareGameBtn");
  if (!button) return;
  button.hidden = !canShareZilchInvite(snapshot);
  if (button._bound) return;
  button._bound = true;
  button.addEventListener("click", async () => {
    if (!canShareZilchInvite(state.game)) return;
    const url = new URL(window.location.href);
    url.pathname = zilchPath(`/spiel/${encodeURIComponent(gameId)}`);
    url.search = "";
    url.hash = "";
    const shareData = {
      title: "Zilch die Wand an",
      text: t("Komm zu meiner Zilch-Partie!"),
      url: url.toString(),
    };
    try {
      if (navigator.share) {
        await navigator.share(shareData);
        return;
      }
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(shareData.url);
      window.ZDWA_UI?.toast?.(t("Spielelink kopiert."), { kind: "success" });
    } catch (error) {
      if (error?.name !== "AbortError") {
        window.ZDWA_UI?.toast?.(t("Spielelink konnte nicht geteilt werden."), { kind: "error" });
      }
    }
  });
}

function chatEntryKey(entry) {
  return [
    entry?.from_id,
    entry?.sender,
    entry?.text,
    entry?.ts,
    entry?.kind || "chat",
  ].map(value => String(value ?? "")).join("\u0000");
}

function visibleChatHistory(snapshot) {
  const persisted = Array.isArray(snapshot?._chat_history) ? snapshot._chat_history : [];
  if (!state.reactionChatEntries.length) return persisted;
  const persistedKeys = new Set(persisted.map(chatEntryKey));
  return [...persisted, ...state.reactionChatEntries.filter(entry => !persistedKeys.has(chatEntryKey(entry)))]
    .sort((left, right) => String(left?.ts || "").localeCompare(String(right?.ts || "")))
    .slice(-ZILCH_CHAT_HISTORY_LIMIT);
}

function rememberReactionChatEntry(reaction) {
  const text = String(reaction?.emoji || "").trim();
  if (!text || !state.game) return false;
  const entry = {
    from_id: reaction?.from_id,
    user_id: reaction?.user_id,
    is_admin: reaction?.is_admin,
    sender: String(reaction?.from || t("Spieler")),
    text,
    ts: reaction?.ts,
    kind: "reaction",
    ...(reaction?.achievement_rank ? { achievement_rank: reaction.achievement_rank } : {}),
  };
  const key = chatEntryKey(entry);
  const persisted = Array.isArray(state.game._chat_history) ? state.game._chat_history : [];
  if (persisted.some(candidate => chatEntryKey(candidate) === key)) return false;
  if (state.reactionChatEntries.some(candidate => chatEntryKey(candidate) === key)) return false;
  state.reactionChatEntries = [...state.reactionChatEntries, entry].slice(-ZILCH_CHAT_HISTORY_LIMIT);
  return true;
}

function zilchChatRows(snapshot) {
  const occurrences = new Map();
  return visibleChatHistory(snapshot).map(entry => {
    const entryKey = chatEntryKey(entry);
    const occurrence = occurrences.get(entryKey) || 0;
    occurrences.set(entryKey, occurrence + 1);
    const sender = participantForId(snapshot, entry?.from_id || entry?.player_id || entry?.participant_id);
    // Spectators are not game participants, and may already have left. The
    // authenticated sender ID travels with both live messages and history.
    const accountSender = sender ? {
      ...sender, is_admin: typeof entry?.is_admin === "boolean" ? entry.is_admin : sender.is_admin,
    } : (typeOfUserId(entry?.user_id) ? {
      name: entry?.sender || t("Spieler"),
      user_id: entry?.user_id,
      is_admin: entry?.is_admin,
    } : null);
    const identity = accountSender
      ? playerCollectionMarkup(accountSender, { avatarKey: JSON.stringify(["chat", entryKey, occurrence]), showAdminBadge: true })
      : `<span class="zilch-player-identity">${escapeHtml(entry?.sender || t("Spieler"))}</span>`;
    return `<li><strong>${identity}</strong><span${entry?.kind === "system" ? "" : ' translate="no"'}>${escapeHtml(entry?.text || "")}</span></li>`;
  }).join("");
}

function mountZilchGameChat(snapshot) {
  if (!root) return;
  let chat = root.querySelector("[data-zilch-game-chat]");
  if (!chat) {
    chat = document.createElement("section");
    chat.className = "zilch-chat";
    chat.dataset.zilchGameChat = "";
    chat.innerHTML = `<div class="zilch-chat__bar"><button type="button" class="zilch-chat__toggle" data-zilch-chat-toggle aria-expanded="false" aria-controls="zilchChatContent">${escapeHtml(t("Chat"))}<span class="zilch-chat__toggle-icon" aria-hidden="true">⌃</span></button><div id="zilchChatReactionsBar" class="zilch-chat-reactions-host" aria-label="${escapeHtml(t("Schnellreaktionen"))}"></div></div>
      <div id="zilchChatContent" class="zilch-chat__content" hidden><ul id="zilchChatHistory" class="zilch-chat-history"></ul><form id="zilchChatForm" class="zilch-chat-form"><label class="visually-hidden" for="zilchChatInput">${escapeHtml(t("Nachricht"))}</label><input id="zilchChatInput" maxlength="400" placeholder="${escapeHtml(t("Nachricht eingeben …"))}"><button type="submit" class="secondary">${escapeHtml(t("Senden"))}</button></form></div>`;
    root.append(chat);

    chat.querySelector("[data-zilch-chat-toggle]")?.addEventListener("click", () => {
      state.chatOpen = !state.chatOpen;
      mountZilchGameChat(state.game);
      const input = chat.querySelector("#zilchChatInput");
      // Keep focus in the tap handler so iOS can open the software keyboard.
      if (state.chatOpen) input?.focus({ preventScroll: true });
      else if (document.activeElement === input) input.blur();
    });
    chat.querySelector("#zilchChatForm")?.addEventListener("submit", event => {
      event.preventDefault();
      const input = chat.querySelector("#zilchChatInput");
      const text = input?.value?.trim();
      if (!text || !state.socket || state.socket.readyState !== WebSocket.OPEN) return;
      state.socket.send(JSON.stringify({ action: "chat_message", text }));
      input.value = "";
    });
  }

  const open = Boolean(state.chatOpen);
  chat.classList.toggle("is-open", open);
  chat.querySelector("#zilchChatContent").hidden = !open;
  chat.querySelector("[data-zilch-chat-toggle]")?.setAttribute("aria-expanded", open ? "true" : "false");

  const history = chat.querySelector("#zilchChatHistory");
  if (!history) return chat;
  const rows = zilchChatRows(snapshot) || `<li class="zilch-muted">${escapeHtml(t("Noch keine Nachrichten"))}</li>`;
  if (history._zilchRows === rows) return chat;

  const firstRender = !history._zilchRows;
  const distanceToLatest = history.scrollHeight - history.clientHeight - history.scrollTop;
  const wasAtLatest = distanceToLatest <= 4;
  replaceChildrenPreservingAvatars(history, rows);
  history._zilchRows = rows;
  if (firstRender || wasAtLatest) history.scrollTop = history.scrollHeight;
  return chat;
}

function renderGameState({ followNotebookLatest = false } = {}) {
  if (!content) return;
  root?.classList.add("zilch-shell--game");
  const snapshot = state.game;
  if (!snapshot || snapshot._finished || snapshot._aborted) zilchBeginnerTour.update({ eligible: false });
  setAdminHelpGameContext({ gameId, spectator: spectatorRoute,
    canRequest: Boolean(snapshot && localParticipantId(snapshot) && !snapshot._finished && !snapshot._aborted) });
  if (!snapshot) {
    renderNotice("Zilch-Spiel wird geladen …");
    return;
  }
  if (snapshot._finished && !snapshot._aborted && !spectatorRoute && !state.terminalRollMoment) {
    renderTerminalResultScreen(snapshot);
    return;
  }
  const players = snapshotParticipants(snapshot);
  const boards = snapshot._zilch_boards || {};
  const turnState = snapshot._zilch_turn_state;
  const quickHolds = Array.isArray(snapshot._zilch_quick_holds) ? snapshot._zilch_quick_holds : [];
  const solo = isSoloGame(snapshot);
  const currentPlayerId = snapshot?._turn?.player_id;
  // New rolls (even with identical dice), turns and written scores resume
  // following the latest entry. Draft/chat updates preserve manual reading.
  const notebookProgressKey = JSON.stringify([
    currentPlayerId,
    turnState?.turn_id,
    turnState?.roll_id,
    turnState?.rolls_used ?? snapshot._rolls_used,
    players.map(player => [player.id, boards[player.id]?.rounds?.length || 0]),
  ]);
  const notebookAdvanced = notebookProgressKey !== state.notebookProgressKey;
  const isMyTurn = !spectatorRoute && localPlayerIs(snapshot, currentPlayerId);
  const canInteract = Boolean(isMyTurn && !state.zilchMoment && !state.startRollMoment);
  const display = diceDisplay(snapshot);
  syncZilchLeaveControl();
  syncSoloAbandonControl(snapshot, turnState, canInteract);
  syncZilchShareControl(snapshot);
  updateGameHeader(snapshot);
  const gameName = escapeHtml(snapshot._name || "Zilch");
  const target = Number(snapshot._target_score || 10000);
  let transition = state.notebookTransition;
  if (document.documentElement.dataset.theme === "lcars" && !solo && !state.zilchMoment) {
    if (transition) state.notebookSlide = { ...transition, startedAt: performance.now() };
    if (state.notebookSlide && performance.now() - state.notebookSlide.startedAt < ZILCH_NOTEBOOK_SLIDE_DURATION_MS) {
      // Socket, draft and chat renders replace the notebook DOM. Carry its
      // elapsed slide time forward so they neither restart nor snap it shut.
      transition = state.notebookSlide;
    } else state.notebookSlide = null;
  } else state.notebookSlide = null;
  const recommendations = snapshot._finished || state.startRollMoment ? "" : recommendationCards(snapshot, turnState, isMyTurn, canInteract);
  const turnScore = snapshot._finished || state.startRollMoment ? "" : turnScoreMarkup(snapshot, turnState, quickHolds, isMyTurn, canInteract);
  const resultMarkup = state.terminalRollMoment ? "" : finalResult(snapshot);
  const hasChoices = Boolean(recommendations || turnScore || resultMarkup);
  const finished = Boolean(resultMarkup);
  const openingPanel = openingRollPanel(snapshot);
  const waitingPanel = waitingRoomPanel(snapshot);
  // The waiting room and the opening roll are two steps of the same start
  // flow. Keep both in the right rail, including while the first player is
  // still waiting for a second seat, so the score sheet never leaves an
  // unused column beside it.
  const waitingPanelUsesRail = Boolean(waitingPanel);
  // The larger touch table can keep the next step and the game objective
  // beside both histories. This guide is hidden on phones and mouse layouts;
  // the authoritative actions and their server-derived choices stay shared.
  const nextStep = nextStepText(snapshot, turnState, quickHolds, isMyTurn);
  const showEmptyGuidance = Boolean(nextStep && !state.pendingAction && !activeDiceMotion());
  const tabletGuide = !finished ? `<section class="zilch-tablet-guide" aria-label="${escapeHtml(t("Nächster Schritt"))}">
    <div class="zilch-tablet-guide__objective"><span>${escapeHtml(t("Ziel der Partie"))}</span><strong>${escapeHtml(solo ? soloObjectiveTitle(snapshot) : `${number(target)} ${t("Punkte")}`)}</strong></div>
    ${nextStep ? `<h2>${escapeHtml(t("Nächster Schritt"))}</h2><p>${escapeHtml(nextStep)}</p>` : ""}
  </section>` : "";
  const sideRail = openingPanel
    ? `<aside class="zilch-start-roll-rail">${openingPanel}</aside>`
    : waitingPanelUsesRail
      ? `<aside class="zilch-start-roll-rail">${waitingPanel}</aside>`
    : hasChoices
      ? `<aside class="zilch-recommendations" aria-label="${escapeHtml(finished ? t("Spielergebnis") : t("Mögliche Wertungen"))}">${tabletGuide}${recommendations}${resultMarkup}</aside>`
      : `<aside class="zilch-recommendations zilch-recommendations--tablet-only${showEmptyGuidance ? " zilch-recommendations--empty-guidance" : ""}">${tabletGuide}</aside>`;
  const retainedOwner = display.source === "retained" ? playerForId(snapshot, display.playerId) : null;
  const retainedLabel = display.source !== "retained" ? "" : retainedOwner?.name && !localPlayerIs(snapshot, display.playerId)
    ? interpolated("Letzter Zilch-Wurf von {name}", { name: retainedOwner.name })
    : t("Letzter Zilch-Wurf");
  // The current roll and its all-at-once hold sit directly under their
  // respective columns: score sheet on the left, choice rail on the right.
  // This keeps every recommendation slot free while making the full scoring
  // action a clear, thumb-sized control.
  const turnScoreControls = turnScore;
  const offline = hasOfflineHuman(snapshot)
    ? `<p class="zilch-offline-note">${escapeHtml(t("Ein Mitspieler ist gerade nicht am Tisch. Die Partie wartet, bis er wieder da ist."))}</p>`
    : "";
  const cpuError = snapshot?._zilch_cpu_error
    ? `<p class="zilch-error" role="status">${escapeHtml(t("Die Partie gegen den Würfelwirt geht gerade nicht weiter."))}</p>`
    : "";
  rememberNotebookScroll();
  notebookResizeObserver?.disconnect();
  replaceChildrenPreservingAvatars(content, `<h1 class="visually-hidden">${gameName}</h1>
    <p id="zilchLiveStatus" class="visually-hidden zilch-live-status--${escapeHtml(state.statusKind)}">${escapeHtml(statusText(snapshot, turnState))}</p>
    ${offline}
    ${cpuError}
    ${reconnectControl()}
    <section class="zilch-play-layout${hasChoices ? " zilch-play-layout--has-choices" : " zilch-play-layout--no-choices"}${turnScore ? " zilch-play-layout--has-turn-score" : ""}${solo ? " zilch-play-layout--solo" : " zilch-play-layout--duel"}${finished ? " zilch-play-layout--finished" : ""}" aria-label="${escapeHtml(t("Zilch-Spielbereich"))}">
      <div class="zilch-play-layout__notebook">${scoreNotebook(players, boards, {
        solo,
        target,
        transition: state.zilchMoment ? null : transition,
        activePlayerId: state.zilchMoment?.playerId || "",
      })}</div>
      ${sideRail}
      ${turnScoreControls}
    </section>
    ${waitingPanelUsesRail ? "" : waitingPanel}
    <section class="zilch-dice-dock">
      <section class="zilch-table" aria-labelledby="zilchDiceTitle">
        <h2 id="zilchDiceTitle" class="visually-hidden">${escapeHtml(t("Sechs Würfel"))}</h2>
        ${retainedLabel ? `<p class="zilch-dice-source">${escapeHtml(retainedLabel)}</p>` : ""}
        ${diceRack(snapshot, turnState, quickHolds, isMyTurn, canInteract, display)}
        ${actionCards(snapshot, turnState, quickHolds, canInteract)}
      </section>
    </section>`);
  wireGameInteractions(snapshot, turnState, quickHolds);
  mountZilchGameChat(snapshot);
  mountZilchEmojiToolbar(snapshot);
  syncZilchEventOverlay();
  state.notebookTransition = null;
  state.notebookProgressKey = notebookProgressKey;
  restoreNotebookScroll({ followLatest: followNotebookLatest || notebookAdvanced });
  syncZilchBeginnerTour(snapshot);
}

function syncZilchBeginnerTour(snapshot) {
  const eligible = !!snapshot?._started && !spectatorRoute && !!localParticipantId(snapshot) && !snapshot._finished && !snapshot._aborted;
  zilchBeginnerTour.update({ eligible,
    canAct: eligible && localPlayerIs(snapshot, snapshot?._turn?.player_id) && !snapshot._paused && state.socket?.readyState === WebSocket.OPEN,
    busy: !!state.pendingAction || !!activeDiceMotion() || !!state.startRollMoment || !!state.zilchMoment,
    canSelect: !!snapshot?._zilch_turn_state?.can_select_hold,
  });
  if (activeDiceMotion()) setTimeout(() => { if (state.game === snapshot) syncZilchBeginnerTour(snapshot); }, ZILCH_ROLL_REVEAL_DURATION_MS + 20);
}

function syncSoloAbandonControl(snapshot, turnState, isMyTurn) {
  const existing = document.querySelector("[data-zilch-abandon-solo-header]");
  const available = Boolean(
    isSoloGame(snapshot)
    && !snapshot?._finished
    && localParticipantId(snapshot)
    && snapshot?._zilch_can_abandon
    && isMyTurn
    && !snapshot?._paused,
  );
  if (!available) {
    existing?.remove();
    return;
  }
  const button = existing || document.createElement("button");
  button.type = "button";
  button.className = "small ghost zilch-room-abandon";
  button.dataset.zilchAbandonSoloHeader = "";
  button.setAttribute("aria-label", t("Solo-Lauf aufgeben"));
  button.disabled = Boolean(state.pendingAction || state.confirmingSoloAbandon);
  if (!existing) {
    button.addEventListener("click", () => {
      void confirmSoloAbandon(state.game, state.game?._zilch_turn_state);
    });
    document.querySelector(".zilch-header-tools")?.append(button);
  }
}

function mountZilchEmojiToolbar(snapshot) {
  const mount = document.getElementById("zilchChatReactionsBar");
  if (!mount || !window.emojiUI?.init) return;
  const ownParticipant = playerForId(snapshot, localParticipantId(snapshot));
  window.emojiUI.init({
    mount,
    ws: state.socket,
    getMyName: () => ownParticipant?.name || state.auth?.user?.username || t("Spieler"),
  });
}

function requestAction(action, payload = {}, { optionId = null } = {}) {
  if (state.startRollMoment && ["zilch_start_roll", "zilch_roll_dice", "zilch_select_hold", "zilch_bank_points"].includes(action)) return;
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN || state.pendingAction) {
    updateStatus(t("Der Weg zurück zum Tisch wird gesucht …"), "error");
    renderGameState();
    return;
  }
  state.pendingAction = action;
  state.pendingOptionId = optionId;
  updateStatus(t("Der Tisch macht deinen Zug bereit …"));
  renderGameState({ followNotebookLatest: action === "zilch_roll_dice" || action === "zilch_start_roll" });
  state.socket.send(JSON.stringify({ action, ...payload }));
}

function visibleEnabledControl(selector) {
  return [...document.querySelectorAll(selector)].find(control => (
    !control.disabled
    && control.getAttribute("aria-disabled") !== "true"
    && control.getClientRects().length > 0
  )) || null;
}

function zilchShortcutTargetIsEditable(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(
    'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
  ));
}

function zilchDialogIsOpen() {
  if (document.documentElement.classList.contains("app-dialog-open")) return true;
  return [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')]
    .some(dialog => !dialog.hidden && dialog.getClientRects().length > 0);
}

function handleZilchGameShortcut(event) {
  if (spectatorRoute || !gameId || !state.game || state.game?._finished || state.pendingAction || state.zilchMoment || state.startRollMoment) return;
  if (event.defaultPrevented || event.repeat || event.isComposing) return;
  const key = String(event.key || "");
  const normalizedKey = key.toLowerCase();
  const shiftedBank = event.shiftKey && normalizedKey === "b";
  if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && !shiftedBank)) return;
  if (
    zilchDialogIsOpen()
    || zilchShortcutTargetIsEditable(event.target)
    || zilchShortcutTargetIsEditable(document.activeElement)
  ) return;

  let control = null;
  if (/^[1-6]$/.test(key)) {
    control = visibleEnabledControl(`[data-zilch-die-index="${Number(key) - 1}"]`);
  } else if (key === " " || key === "Spacebar" || event.code === "Space") {
    control = visibleEnabledControl("[data-zilch-start-roll]")
      || visibleEnabledControl("[data-zilch-roll]");
  } else if (normalizedKey === "b") {
    control = visibleEnabledControl("[data-zilch-bank]");
  } else if (ZILCH_RECOMMENDATION_SHORTCUTS.includes(normalizedKey)) {
    control = visibleEnabledControl(`[data-zilch-shortcut="${normalizedKey}"]`);
  }
  if (!control) return;
  event.preventDefault();
  control.click();
}

async function confirmSoloAbandon(snapshot, turnState) {
  if (state.confirmingSoloAbandon || state.pendingAction || !isSoloGame(snapshot)) return;
  if (!snapshot?._zilch_can_abandon || !localPlayerIs(snapshot, snapshot?._turn?.player_id) || snapshot?._finished || snapshot?._paused) return;
  state.confirmingSoloAbandon = true;
  let restoreFocus = false;
  renderGameState();
  try {
    const confirmation = {
      title: t("Solo-Lauf aufgeben?"),
      message: t("Möchtest du diesen Solo-Lauf wirklich aufgeben? Der bisherige Verlauf wird in deiner Historie gespeichert."),
      confirmLabel: t("Lauf aufgeben"),
      cancelLabel: t("Weiter spielen"),
      danger: true,
    };
    const accepted = typeof window.ZDWA_UI?.confirm === "function"
      ? await window.ZDWA_UI.confirm(confirmation)
      : window.confirm(confirmation.message);
    // A server snapshot may have arrived while the dialog was open. Never
    // send an abandon action against that stale turn/version.
    if (!accepted) {
      restoreFocus = true;
      return;
    }
    if (state.game !== snapshot || state.pendingAction || !snapshot?._zilch_can_abandon || snapshot?._finished || snapshot?._paused) return;
    if (!localPlayerIs(snapshot, snapshot?._turn?.player_id)) return;
    requestAction("zilch_abandon_solo", {
      turn_id: turnState?.turn_id,
      version: turnState?.version,
      confirmed: true,
    });
  } finally {
    state.confirmingSoloAbandon = false;
    if (!state.pendingAction && state.game) renderGameState();
    if (restoreFocus) window.requestAnimationFrame(() => {
      document.querySelector("[data-zilch-abandon-solo-header]")?.focus();
    });
  }
}

function wireGameInteractions(snapshot, turnState, quickHolds) {
  bindZilchGameInviteButtons();
  document.querySelector("[data-zilch-new-round]")?.addEventListener("click", event => {
    void createNewZilchRound(snapshot, event.currentTarget);
  });
  document.querySelector("[data-zilch-reconnect]")?.addEventListener("click", () => {
    if (state.stopped) return;
    window.clearTimeout(state.reconnectTimer);
    connectGameSocket();
  });
  document.querySelector("[data-zilch-start-roll]")?.addEventListener("click", () => {
    const start = snapshot._zilch_start_roll;
    const ownParticipantId = localParticipantId(snapshot);
    if (!ownParticipantId || !Array.isArray(start?.pending_player_ids) || !start.pending_player_ids.some(playerId => sameId(playerId, ownParticipantId))) return;
    requestAction("zilch_start_roll", { start_roll_version: start?.version });
  });
  const requestRoll = () => {
    if (state.zilchMoment || !localPlayerIs(snapshot, snapshot?._turn?.player_id)) return;
    const selectedOption = exactOptionForDraft(quickHolds, draftHoldIndices(turnState));
    if (turnState?.can_select_hold && (!selectedOption || !optionAllows(selectedOption, "zilch_roll_dice"))) return;
    requestAction("zilch_roll_dice", {
      turn_id: turnState?.turn_id,
      version: turnState?.version,
      ...(turnState?.can_select_hold ? optionActionPayload(selectedOption) : {}),
    }, { optionId: selectedOption?.id || null });
  };
  document.querySelector("[data-zilch-roll]")?.addEventListener("click", requestRoll);
  for (const die of document.querySelectorAll("[data-zilch-roll-die-index]")) die.addEventListener("click", requestRoll);
  document.querySelector("[data-zilch-bank]")?.addEventListener("click", () => {
    if (state.zilchMoment || !localPlayerIs(snapshot, snapshot?._turn?.player_id)) return;
    const selectedOption = exactOptionForDraft(quickHolds, draftHoldIndices(turnState));
    if (turnState?.can_select_hold && (!selectedOption || !optionAllows(selectedOption, "zilch_bank_points"))) return;
    requestAction("zilch_bank_points", {
      turn_id: turnState?.turn_id,
      version: turnState?.version,
      ...(turnState?.can_select_hold ? optionActionPayload(selectedOption) : {}),
    }, { optionId: selectedOption?.id || null });
  });
  for (const die of document.querySelectorAll("[data-zilch-die-index]")) {
    die.addEventListener("click", () => {
      if (state.zilchMoment || !localPlayerIs(snapshot, snapshot?._turn?.player_id) || state.pendingAction) return;
      const index = Number(die.dataset.zilchDieIndex);
      const current = draftHoldIndices(turnState);
      const removing = current.includes(index);
      const candidate = removing ? current.filter(value => value !== index) : [...current, index];
      const next = removing ? normalizedDraftAfterRemoval(quickHolds, candidate) : candidate;
      if (!removing && !draftCanContain(quickHolds, next)) return;
      setDraftHoldIndices(turnState, next);
      publishDraftPreview(turnState, next);
      renderGameState();
    });
  }
  for (const reaction of document.querySelectorAll("[data-zilch-recommendation]")) {
    reaction.addEventListener("click", () => {
      const option = quickHolds.find(candidate => candidate.id === reaction.dataset.zilchRecommendation);
      if (!option || state.zilchMoment || !localPlayerIs(snapshot, snapshot?._turn?.player_id) || state.pendingAction) return;
      const draft = draftHoldIndices(turnState);
      if (!optionMatchesDraft(option, draft)) return;
      const next = sameIndices(option.dice_indices, draft) ? [] : option.dice_indices;
      setDraftHoldIndices(turnState, next);
      publishDraftPreview(turnState, next);
      renderGameState();
    });
  }
  document.querySelector("[data-zilch-combined-score]")?.addEventListener("click", () => {
    if (
      state.zilchMoment
      || !turnState?.can_select_hold
      || !localPlayerIs(snapshot, snapshot?._turn?.player_id)
      || snapshot?._paused
      || snapshot?._finished
      || state.pendingAction
    ) return;
    const option = combinedScoringOption(quickHolds);
    if (!option) return;
    const draft = draftHoldIndices(turnState);
    const next = sameIndices(option.dice_indices, draft) ? [] : option.dice_indices;
    setDraftHoldIndices(turnState, next);
    publishDraftPreview(turnState, next);
    renderGameState();
  });
}

function renderSocketError(value) {
  updateStatus(value, "error");
  if (state.pendingAction === "pause_game") window.clearTimeout(state.pauseRedirectTimer);
  state.pendingAction = null;
  state.pendingOptionId = null;
  if (state.game) renderGameState();
}

function friendlySocketError(value) {
  // The shared socket layer intentionally returns stable machine codes for
  // creator-only guest seats. Translate those codes at the product boundary
  // so a player never sees an implementation detail in the game room.
  const messages = {
    zilch_cpu_host_required: "Diese Partie gegen den Würfelwirt kann nur die Person fortsetzen, die sie eröffnet hat.",
    zilch_solo_host_required: "Diesen Solo-Lauf kann nur die Person fortsetzen, die ihn gestartet hat.",
    zilch_cpu_human_seat_taken: "Dieser Tisch gegen den Würfelwirt ist schon besetzt.",
    zilch_solo_human_seat_taken: "Dieser Solo-Lauf ist bereits geöffnet.",
  };
  const raw = String(value || "");
  if (messages[raw]) return t(messages[raw]);
  if (raw.startsWith("zilch_")) return t("Du kommst gerade nicht an diesen Tisch.");
  return t(raw || t("Unbekannter Fehler"));
}

function messageForEvent(snapshot, event) {
  if (!event || typeof event !== "object") return null;
  if (event.type === "cpu_unavailable") {
    return cpuReasonText(event, t("Die Partie gegen den Würfelwirt geht gerade nicht weiter."));
  }
  const cpuText = cpuEventText(snapshot, event);
  if (cpuText) return cpuText;
  if (event.type === "hold" && event.option?.hot_dice) return t("Freier Wurf – alle sechs Würfel sind wieder frei.");
  if (event.type === "zilch" && Number(event.penalty || 0)) return t("Zilch-Serie – 500 Punkte Abzug.");
  if (["solo_completed", "solo_complete", "objective_completed"].includes(event.type)) return t("Solo-Ziel erreicht");
  if (["solo_abandoned", "abandon_solo"].includes(event.type)) return t("Solo-Lauf aufgegeben");
  return message(`zilch.event.${event.type}`);
}

function connectGameSocket() {
  if (!gameId || state.stopped) return;
  state.socket?.close();
  const socket = new WebSocket(socketUrl(gameId));
  state.socket = socket;
  socket.addEventListener("open", () => {
    if (spectatorRoute) {
      socket.send(JSON.stringify({
        action: "spectate_game",
        name: state.auth?.user?.username || t("Gast"),
        pass: state.gamePassphrase,
      }));
      return;
    }
    const knownPlayerId = state.playerId || localValue("player");
    if (knownPlayerId) {
      socket.send(JSON.stringify({
        action: "rejoin_game",
        player_id: knownPlayerId,
        resume_token: localValue("resume"),
        pass: state.gamePassphrase,
      }));
    } else {
      const hostToken = storedGuestHostToken(gameId);
      socket.send(JSON.stringify({
        action: "join_game",
        pass: state.gamePassphrase,
        ...(hostToken ? { host_token: hostToken } : {}),
      }));
    }
  });
  socket.addEventListener("message", (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch (_) { return; }
    if (payload.notice?.type === "ended") {
      state.lastEndedBy = String(payload.notice.by || "").trim() || null;
    }
    if (payload.player_id) {
      state.playerId = String(payload.player_id);
      setLocalValue("player", state.playerId);
    }
    if (payload.resume_token) setLocalValue("resume", payload.resume_token);
    if (payload.paused) {
      const label = payload.pause_remaining_label || zilchPauseDurationLabel(state.game);
      stopZilchGameSocket(socket);
      showZilchRoomNotice({
        title: t("Spiel pausiert"),
        message: interpolated("Du kannst es innerhalb von {duration} wieder aufnehmen.", { duration: label }),
        kind: "info",
      });
      return;
    }
    if (payload.scoreboard) {
      const previousActivePlayerId = activeNotebookPlayerId(state.game);
      const nextActivePlayerId = activeNotebookPlayerId(payload.scoreboard);
      const activePlayerChanged = Boolean(
        previousActivePlayerId
        && nextActivePlayerId
        && !sameId(previousActivePlayerId, nextActivePlayerId),
      );
      const incomingEvent = payload.zilch_event || payload.scoreboard?._zilch_last_event;
      const previousSnapshot = state.game;
      beginDiceMotion(previousSnapshot, payload.scoreboard, incomingEvent);
      const previousDraftKey = state.game ? holdDraftKey(state.game?._zilch_turn_state) : "";
      beginStartRollMoment(state.game, payload.scoreboard, incomingEvent);
      state.game = payload.scoreboard;
      const startedZilchMoment = beginZilchMoment(state.game, payload.zilch_event, {
        previousPlayerId: previousActivePlayerId,
        nextPlayerId: nextActivePlayerId,
      });
      beginTerminalRollMoment(previousSnapshot, state.game, incomingEvent);
      if (activePlayerChanged && !startedZilchMoment && !state.zilchMoment) {
        state.notebookTransition = { from: previousActivePlayerId, to: nextActivePlayerId };
      }
      if (previousDraftKey !== holdDraftKey(payload.scoreboard?._zilch_turn_state)) {
        state.draftHoldKey = "";
        state.draftHoldIndices = [];
      }
      restoreOwnDraftPreview(state.game);
      if (payload.scoreboard._finished && !spectatorRoute) clearRememberedActiveGame(gameId);
      if (payload.scoreboard._aborted) {
        // Timeout aborts are terminal. The server closes the room immediately
        // after this frame, so suppress the generic reconnect path before the
        // close event arrives and leave the clear lobby route in view.
        state.stopped = true;
        terminalGameSockets.add(socket);
        window.clearTimeout(state.reconnectTimer);
      }
      state.pendingAction = null;
      state.pendingOptionId = null;
      if (
        payload.scoreboard._aborted
        && (payload.scoreboard._abort_reason === "manual" || state.lastEndedBy)
        && !state.terminalNoticeShown
      ) {
        state.terminalNoticeShown = true;
        const by = state.lastEndedBy;
        stopZilchGameSocket(socket);
        showZilchRoomNotice({
          title: t("Spiel abgebrochen"),
          message: by
            ? `${by} ${t("hat das Spiel beendet.")}`
            : t("Das Spiel wurde beendet."),
          kind: "warning",
        });
        return;
      }
      const eventText = messageForEvent(payload.scoreboard, payload.zilch_event || payload.scoreboard._zilch_last_event);
      updateStatus(eventText || null);
      renderGameState();
      navigateToTerminalResult(payload.scoreboard);
    }
    if (Object.prototype.hasOwnProperty.call(payload, "zilch_draft_preview") && state.game) {
      state.game = { ...state.game, _zilch_draft_preview: payload.zilch_draft_preview || null };
      restoreOwnDraftPreview(state.game);
      renderGameState();
    }
    if (payload.chat && state.game) {
      const ownParticipantId = localParticipantId(state.game);
      const ownChat = Boolean(
        payload.chat?.from_id
        && ownParticipantId
        && sameId(payload.chat.from_id, ownParticipantId),
      );
      const history = Array.isArray(state.game._chat_history) ? state.game._chat_history : [];
      state.game = { ...state.game, _chat_history: [...history, payload.chat].slice(-ZILCH_CHAT_HISTORY_LIMIT) };
      renderGameState();
      // Match ZDWA's social convention: a received text gets a brief bubble,
      // while the sender only sees it in the shared chat history.
      if (!ownChat && payload.chat?.text) window.emojiUI?.handleChat?.(payload.chat);
    }
    // Reactions are echoed to the sender as well as every other participant.
    // Keep their matching ZDWA-style chat line across board re-renders for
    // this connection; unlike text messages, it remains deliberately local.
    if (payload.emoji) {
      window.emojiUI?.handleRemote?.(payload.emoji);
      if (rememberReactionChatEntry(payload.emoji)) renderGameState();
    }
    if (payload.zilch_error) {
      renderSocketError(message(payload.zilch_error.message_key, payload.zilch_error.params || {}));
    } else if (payload.error) {
      if (payload.error_code === "admin_help_completed") {
        state.stopped = true;
        window.clearTimeout(state.reconnectTimer);
        void window.__adminHelpController?.refresh();
        return;
      }
      if (payload.fatal) {
        state.stopped = true;
        // Tabs on the same device share these credentials. A transferred
        // connection stops here without erasing the new tab's resume data.
        if (!spectatorRoute && payload.error_code !== "session_replaced") clearLocalSession();
      }
      renderSocketError(friendlySocketError(payload.error));
    }
  });
  socket.addEventListener("close", () => {
    if (state.stopped || socket !== state.socket) return;
    // A terminal timeout frame can arrive immediately before the close event
    // on a busy mobile connection. The snapshot itself is enough to retire
    // this client even if another handler has not yet marked it stopped.
    if (terminalGameSockets.has(socket) || state.game?._finished || state.game?._aborted) {
      if (!state.terminalRollMoment) state.stopped = true;
      window.clearTimeout(state.reconnectTimer);
      return;
    }
    state.pendingAction = null;
    state.pendingOptionId = null;
    updateStatus(t("Der Weg zurück zum Tisch wird gesucht …"), "error");
    if (state.game) renderGameState();
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = window.setTimeout(connectGameSocket, 1_500);
  });
}

async function resolveGamePassphrase(details) {
  if (details?.admin_help_access === true) return "";
  if (!details?.locked || !gameId) return "";
  const stored = storedPassphrase(gameId);
  const candidate = stored || await requestPassphrase(details.name);
  if (candidate === null) return null;
  const passphrase = String(candidate || "").trim();
  try {
    const url = new URL(`/api/games/${encodeURIComponent(gameId)}`, window.location.origin);
    url.searchParams.set("check", "1");
    url.searchParams.set("pass", passphrase);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("wrong_passphrase");
    return rememberPassphrase(gameId, passphrase);
  } catch (_) {
    rememberPassphrase(gameId, "");
    renderNotice("Der Raumcode ist nicht gültig. Bitte öffne die Partie erneut.", { kind: "error" });
    return null;
  }
}

async function renderGame() {
  renderNotice("Zilch-Spiel wird geladen …");
  try {
    const response = await fetch(`/api/games/${encodeURIComponent(gameId)}`, { cache: "no-store" });
    const details = response.ok ? await response.json() : null;
    if (!details?.exists || details.game_type !== "zilch") {
      renderNotice("Zilch-Spiel nicht gefunden.", { kind: "error" });
      return;
    }
    const playMode = zilchPlayMode(details);
    const supported = (String(details.mode) === "1" && playMode === "solo")
      || (String(details.mode) === "2" && ["multiplayer", "cpu"].includes(playMode));
    if (!supported) {
      renderNotice("Dieser Zilch-Spielmodus ist noch nicht verfügbar.");
      return;
    }
    state.details = details;
    // A synchronous detail request can be the first path to discover a
    // timeout.  Render its terminal information directly rather than opening
    // a socket (or asking for a now-useless room code) that is intentionally
    // no longer allowed to rejoin the room.
    if (details.aborted) {
      if (!spectatorRoute) clearRememberedActiveGame(gameId);
      renderAbortedGameDetails(details);
      return;
    }
    if (!spectatorRoute) rememberActiveGame(gameId);
    const passphrase = await resolveGamePassphrase(details);
    if (passphrase === null) return;
    state.gamePassphrase = passphrase;
    if (spectatorRoute) {
      state.playerId = null;
    } else {
      const ownParticipant = (Array.isArray(details.participants) ? details.participants : [])
        .find(player => !isCpuParticipant(player) && Number(player.user_id) === Number(state.auth?.user?.id));
      const ownPlayer = (details.player_statuses || []).find(player => Number(player.user_id) === Number(state.auth?.user?.id));
      const connectionPlayerId = participantConnectionId(ownParticipant) || ownPlayer?.id;
      if (connectionPlayerId) state.playerId = String(connectionPlayerId);
    }
    connectGameSocket();
  } catch (_) {
    renderNotice(state.details?.play_mode === "cpu" ? "Die Partie gegen den Würfelwirt geht gerade nicht weiter." : "Zilch-Spiel konnte nicht geladen werden.", { kind: "error" });
  }
}

async function initialize() {
  if (!root || !content) return;
  if (accountRoute || statisticsRoute) accountLifecycle = initializeZilchAccountLifecycle();
  let appMode = spectatorRoute ? null : initializeAppMode({ mode: "zilch" });
  const authReady = loadAuth({ refresh: true }).then(async auth => {
    if (accountLifecycle && !accountLifecycle.acceptAuth(auth)) return false;
    state.auth = auth;
    if (!appMode) {
      let scopedZilchSpectator = null;
      const access = auth?.game_access || auth?.user?.game_access;
      if (gameId && auth?.authenticated && auth.user?.is_admin === true
          && access?.zilch_preview !== true && access?.zilch_public !== true) {
        const response = await fetch(`/api/games/${encodeURIComponent(gameId)}`, { cache: "no-store" });
        const details = response.ok ? await response.json() : null;
        if (details?.exists && details.game_type === "zilch" && details.admin_help_access === true) {
          scopedZilchSpectator = { userId: auth.user.id, pathname: window.location.pathname };
        }
      }
      appMode = initializeAppMode({ mode: "zilch", refreshOnInitialize: false, scopedZilchSpectator });
    }
    return appMode.applyAuth(auth);
  }).catch(() => false);
  const publicLobby = currentZilchRoute === "/" && root.dataset.zilchPublicLobby === "true";
  let lobbyReady = null;
  if (publicLobby) {
    renderShell();
    lobbyReady = renderLobby({ authReady });
  }
  if (!await authReady || (accountLifecycle && !accountLifecycle.current())) return;
  renderShell();
  if (accountRoute || currentZilchRoute === "/") {
    mountPasskeyPrompt(document.querySelector('[data-passkey-prompt]'), {
      auth: state.auth, accountUrl: zilchPath('/konto?passkey=1#settings'),
    });
  }
  if (gameId) document.addEventListener("keydown", handleZilchGameShortcut);
  document.addEventListener("click", async (event) => {
    const logoutButton = event.target instanceof Element
      ? event.target.closest("[data-zilch-logout]")
      : null;
    if (!logoutButton || logoutButton.disabled) return;
    logoutButton.disabled = true;
    logoutButton.setAttribute("aria-busy", "true");
    const message = document.querySelector("[data-zilch-logout-message]");
    if (message) { message.hidden = true; message.textContent = ""; }
    const publicLobby = state.auth?.game_access?.zilch_public === true
      || state.auth?.user?.game_access?.zilch_public === true;
    accountLifecycle?.beginLogout();
    const rollbackNavigation = appMode?.prepareNavigation?.();
    try {
      await logout();
      if (accountLifecycle && !accountLifecycle.canFinishLogout()) return;
      window.location.replace(publicLobby ? zilchPath("/") : zdwaAppEntryUrl());
    } catch (_) {
      if (accountLifecycle?.cancelLogout() === false) return;
      if (rollbackNavigation && !rollbackNavigation()) return;
      logoutButton.disabled = false;
      logoutButton.removeAttribute("aria-busy");
      if (message) { message.textContent = t("Abmelden fehlgeschlagen"); message.hidden = false; }
    }
  });
  if (resultId) await renderResult();
  else if (gameId) await renderGame();
  else if (playerAchievementsUsername) await renderPlayerAchievements();
  else if (accountRoute) await renderAccount();
  else if (achievementsRoute) await renderAchievements();
  else if (historyRoute) await renderHistory();
  else if (statisticsRoute) await renderStatistics();
  else if (leaderboardsRoute) await renderLeaderboards();
  else if (rulesRoute) await renderRules();
  else await (lobbyReady || renderLobby());
  if (accountLifecycle && !accountLifecycle.current()) return;
  // A terminal redirect may occur after an award dialog was dismissed or its
  // acknowledgement temporarily failed. On its own result page we can safely
  // resume only that game's pending presentation; unrelated historic reports
  // stay uninterrupted.
  if (authenticatedZilchPlayer() && resultId) {
    await presentPendingZilchAwards({ scope: `terminal:${resultId}` });
  } else if (authenticatedZilchPlayer() && !gameId && !playerAchievementsUsername) {
    await presentPendingZilchAwards({ scope: "page" });
  }
  if (accountLifecycle && !accountLifecycle.current()) return;
  if (accountRoute || currentZilchRoute === "/") initializeReleaseNotes({ context: "zilch" });
  if (currentZilchRoute === "/") initializePushOptInPrompt({ context: "zilch" });
}

window.addEventListener("beforeunload", () => {
  notebookResizeObserver?.disconnect();
  state.stopped = true;
  window.clearTimeout(state.reconnectTimer);
  window.clearTimeout(state.zilchMomentTimer);
  clearStartRollMoment();
  state.socket?.close();
  state.lobbyChat?.destroy();
});

window.addEventListener("resize", positionZilchEventOverlay);
window.addEventListener("scroll", positionZilchEventOverlay, { passive: true });

window.addEventListener("online", () => {
  if (gameId && !state.stopped && (!state.socket || state.socket.readyState === WebSocket.CLOSED)) connectGameSocket();
});

void initialize();
