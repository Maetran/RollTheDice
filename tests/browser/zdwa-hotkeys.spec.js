const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });

async function fixture(page) {
  await page.addInitScript(() => localStorage.setItem("rollthedice.tours.v1.guest", JSON.stringify({
    enabled: true, games: { zdwa: "dismissed", zilch: "dismissed", hausdepp: "dismissed" },
  })));
  await page.route("**/api/auth/tours/offer", route => route.fulfill({ json: {
    show: false, enabled: true, games: { zdwa: "dismissed", zilch: "dismissed", hausdepp: "dismissed" },
  } }));
  const actions = [];
  await page.routeWebSocket(/\/ws\/hotkeys-fixture$/, socket => {
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw));
      actions.push(message);
      if (message.action !== "join_game") return;
      socket.send(JSON.stringify({ player_id: "p1", resume_token: "hotkeys" }));
      socket.send(JSON.stringify({ scoreboard: {
        _name: "Hotkeys", _mode: "2", _hardcore: false,
        _players: [{ id: "p1", name: "Anna" }, { id: "p2", name: "Ben" }],
        _players_joined: 2, _expected: 2, _started: true, _finished: false,
        _aborted: false, _paused: false, _manual_pause: false, _offline_players: [],
        _connected: { p1: true, p2: true }, _turn: { player_id: "p1", roll_index: 1 },
        _dice: [2, 2, 3, 4, 5], _holds: [false, false, false, false, false],
        _rolls_used: 1, _rolls_max: 3, _scoreboards: { p1: {}, p2: {} },
        _admin_edits: {}, _superadmin_active: false, _announced_row4: null,
        _announced_by: null, _announced_board: null, _correction: { active: false },
        _teams: [], _scoreboards_by_team: {}, _results: null, _last_write_public: {},
        _has_last: { p1: false, p2: false }, _auto_single: false, _chat_history: [], suggestions: [],
      } }));
    });
  });
  await page.goto("/spiel/hotkeys-fixture?name=Anna");
  await expect(page.locator("#rollBtnInline")).toBeEnabled();
  const count = action => actions.filter(entry => entry.action === action).length;
  return {
    count,
    async expectNoRoll() {
      await page.waitForTimeout(400); // Longer than the delayed send behind the roll animation.
      expect(count("roll_dice")).toBe(0);
    },
    async expectOneRoll() {
      await expect.poll(() => count("roll_dice")).toBe(1);
    },
  };
}

for (const [label, key] of [["r", "r"], ["Space", "Space"]]) {
  test(`${label} rolls without a focused control`, async ({ page }) => {
    const server = await fixture(page);
    await page.keyboard.press(key);
    await server.expectOneRoll();
  });
}

for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
  test(`${modifier} shortcuts stay with the browser`, async ({ page }) => {
    const server = await fixture(page);
    const prevented = await page.evaluate(name => ["r", " ", "1"].map(key => {
      const event = new KeyboardEvent("keydown", { key, [name]: true, bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }), modifier);
    expect(prevented).toEqual([false, false, false]);
    await server.expectNoRoll();
    expect(server.count("set_hold")).toBe(0);
  });
}

test("an open leave dialog blocks rolling and Space activates its focused button", async ({ page }) => {
  const server = await fixture(page);
  await page.locator("#backToLobbyBtn").click();
  await expect(page.locator("#leavePauseBtn")).toBeFocused();
  await page.keyboard.press("r");
  await server.expectNoRoll();
  await page.keyboard.press("Space");
  await expect.poll(() => server.count("pause_game")).toBe(1);
  await server.expectNoRoll();
});

test("Space activates a control reached with Tab instead of rolling", async ({ page }) => {
  const server = await fixture(page);
  const focusedId = () => page.evaluate(() => document.activeElement?.id);
  for (let step = 0; step < 30 && await focusedId() !== "backToLobbyBtn"; step += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(page.locator("#backToLobbyBtn")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.locator("#leaveGameDialog")).toBeVisible();
  await server.expectNoRoll();
});

test("Space activates the focused entry of the open header menu", async ({ page }) => {
  const server = await fixture(page);
  await page.locator("#roomHeaderMenuToggle").click(); // The menu moves focus by script, not by Tab.
  await expect(page.locator('#roomHeaderMenuPanel [role="menuitem"]:visible').first()).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.locator("#roomHeaderMenuPanel")).toBeHidden();
  await server.expectNoRoll();
});

test("a keydown without a key is ignored", async ({ page }) => {
  const server = await fixture(page);
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.evaluate(() => document.dispatchEvent(new Event("keydown", { bubbles: true })));
  await server.expectNoRoll();
  expect(errors).toEqual([]);
});

test("Space still rolls after a die was clicked with the mouse", async ({ page }) => {
  const server = await fixture(page);
  await page.keyboard.press("Tab"); // The later pointer input supersedes keyboard focus.
  const die = page.locator('#diceBar .die[data-i="0"]');
  await die.click();
  await expect(die).toBeFocused();
  await page.keyboard.press("Space");
  await server.expectOneRoll();
  expect(server.count("set_hold")).toBe(1);
});

test("number keys hold dice and the chat input keeps its own keys", async ({ page }) => {
  const server = await fixture(page);
  await page.keyboard.press("2");
  await expect.poll(() => server.count("set_hold")).toBe(1);
  await page.locator("#chatToggle").click();
  const input = page.locator("#chatInput");
  await input.fill("");
  await input.pressSequentially("r 3");
  await expect(input).toHaveValue("r 3");
  await server.expectNoRoll();
  expect(server.count("set_hold")).toBe(1);
});
