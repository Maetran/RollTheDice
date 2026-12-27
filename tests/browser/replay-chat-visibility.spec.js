const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });

const NOTE = {
  de: "Nachrichten von Spielern sehen nur angemeldete Mitspieler dieser Partie.",
  en: "Messages written by players are visible only to signed-in players of this game.",
};
const HEADING = { de: "Chatverlauf", en: "Chat History" };
const SYSTEM_LINE = {
  from_id: null, sender: "System", kind: "system", ts: "2026-12-20T18:45:00Z",
  text: "Superadmin: Zusatzwurf ausgeführt (freie Würfel: 2).",
};
const PLAYER_LINE = { from_id: "p1", sender: "Ada", kind: "chat", ts: "2026-12-20T18:46:00Z", text: "Gut gespielt" };

// The server decides what a visitor may read; the page only says when it held something back.
async function openReplay(page, language, chat) {
  const gameId = `replay-chat-${language}-${Math.random().toString(36).slice(2, 8)}`;
  await page.addInitScript(value => localStorage.setItem("zdwa_language", value), language);
  await page.route(`**/api/game_from_leaderboard/${gameId}`, route => route.fulfill({
    json: {
      game_id: gameId, gamename: "Stored chat", mode: "2", hardcore: false,
      finished_at: "2026-12-20T19:00:00Z",
      players: [{ id: "p1", name: "Ada", user_id: 71 }, { id: "p2", name: "Gast", user_id: null }],
      scoreboards: {
        p1: { reihen: [{ index: 1, rows: { "1": 1 } }] },
        p2: { reihen: [{ index: 1, rows: { "1": 1 } }] },
      },
      admin_edits: {},
      ...chat,
    },
  }));
  await page.goto(`/ergebnis/${gameId}`);
  await expect(page.locator("#contentMount .player-name-label").filter({ hasText: "Ada" }).first()).toBeVisible();
  return page.locator("#contentMount .readonly-chat");
}

for (const language of ["de", "en"]) {
  test(`replay says that player messages were withheld next to the public system lines (${language})`, async ({ page }) => {
    const section = await openReplay(page, language, { chat_history: [SYSTEM_LINE], chat_messages_hidden: true });

    await expect(section.locator("h2")).toHaveText(HEADING[language]);
    await expect(section.locator(".readonly-chat-note")).toBeVisible();
    await expect(section.locator(".readonly-chat-note")).toHaveText(NOTE[language]);
    await expect(section.locator(".readonly-chat-line")).toHaveCount(1);
    await expect(section.locator(".readonly-chat-line.system")).toBeVisible();
  });

  test(`replay keeps the note when no public line is left (${language})`, async ({ page }) => {
    const section = await openReplay(page, language, { chat_history: [], chat_messages_hidden: true });

    await expect(section.locator(".readonly-chat-note")).toBeVisible();
    await expect(section.locator(".readonly-chat-note")).toHaveText(NOTE[language]);
    await expect(section.locator(".readonly-chat-box")).toHaveCount(0);
  });
}

test("replay shows a complete history without any note", async ({ page }) => {
  const section = await openReplay(page, "de", { chat_history: [PLAYER_LINE, SYSTEM_LINE], chat_messages_hidden: false });

  await expect(section.locator(".readonly-chat-line")).toHaveCount(2);
  await expect(section.locator(".readonly-chat-note")).toHaveCount(0);
});

test("replay without chat and without withheld messages has no chat section", async ({ page }) => {
  const section = await openReplay(page, "de", { chat_history: [] });

  await expect(section).toHaveCount(0);
});

test("replay loads again when another account is signed in", async ({ page }) => {
  const gameId = "replay-chat-account-change";
  const account = id => ({ id, username: `Konto${id}`, csrf_token: "replay", preferred_language: "de", preferences: {} });
  let accountId = 71;
  let replayRequests = 0;
  await page.route("**/api/auth/me", route => route.fulfill({ json: { authenticated: true, user: account(accountId) } }));
  await page.route(`**/api/game_from_leaderboard/${gameId}`, route => {
    replayRequests += 1;
    return route.fulfill({ json: {
      game_id: gameId, gamename: "Stored chat", mode: "2", hardcore: false, finished_at: "2026-12-20T19:00:00Z",
      players: [{ id: "p1", name: "Ada", user_id: 71 }, { id: "p2", name: "Gast", user_id: null }],
      scoreboards: { p1: { reihen: [{ index: 1, rows: { "1": 1 } }] }, p2: { reihen: [{ index: 1, rows: { "1": 1 } }] } },
      admin_edits: {},
      ...(accountId === 71
        ? { chat_history: [PLAYER_LINE, SYSTEM_LINE], chat_messages_hidden: false }
        : { chat_history: [SYSTEM_LINE], chat_messages_hidden: true }),
    } });
  });
  // Returning to the tab makes the page shell read the signed-in account again.
  const returnToTab = async () => {
    const identity = page.waitForResponse("**/api/auth/me");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await identity;
  };
  await page.goto(`/ergebnis/${gameId}`);
  const section = page.locator("#contentMount .readonly-chat");
  await expect(section.locator(".readonly-chat-line.chat")).toHaveCount(1);

  // The same account confirmed again leaves the rendered view alone.
  await returnToTab();
  await returnToTab();
  await expect(section.locator(".readonly-chat-line.chat")).toHaveCount(1);
  expect(replayRequests).toBe(1);

  // Both accounts are signed in, so only the account ID tells them apart.
  accountId = 72;
  await returnToTab();
  await expect(section.locator(".readonly-chat-note")).toBeVisible();
  await expect(section.locator(".readonly-chat-line.chat")).toHaveCount(0);
  await expect(section.locator(".readonly-chat-line.system")).toHaveCount(1);
  expect(replayRequests).toBe(2);
});

const lateSpectator = async (page, gameId, errorCode) => {
  await page.route(`**/api/game_from_leaderboard/${gameId}`, route => route.fulfill({ json: {
    game_id: gameId, gamename: "Stored chat", mode: "2", hardcore: false, finished_at: "2026-12-20T19:00:00Z",
    players: [{ id: "p1", name: "Ada", user_id: 71 }, { id: "p2", name: "Gast", user_id: null }],
    scoreboards: { p1: { reihen: [{ index: 1, rows: { "1": 1 } }] }, p2: { reihen: [{ index: 1, rows: { "1": 1 } }] } },
    admin_edits: {}, chat_history: [SYSTEM_LINE], chat_messages_hidden: true,
  } }));
  await page.routeWebSocket(new RegExp(`/ws/${gameId}$`), socket => {
    socket.onMessage(raw => {
      if (JSON.parse(String(raw)).action !== "spectate_game") return;
      socket.send(JSON.stringify({ error: "Spiel ist bereits beendet", fatal: true, error_code: errorCode }));
      socket.close({ code: 1008 });
    });
  });
  await page.goto("/regeln");
  await page.goto(`/spiel/${gameId}?name=Zaungast&spectator=1`);
};

test("a late spectator of a finished game lands in its stored game view", async ({ page }) => {
  const gameId = "replay-chat-late-spectator";
  await lateSpectator(page, gameId, "game_result_available");

  await expect.poll(() => new URL(page.url()).pathname).toBe(`/ergebnis/${gameId}`);
  const section = page.locator("#contentMount .readonly-chat");
  await expect(section.locator(".readonly-chat-note")).toBeVisible();
  await expect(section.locator(".readonly-chat-line.system")).toHaveCount(1);

  // The game view replaces the room in the history: Back skips the closed room.
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe("/regeln");
});

test("a late spectator is told that the game ended while its result is not stored yet", async ({ page }) => {
  const gameId = "replay-chat-late-spectator-pending";
  await lateSpectator(page, gameId, "game_finished");

  await expect(page.getByText("Spiel ist bereits beendet")).toBeVisible();
  // The room keeps its own (spectator) address instead of opening a missing result.
  expect(new URL(page.url()).pathname).toBe(`/spiel/${gameId}/zuschauen`);
});
