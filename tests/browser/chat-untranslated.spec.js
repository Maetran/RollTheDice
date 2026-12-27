const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });

// Catalog phrases ("Punkte", "Spiel verlassen") that the English DOM translation
// would rewrite if user text were not marked as literal.
// The apostrophe guards the HTML escaping of every chat surface as well.
const USER_TEXT = "Ich hab's: keine Punkte mehr, bitte nicht das Spiel verlassen";
const SYSTEM_TEXT = "Spiel verlassen";

const chatEntry = (kind, text) => ({ from_id: "p2", sender: "Ben", text, ts: "2026-09-20T18:45:00Z", kind });

test("ZDWA table and replay chat keep user text verbatim in the English interface", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("zdwa_language", "en"));
  let table;
  await page.routeWebSocket(/\/ws\/chat-untranslated-fixture$/, socket => {
    table = socket;
    socket.onMessage(raw => {
      if (JSON.parse(String(raw)).action !== "join_game") return;
      socket.send(JSON.stringify({ player_id: "p1", resume_token: "chat-untranslated" }));
      socket.send(JSON.stringify({ scoreboard: {
        _name: "Literal chat", _mode: "2", _hardcore: false,
        _players: [{ id: "p1", name: "Anna" }, { id: "p2", name: "Ben" }],
        _players_joined: 2, _expected: 2, _started: true, _finished: false,
        _aborted: false, _paused: false, _manual_pause: false, _offline_players: [],
        _connected: { p1: true, p2: true }, _turn: { player_id: "p2", roll_index: 1 },
        _dice: [2, 2, 3, 4, 5], _holds: [false, false, false, false, false],
        _rolls_used: 1, _rolls_max: 3, _scoreboards: { p1: {}, p2: {} },
        _admin_edits: {}, _superadmin_active: false, _announced_row4: null,
        _announced_by: null, _announced_board: null, _correction: { active: false },
        _teams: [], _scoreboards_by_team: {}, _results: null, _last_write_public: {},
        _has_last: {}, _auto_single: false, suggestions: [],
        _chat_history: [chatEntry("chat", USER_TEXT), chatEntry("system", SYSTEM_TEXT)],
      } }));
    });
  });
  await page.goto("/spiel/chat-untranslated-fixture?name=Anna");

  const literal = page.locator('#chatBox .chat-line .chat-text[translate="no"]');
  await expect(literal).toHaveCount(1);
  await expect(literal).toHaveText(USER_TEXT, { useInnerText: false });
  const system = page.locator("#chatBox .chat-line.system .chat-text");
  await expect(system).toHaveText("Leave game");
  await expect(system).not.toHaveAttribute("translate");

  // A received message also shows up briefly as a bubble above the table.
  table.send(JSON.stringify({ chat: chatEntry("chat", USER_TEXT) }));
  const bubbles = page.locator(".chat-pop .txt");
  await expect(bubbles.first()).toHaveText(USER_TEXT);
  await expect(bubbles.first()).toHaveAttribute("translate", "no");
  table.send(JSON.stringify({ chat: chatEntry("system", SYSTEM_TEXT) }));
  await expect(bubbles.nth(1)).toHaveText("Leave game");
  await expect(bubbles.nth(1)).not.toHaveAttribute("translate");
  await expect(literal).toHaveCount(2);

  await page.evaluate(history => {
    const mount = document.createElement("div");
    mount.id = "replayFixture";
    document.body.append(mount);
    window.renderReadOnlyFromLeaderboard(mount, {
      mode: "1", players: [{ id: "p2", name: "Ben" }], scoreboards: {}, chat_history: history,
    });
  }, [chatEntry("chat", USER_TEXT), chatEntry("system", SYSTEM_TEXT)]);

  await expect(page.locator('#replayFixture .readonly-chat-line.chat .chat-text[translate="no"]')).toHaveText(USER_TEXT);
  const replaySystem = page.locator("#replayFixture .readonly-chat-line.system .chat-text");
  await expect(replaySystem).toHaveText("Leave game");
  await expect(replaySystem).not.toHaveAttribute("translate");
});

test("lobby chat keeps user text verbatim in the feed and in the popup", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("zdwa_language", "en"));
  // A mocked account: real registrations are rate-limited and shared by all specs.
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    authenticated: true,
    user: { id: 7, username: "Literal", csrf_token: "literal", preferred_language: "en", preferences: {} },
  } }));
  let lobbySocket;
  await page.routeWebSocket(/\/ws\/lobby-chat/, socket => { lobbySocket = socket; });
  await page.goto("/");
  await expect.poll(() => Boolean(lobbySocket)).toBe(true);
  const message = { kind: "message", id: 1, sender: "Ben", game_type: "zdwa", text: USER_TEXT, sent_at: "2026-09-20T18:45:00Z" };
  lobbySocket.send(JSON.stringify({ lobby_chat: message }));
  lobbySocket.send(JSON.stringify({ lobby_chat: { ...message, kind: "presence", id: 2, text: undefined } }));

  // Popups disappear after five seconds, so they are checked first.
  const toasts = page.locator(".lobby-chat-toast");
  await expect(toasts.first()).toHaveText(`Ben · zdwa: ${USER_TEXT}`);
  await expect(toasts.first()).toHaveAttribute("translate", "no");
  await expect(toasts.nth(1)).not.toHaveAttribute("translate");
  const text = page.locator(".lobby-chat__message:not(.lobby-chat__message--presence) .lobby-chat__text");
  await expect(text).toHaveText(USER_TEXT);
  await expect(text).toHaveAttribute("translate", "no");
  const presence = page.locator(".lobby-chat__message--presence .lobby-chat__text");
  await expect(presence).toHaveText("is now connected.");
  await expect(presence).not.toHaveAttribute("translate");
  await expect(page.locator('.lobby-chat__sender [translate="no"]')).toHaveText(["Ben", "Ben"]);
});
