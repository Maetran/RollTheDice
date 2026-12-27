const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

const GERMAN = "Der Spielserver ist gerade nicht erreichbar. Bitte prüfe deine Verbindung und lade die Seite neu.";
const ENGLISH = "The game server is currently unavailable. Please check your connection and reload the page.";

for (const [language, expected] of [["de", GERMAN], ["en", ENGLISH]]) {
  test(`the ZDWA lobby names the next step when the game server is unreachable (${language})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem("zdwa_language", value), language);
    await page.route("**/api/games", route => {
      if (route.request().method() !== "POST") return route.abort("failed");
      // The installed app's service worker answers a failed request like this.
      return route.fulfill({
        status: 503, contentType: "application/json",
        body: JSON.stringify({ detail: "backend_unavailable", message: "Der Spielserver ist nicht erreichbar." }),
      });
    });
    await page.goto("/");
    await expect(page.locator("#gamesList .connection-error")).toHaveText(expected);

    await page.fill("#playerName", "Offline");
    await page.click("#createBtn");
    await expect(page.locator("#createErr")).toHaveText(expected);
  });
}

test("a message from the game server itself is shown as is", async ({ page }) => {
  let status = 503;
  let body = { message: "Failed to fetch game data" };
  await page.route("**/api/games", route => (route.request().method() === "POST"
    ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
    : route.fallback()));
  await page.goto("/");
  await page.fill("#playerName", "Offline");
  await page.click("#createBtn");
  await expect(page.locator("#createErr")).toHaveText("Fehler: Failed to fetch game data");

  // The marker only counts together with the status the service worker sends.
  status = 409;
  body = { detail: "backend_unavailable" };
  await page.click("#createBtn");
  await expect(page.locator("#createErr")).toHaveText("Fehler: backend_unavailable");

  // A 503 without a readable message comes from a proxy in front of the server.
  status = 503;
  body = {};
  await page.click("#createBtn");
  await expect(page.locator("#createErr")).toHaveText(GERMAN);
});
