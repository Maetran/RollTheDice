const { openPasswordLogin, signOutViaAccount } = require("./password-login");
const { test, expect } = require("@playwright/test");
const { expectTextContrast } = require("./contrast");
const { openChatWithKeyboardFocus, expectChatAboveKeyboard } = require("./chat-mobile");
const { readFile } = require("node:fs/promises");
const path = require("node:path");

async function captureLoadedAvatars(page, selector) {
  const avatars = page.locator(selector);
  for (let index = 0; index < await avatars.count(); index += 1) {
    await avatars.nth(index).scrollIntoViewIfNeeded();
    await expect(avatars.nth(index)).toHaveJSProperty("naturalWidth", 20);
  }
  await page.evaluate(selector => {
    window.__stableZilchAvatars = [...document.querySelectorAll(selector)];
    window.__stableZilchAvatarLoads = 0;
    for (const avatar of window.__stableZilchAvatars) {
      avatar.addEventListener("load", () => { window.__stableZilchAvatarLoads += 1; });
    }
  }, selector);
}

async function expectRetainedAvatars(page, selector) {
  await expect.poll(() => page.evaluate(selector => {
    const current = [...document.querySelectorAll(selector)];
    return window.__stableZilchAvatars.every(image => (
      image.isConnected && image.complete && image.naturalWidth === 20 && current.includes(image)
    ));
  }, selector)).toBe(true);
  await page.waitForTimeout(80);
  expect(await page.evaluate(() => window.__stableZilchAvatarLoads)).toBe(0);
}

async function mockAvatarAccount(page) {
  await page.route("**/api/**", route => route.fulfill({ json: {} }));
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    authenticated: false, user: null, game_access: { zilch_public: true },
  } }));
  await page.route("**/api/avatars/*", route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="purple"/></svg>',
  }));
  await page.addInitScript(() => { localStorage.setItem("zdwa_language", "de"); });
}

async function signIn(page, username, password) {
  await openPasswordLogin(page);
  await page.fill("#loginUsername", username);
  await page.fill("#loginPassword", password);
  await page.click("#loginForm button[type=submit]");
}

async function createUser(page, username, password, role = "user") {
  return page.evaluate(async ({ name, secret, userRole }) => {
    const me = await fetch("/api/auth/me", { cache: "no-store" }).then(response => response.json());
    const response = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.user.csrf_token },
      body: JSON.stringify({ username: name, temporary_password: secret, role: userRole }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }, { name: username, secret: password, userRole: role });
}

async function signInAsPreviewMani(page) {
  await page.goto("/");
  await signIn(page, "Admin", "temporary-password-123");
  await expect(page.locator("#authBadge")).toContainText("Admin");
  const mani = await createUser(page, "Mani", "mani-preview-password-123", "admin");
  expect([201, 400]).toContain(mani.status);
  await signOutViaAccount(page);
  await signIn(page, "Mani", "mani-preview-password-123");
  // Hausdepp now makes the chooser public before login. Wait for the actual
  // account identity so a following navigation cannot abort the login request.
  await expect(page.locator("#authBadge")).toContainText("Mani");
  await expect(page.locator("[data-game-switch]")).toBeVisible();
}

function board({
  playerId,
  totalPoints,
  roundPoints,
  active = false,
  zilchStreak = 0,
  rounds = [],
  finalRoundTriggeredBy = false,
  finalReplyPending = false,
}) {
  return {
    player_id: playerId,
    connected: true,
    active,
    total_points: totalPoints,
    round_points: roundPoints,
    zilch_streak: zilchStreak,
    rounds,
    final_round_triggered_by: finalRoundTriggeredBy,
    final_reply_pending: finalReplyPending,
  };
}

function baseSnapshot(overrides = {}) {
  return {
    _game_type: "zilch",
    _name: "Tischprobe",
    _players: [
      { id: "p1", name: "Mani", user_id: 2, connected: true },
      { id: "p2", name: "PreviewFriend", user_id: 3, connected: true },
    ],
    _participants: [
      { id: "p1", name: "Mani", type: "human", user_id: 2 },
      { id: "p2", name: "PreviewFriend", type: "human", user_id: 3 },
    ],
    _play_mode: "multiplayer",
    _mode: "2",
    _players_joined: 2,
    _expected: 2,
    _started: true,
    _finished: false,
    _aborted: false,
    _paused: false,
    _offline_players: [],
    _target_score: 10000,
    _zilch_ruleset: "zilch-house-v1",
    _zilch_start_roll: {
      phase: "resolved",
      player_ids: ["p1", "p2"],
      pending_player_ids: [],
      rolls: { p1: 6, p2: 3 },
      winner_id: "p1",
      version: 2,
    },
    _zilch_final_round: { triggered_by: "p2", pending_player_ids: ["p1"] },
    _chat_history: [],
    _gameplay_status: "playable",
    ...overrides,
  };
}

function fixtureSnapshots() {
  const hotDice = baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [0, 0, 0, 0, 0, 0],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 2,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 8400, roundPoints: 2000, active: true, finalReplyPending: true }),
      p2: board({ playerId: "p2", totalPoints: 10100, roundPoints: 0, finalRoundTriggeredBy: true }),
    },
    _round_points: { p1: 2000, p2: 0 },
    _total_points: { p1: 8400, p2: 10100 },
    _zilch_turn_state: {
      turn_id: 11,
      version: 4,
      phase: "confirmation_roll_required",
      roll_id: 7,
      rolls_used: 2,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [{ id: "fixture-hot-dice", points: 2000 }],
      round_points: 2000,
      confirmation_required: true,
      confirmation_reasons: ["hot_dice"],
      can_roll: true,
      can_select_hold: false,
      can_bank: false,
      bank_block_reason: "zilch_confirmation_required",
    },
    _zilch_quick_holds: [],
    _zilch_last_event: { type: "hold", option: { hot_dice: true, points: 2000 } },
  });

  const holdOptions = baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [1, 1, 1, 5, 2, 6],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 3,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 8400, roundPoints: 2000, active: true, finalReplyPending: true }),
      p2: board({ playerId: "p2", totalPoints: 10100, roundPoints: 0, finalRoundTriggeredBy: true }),
    },
    _round_points: { p1: 2000, p2: 0 },
    _total_points: { p1: 8400, p2: 10100 },
    _zilch_turn_state: {
      turn_id: 11,
      version: 5,
      phase: "awaiting_hold",
      roll_id: 8,
      rolls_used: 3,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [{ id: "fixture-hot-dice", points: 2000 }],
      round_points: 2000,
      confirmation_required: true,
      confirmation_reasons: ["hot_dice"],
      can_roll: false,
      can_select_hold: true,
      can_bank: false,
      bank_block_reason: "zilch_hold_required",
    },
    _zilch_quick_holds: [
      {
        id: "fixture-three-ones",
        combination_type: "three_ones",
        dice_indices: [0, 1, 2],
        dice_values: [1, 1, 1],
        points: 1000,
        label_key: "zilch.option.three_ones",
        label_params: {},
        roll_id: 8,
        requires_confirmation: true,
        hot_dice: false,
        free_roll: false,
        all_available_dice: false,
        follow_up_actions: ["zilch_roll_dice"],
      },
      {
        id: "fixture-single-five",
        combination_type: "single_five",
        dice_indices: [3],
        dice_values: [5],
        points: 50,
        label_key: "zilch.option.single_five",
        label_params: { count: 1 },
        roll_id: 8,
        requires_confirmation: false,
        hot_dice: false,
        free_roll: false,
        all_available_dice: false,
        follow_up_actions: ["zilch_roll_dice"],
      },
    ],
    _zilch_last_event: { type: "roll" },
  });

  const heldForConfirmation = baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [1, 1, 1, 5, 2, 6],
    _holds: [true, true, true, false, false, false],
    _rolls_used: 3,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 8400, roundPoints: 3000, active: true, finalReplyPending: true }),
      p2: board({ playerId: "p2", totalPoints: 10100, roundPoints: 0, finalRoundTriggeredBy: true }),
    },
    _round_points: { p1: 3000, p2: 0 },
    _total_points: { p1: 8400, p2: 10100 },
    _zilch_turn_state: {
      turn_id: 11,
      version: 6,
      phase: "confirmation_roll_required",
      roll_id: 8,
      rolls_used: 3,
      available_dice_indices: [3, 4, 5],
      held_dice_indices: [0, 1, 2],
      committed_holds: [{ id: "fixture-three-ones", points: 1000 }],
      round_points: 3000,
      confirmation_required: true,
      confirmation_reasons: ["three_ones"],
      can_roll: true,
      can_select_hold: false,
      can_bank: false,
      bank_block_reason: "zilch_confirmation_required",
    },
    _zilch_quick_holds: [],
    _zilch_last_event: {
      type: "hold",
      option: { id: "fixture-three-ones", requires_confirmation: true, points: 1000 },
    },
  });

  const thirdZilch = baseSnapshot({
    _turn: { player_id: "p2" },
    _dice: [0, 0, 0, 0, 0, 0],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 0,
    _zilch_boards: {
      p1: board({
        playerId: "p1",
        totalPoints: 7900,
        roundPoints: 0,
        zilchStreak: 3,
        finalReplyPending: true,
        rounds: [{ turn_id: 11, round: 5, event: "zilch", penalty: 500, total_after: 7900 }],
      }),
      p2: board({ playerId: "p2", totalPoints: 10100, roundPoints: 0, active: true, finalRoundTriggeredBy: true }),
    },
    _round_points: { p1: 0, p2: 0 },
    _total_points: { p1: 7900, p2: 10100 },
    _zilch_turn_state: {
      turn_id: 12,
      version: 0,
      phase: "ready_to_roll",
      roll_id: 0,
      rolls_used: 0,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [],
      round_points: 0,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: true,
      can_select_hold: false,
      can_bank: false,
      bank_block_reason: "zilch_bank_minimum_not_reached",
    },
    _zilch_quick_holds: [],
    _zilch_last_event: {
      type: "zilch",
      reason: "no_scoring_option",
      player_id: "p1",
      penalty: 500,
      rolled_dice: [1, 1, 1, 2, 3, 4],
      held_dice_indices: [0, 1, 2],
    },
  });

  return { hotDice, holdOptions, heldForConfirmation, thirdZilch };
}

function hotDiceChoiceSnapshot() {
  return baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [1, 2, 3, 4, 5, 6],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 2,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 4200, roundPoints: 0, active: true }),
      p2: board({ playerId: "p2", totalPoints: 3600, roundPoints: 0 }),
    },
    _round_points: { p1: 0, p2: 0 },
    _total_points: { p1: 4200, p2: 3600 },
    _zilch_turn_state: {
      turn_id: 17,
      version: 8,
      phase: "awaiting_hold",
      roll_id: 12,
      rolls_used: 2,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [],
      round_points: 0,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: false,
      can_select_hold: true,
      can_bank: false,
      bank_block_reason: "zilch_hold_required",
    },
    _zilch_quick_holds: [
      {
        id: "fixture-hot-straight",
        combination_type: "straight",
        dice_indices: [0, 1, 2, 3, 4, 5],
        dice_values: [1, 2, 3, 4, 5, 6],
        points: 2000,
        label_key: "zilch.option.straight",
        label_params: {},
        roll_id: 12,
        requires_confirmation: true,
        hot_dice: true,
        free_roll: true,
        all_available_dice: true,
        follow_up_actions: ["zilch_roll_dice"],
      },
      {
        id: "fixture-single-one-hot-compatible",
        combination_type: "single_one",
        dice_indices: [0],
        dice_values: [1],
        points: 100,
        label_key: "zilch.option.single_one",
        label_params: { count: 1 },
        roll_id: 12,
        requires_confirmation: false,
        hot_dice: false,
        free_roll: false,
        all_available_dice: false,
        follow_up_actions: ["zilch_roll_dice"],
      },
    ],
    _zilch_last_event: { type: "roll" },
  });
}

function threePairsHotDiceChoiceSnapshot() {
  const snapshot = hotDiceChoiceSnapshot();
  snapshot._dice = [2, 2, 3, 3, 6, 6];
  snapshot._zilch_quick_holds = [{
    ...snapshot._zilch_quick_holds[0],
    id: "fixture-hot-three-pairs",
    combination_type: "three_pairs",
    dice_values: [2, 2, 3, 3, 6, 6],
    points: 1500,
    label_key: "zilch.option.three_pairs",
  }];
  return snapshot;
}

function equalScoreRecommendationSnapshot() {
  const option = ({
    id,
    combinationType,
    diceIndices,
    diceValues,
    points,
    labelKey,
    labelParams = {},
  }) => ({
    id,
    combination_type: combinationType,
    components: [],
    dice_indices: diceIndices,
    dice_values: diceValues,
    points,
    label_key: labelKey,
    label_params: labelParams,
    roll_id: 22,
    requires_confirmation: false,
    confirmation_reasons: [],
    hot_dice: false,
    free_roll: false,
    all_available_dice: false,
    follow_up_actions: ["zilch_roll_dice", "zilch_bank_points"],
  });
  return baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [6, 5, 4, 4, 5, 1],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 2,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 4200, roundPoints: 400, active: true }),
      p2: board({ playerId: "p2", totalPoints: 3600, roundPoints: 0 }),
    },
    _round_points: { p1: 400, p2: 0 },
    _total_points: { p1: 4200, p2: 3600 },
    _zilch_turn_state: {
      turn_id: 27,
      version: 9,
      phase: "awaiting_hold",
      roll_id: 22,
      rolls_used: 2,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [{ id: "previous-hold", points: 400 }],
      round_points: 400,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: false,
      can_select_hold: true,
      can_bank: false,
      bank_block_reason: "zilch_hold_required",
    },
    _zilch_quick_holds: [
      option({
        id: "fixture-one-two-fives",
        combinationType: "combined",
        diceIndices: [1, 4, 5],
        diceValues: [5, 5, 1],
        points: 200,
        labelKey: "zilch.option.combined",
        labelParams: { component_count: 3 },
      }),
      option({
        id: "fixture-one-one-five",
        combinationType: "combined",
        diceIndices: [1, 5],
        diceValues: [5, 1],
        points: 150,
        labelKey: "zilch.option.combined",
        labelParams: { component_count: 2 },
      }),
      // The second physical five produces the same visible 1+5 choice and
      // must therefore be deduplicated, while 1 and 5+5 remain distinct 100s.
      option({
        id: "fixture-one-one-five-duplicate",
        combinationType: "combined",
        diceIndices: [4, 5],
        diceValues: [5, 1],
        points: 150,
        labelKey: "zilch.option.combined",
        labelParams: { component_count: 2 },
      }),
      option({
        id: "fixture-two-fives",
        combinationType: "combined",
        diceIndices: [1, 4],
        diceValues: [5, 5],
        points: 100,
        labelKey: "zilch.option.combined",
        labelParams: { component_count: 2 },
      }),
      option({
        id: "fixture-single-one",
        combinationType: "single_one",
        diceIndices: [5],
        diceValues: [1],
        points: 100,
        labelKey: "zilch.option.single_one",
        labelParams: { count: 1, face: 1 },
      }),
      option({
        id: "fixture-single-five",
        combinationType: "single_five",
        diceIndices: [1],
        diceValues: [5],
        points: 50,
        labelKey: "zilch.option.single_five",
        labelParams: { count: 1, face: 5 },
      }),
      option({
        id: "fixture-single-five-duplicate",
        combinationType: "single_five",
        diceIndices: [4],
        diceValues: [5],
        points: 50,
        labelKey: "zilch.option.single_five",
        labelParams: { count: 1, face: 5 },
      }),
    ],
    _zilch_last_event: { type: "roll" },
  });
}

function opponentTurnRecommendationSnapshot() {
  const snapshot = equalScoreRecommendationSnapshot();
  snapshot._turn = { player_id: "p2" };
  snapshot._zilch_boards = {
    p1: board({ playerId: "p1", totalPoints: 4200, roundPoints: 0 }),
    p2: board({ playerId: "p2", totalPoints: 3600, roundPoints: 400, active: true }),
  };
  snapshot._round_points = { p1: 0, p2: 400 };
  return snapshot;
}

function openingRollShortcutSnapshot() {
  const snapshot = baseSnapshot({
    _turn: { player_id: "p1" },
    _dice: [0, 0, 0, 0, 0, 0],
    _zilch_start_roll: {
      phase: "awaiting_rolls",
      player_ids: ["p1", "p2"],
      pending_player_ids: ["p1", "p2"],
      rolls: {},
      winner_id: null,
      version: 3,
    },
    _zilch_turn_state: {
      turn_id: 1,
      version: 0,
      phase: "ready_to_roll",
      roll_id: 0,
      rolls_used: 0,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [],
      round_points: 0,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: true,
      can_select_hold: false,
      can_bank: false,
      bank_block_reason: "zilch_bank_minimum_not_reached",
    },
    _zilch_quick_holds: [],
  });
  return snapshot;
}

function waitingRoomSnapshot() {
  return baseSnapshot({
    _players: [
      { id: "p1", name: "Mani", user_id: 2, connected: true },
    ],
    _participants: [
      { id: "p1", name: "Mani", type: "human", user_id: 2 },
    ],
    _players_joined: 1,
    _started: false,
    _turn: null,
    _dice: [0, 0, 0, 0, 0, 0],
    _holds: [false, false, false, false, false, false],
    _rolls_used: 0,
    _zilch_start_roll: null,
    _zilch_boards: {
      p1: board({ playerId: "p1", totalPoints: 0, roundPoints: 0 }),
    },
    _round_points: { p1: 0 },
    _total_points: { p1: 0 },
    _zilch_turn_state: null,
    _zilch_quick_holds: [],
  });
}

function cpuTurnSnapshot() {
  return baseSnapshot({
    _players: [
      { id: "connection-mani", name: "Mani", user_id: 2, connected: true },
    ],
    _participants: [
      { id: "human-mani", name: "Mani", type: "human", user_id: 2, connection_player_id: "connection-mani" },
      { id: "cpu-river", name: "Tischgeist", type: "cpu", user_id: null, connection_player_id: null, cpu_strategy: "aggressive" },
    ],
    _play_mode: "cpu",
    _turn: { player_id: "cpu-river" },
    _dice: [4, 4, 4, 5, 2, 6],
    _holds: [false, false, false, false, false, false],
    _zilch_boards: {
      "human-mani": board({ playerId: "human-mani", totalPoints: 8200, roundPoints: 0 }),
      "cpu-river": board({ playerId: "cpu-river", totalPoints: 7900, roundPoints: 400, active: true }),
    },
    _zilch_turn_state: {
      turn_id: 19,
      version: 3,
      phase: "awaiting_hold",
      roll_id: 4,
      rolls_used: 2,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [],
      round_points: 400,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: false,
      can_select_hold: true,
      can_bank: true,
      bank_block_reason: "",
    },
    _zilch_quick_holds: [
      {
        id: "cpu-three-fours",
        combination_type: "three_of_a_kind",
        dice_indices: [0, 1, 2],
        dice_values: [4, 4, 4],
        points: 400,
        label_key: "zilch.option.three_of_a_kind",
        label_params: { face: 4 },
        roll_id: 4,
        requires_confirmation: false,
        hot_dice: false,
        free_roll: false,
        all_available_dice: false,
      },
    ],
    _zilch_last_event: {
      type: "hold",
      actor_participant_id: "cpu-river",
      option: {
        combination_type: "three_of_a_kind",
        points: 400,
        label_key: "zilch.option.three_of_a_kind",
        label_params: { face: 4 },
      },
      cpu_reason_key: "zilch.cpu_reason.hold_high_value",
    },
  });
}

function soloTurnSnapshot() {
  return baseSnapshot({
    _players: [
      { id: "p1", name: "Mani", user_id: 2, connected: true },
    ],
    _participants: [
      { id: "p1", name: "Mani", type: "human", user_id: 2, connection_player_id: "p1" },
    ],
    _play_mode: "solo",
    _mode: "1",
    _players_joined: 1,
    _expected: 1,
    _zilch_start_roll: null,
    _zilch_final_round: null,
    _turn: { player_id: "p1" },
    _dice: [0, 0, 0, 0, 0, 0],
    _holds: [false, false, false, false, false, false],
    _zilch_boards: {
      p1: board({
        playerId: "p1",
        totalPoints: 6500,
        roundPoints: 0,
        active: true,
        rounds: [{ round: 3, event: "bank", points: 900 }],
      }),
    },
    _round_points: { p1: 0 },
    _total_points: { p1: 6500 },
    _zilch_turn_state: {
      turn_id: 41,
      version: 7,
      phase: "ready_to_roll",
      roll_id: 0,
      rolls_used: 0,
      available_dice_indices: [0, 1, 2, 3, 4, 5],
      held_dice_indices: [],
      committed_holds: [],
      round_points: 0,
      confirmation_required: false,
      confirmation_reasons: [],
      can_roll: true,
      can_select_hold: false,
      can_bank: false,
      bank_block_reason: "zilch_bank_minimum_not_reached",
    },
    _zilch_quick_holds: [],
    _zilch_solo_objective: {
      id: "reach_10000_fewest_turns",
      version: 1,
      parameters: {},
      progress: {
        target_score: 10000,
        total_points: 6500,
        turns: 3,
        rolls: 5,
        zilchs: 1,
        hot_dice_events: 1,
        highest_banked_round: 1200,
        active_duration_seconds: 420,
      },
      outcome: null,
    },
    _zilch_solo_metrics: {
      turns: 3,
      rolls: 5,
      zilchs: 1,
      hot_dice_events: 1,
      highest_banked_round: 1200,
      active_duration_seconds: 420,
      remaining_points: 3500,
    },
    _zilch_can_abandon: true,
    _zilch_last_event: { type: "bank", points: 900 },
  });
}

async function installGameScreenFixture(page, gameId, snapshots, detailsOverrides = {}) {
  const details = {
    exists: true,
    game_type: "zilch",
    name: "Tischprobe",
    mode: "2",
    locked: false,
    player_statuses: [],
    ...detailsOverrides,
  };
  await page.addInitScript(({ fixtureGameId, fixtureDetails, fixtureSnapshots }) => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const rawUrl = typeof input === "string" ? input : input?.url;
      const pathname = new URL(rawUrl || window.location.href, window.location.href).pathname;
      if (pathname === `/api/games/${fixtureGameId}`) {
        return Promise.resolve(new Response(JSON.stringify(fixtureDetails), {
          headers: { "Content-Type": "application/json" },
        }));
      }
      return originalFetch(input, init);
    };

    class FixtureWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = FixtureWebSocket.CONNECTING;
        this._listeners = new Map();
        window.__zilchGameScreenFixtureMessages = [];
        const socketPath = new URL(url, window.location.href).pathname;
        if (socketPath === `/ws/${encodeURIComponent(fixtureGameId)}`) {
          window.__zilchGameScreenFixtureSocketCount = (window.__zilchGameScreenFixtureSocketCount || 0) + 1;
          // Deterministic server-frame seam for presentation-only assertions.
          // It does not bypass any production endpoint or expose state outside
          // this isolated browser context.
          window.__zilchGameScreenFixturePush = payload => {
            this._emit("message", { data: JSON.stringify(payload) });
          };
          window.__zilchGameScreenFixtureClose = () => this.close();
        }
        window.setTimeout(() => {
          this.readyState = FixtureWebSocket.OPEN;
          this._emit("open", {});
        }, 0);
      }

      addEventListener(type, callback) {
        const callbacks = this._listeners.get(type) || [];
        callbacks.push(callback);
        this._listeners.set(type, callbacks);
      }

      send(rawMessage) {
        const message = JSON.parse(rawMessage);
        window.__zilchGameScreenFixtureMessages.push(message);
        if (message.action === "join_game" || message.action === "rejoin_game") {
          this._message({ player_id: "p1", resume_token: "fixture-resume" });
          this._message({ scoreboard: fixtureSnapshots.initial || fixtureSnapshots.hotDice });
        } else if (message.action === "spectate_game") {
          this._message({ spectator_id: "fixture-spectator", spectator: true });
          this._message({ scoreboard: fixtureSnapshots.initial || fixtureSnapshots.hotDice });
        } else if (message.action === "zilch_roll_dice") {
          const next = message.option_id
            ? (fixtureSnapshots.thirdZilch || fixtureSnapshots.heldForConfirmation || fixtureSnapshots.initial)
            : (fixtureSnapshots.holdOptions || fixtureSnapshots.initial);
          this._message({ scoreboard: next, zilch_event: next._zilch_last_event });
        } else if (message.action === "zilch_select_hold") {
          this._message({ scoreboard: fixtureSnapshots.heldForConfirmation, zilch_event: fixtureSnapshots.heldForConfirmation._zilch_last_event });
        } else if (message.action === "zilch_preview_selection") {
          const turn = (fixtureSnapshots.initial || fixtureSnapshots.hotDice)?._zilch_turn_state;
          if (turn) this._message({ zilch_draft_preview: {
            player_id: "p1",
            turn_id: turn.turn_id,
            version: turn.version,
            roll_id: turn.roll_id,
            dice_indices: message.dice_indices,
          } });
        } else if (message.action === "pause_game") {
          this._message({ paused: true, pause_remaining_label: "1 h 0 min" });
        } else if (message.action === "chat_message") {
          this._message({ chat: {
            from_id: "p1",
            sender: "Mani",
            text: message.text,
            ts: "2026-09-04T12:00:00+00:00",
            kind: "chat",
          } });
        } else if (message.action === "send_emoji") {
          // The social transport echoes reactions to the sender as well as to
          // the opponent. This is intentionally different from text chat.
          this._message({ emoji: {
            from_id: "p1",
            from: "Mani",
            emoji: message.emoji,
            ts: "2026-09-04T12:00:00+00:00",
          } });
        }
      }

      close() {
        this.readyState = FixtureWebSocket.CLOSED;
        this._emit("close", {});
      }

      _message(payload) {
        window.setTimeout(() => this._emit("message", { data: JSON.stringify(payload) }), 0);
      }

      _emit(type, event) {
        for (const callback of this._listeners.get(type) || []) callback(event);
      }
    }
    FixtureWebSocket.CONNECTING = 0;
    FixtureWebSocket.OPEN = 1;
    FixtureWebSocket.CLOSING = 2;
    FixtureWebSocket.CLOSED = 3;
    window.WebSocket = FixtureWebSocket;
  }, { fixtureGameId: gameId, fixtureDetails: details, fixtureSnapshots: snapshots });
}

async function enableStandaloneGameStyles(page) {
  // Playwright cannot emulate display-mode. Enable the actual standalone
  // stylesheet branches without copying or replacing their declarations.
  await page.evaluate(() => {
    const visit = rules => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule && rule.conditionText.includes("display-mode: standalone")) {
          rule.media.mediaText = "all";
        }
        if (rule.cssRules) visit(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) visit(sheet.cssRules);
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 1366 }, { width: 390, height: 844 }]) {
  test(`Zilch avatars stay loaded during lobby refreshes and reordered rankings at ${viewport.width}px`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport, hasTouch: viewport.width < 1200, isMobile: viewport.width < 600 });
    const page = await context.newPage();
    try {
      await mockAvatarAccount(page);
      let refreshed = false;
      const participants = [
        { id: "p1", user_id: 2, name: "Alice", type: "human", connected: true },
        { id: "p2", user_id: 3, name: "Birgit", type: "human", connected: true },
      ];
      const games = ["first", "second"].map(id => ({
        id, game_type: "zilch", name: `Avatar ${id}`, mode: "2", play_mode: "multiplayer",
        started: true, finished: false, aborted: false, spectator_available: true,
        participant_count: 2, expected_participants: 2, participants,
      }));
      await page.route(/\/api\/games(?:\?.*)?$/, route => route.fulfill({ json: {
        games: (refreshed ? [...games].reverse() : games).map(game => ({ ...game, progress: [
          { id: "p1", name: "Alice", points: refreshed ? 2500 : 1500 },
        ] })), online_users: 2,
      } }));
      await page.route("**/api/zilch/leaderboards?*", route => route.fulfill({ json: {
        entries: (refreshed ? [...participants].reverse() : participants).map((player, index) => ({
          user_id: player.user_id, username: player.name, rank: index + 1, wins: refreshed ? 8 : 7, turns: refreshed ? 12 : 13,
        })),
      } }));
      const shell = await readFile(path.join(__dirname, "../../app/static/zilch.html"), "utf8");
      await page.route("**/zilch", route => route.fulfill({ contentType: "text/html", body: shell }));
      await page.goto("/zilch");
      const selector = "#zilchRunningGames .player-avatar, .zilch-lobby-leaderboards .player-avatar";
      await expect(page.locator(selector)).toHaveCount(10);
      await captureLoadedAvatars(page, selector);
      refreshed = true;
      await page.locator("#zilchRefresh").click();
      await expect(page.locator("#zilchRunningGames")).toContainText("2'500");
      await expect(page.locator(".zilch-lobby-leaderboard-name").first()).toContainText("Birgit");
      await expectRetainedAvatars(page, selector);
      expect(await page.locator("#zilchRunningGames .player-avatar").evaluateAll(images => images.map(image => image.dataset.userAvatar))).toEqual(["2", "3", "2", "3"]);
      await expect(page.locator("#zilchRunningGames a[href$='/zuschauen']").first()).toHaveAttribute("href", "/zilch/spiel/second/zuschauen");

      await page.route("**/zilch/bestenlisten*", route => route.fulfill({ contentType: "text/html", body: shell }));
      await page.goto("/zilch/bestenlisten");
      const rankingSelector = "#zilchLeaderboardBody .player-avatar";
      await expect(page.locator(rankingSelector)).toHaveCount(2);
      await captureLoadedAvatars(page, rankingSelector);
      refreshed = false;
      await page.locator('[data-zilch-leaderboard-category="multiplayer_wins"]').click();
      await expect(page.locator(".zilch-leaderboard-table tbody tr").first()).toContainText("Alice");
      await expectRetainedAvatars(page, rankingSelector);
    } finally { await context.close(); }
  });

  test(`Zilch avatars stay loaded through game snapshots and chat updates at ${viewport.width}px`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport, hasTouch: viewport.width < 1200, isMobile: viewport.width < 600 });
    const page = await context.newPage();
    try {
      await mockAvatarAccount(page);
      const gameId = `stable-avatar-${viewport.width}`;
      const shell = await readFile(path.join(__dirname, "../../app/static/zilch.html"), "utf8");
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html", body: shell }));
      const snapshot = fixtureSnapshots().holdOptions;
      snapshot._zilch_final_round = null;
      snapshot._chat_history = [
        { from_id: "p1", sender: "Mani", user_id: 2, text: "First message", ts: "2026-09-22T12:00:00Z" },
        { from_id: "p1", sender: "Mani", user_id: 2, text: "Second message", ts: "2026-09-22T12:01:00Z" },
      ];
      await installGameScreenFixture(page, gameId, { initial: snapshot });
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator("[data-zilch-board-id]")).toHaveCount(2);
      const boardSelector = ".zilch-notebook-player .player-avatar";
      // On phones only the active notebook is displayed; test both images
      // after loading them naturally once in the desktop presentation.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator("[data-zilch-chat-toggle]").click();
      const selector = `${boardSelector}, #zilchChatHistory .player-avatar`;
      await expect(page.locator(selector)).toHaveCount(4);
      await captureLoadedAvatars(page, selector);
      await page.setViewportSize(viewport);
      await page.locator("[data-zilch-chat-toggle]").click();
      snapshot._zilch_boards.p1.total_points = 8500;
      snapshot._zilch_turn_state.version += 1;
      await page.evaluate(value => window.__zilchGameScreenFixturePush({ scoreboard: value }), snapshot);
      await expect(page.locator('[data-zilch-board-id="p1"] [data-zilch-total]')).toHaveAttribute("data-zilch-total", "8'500");
      await expectRetainedAvatars(page, selector);
      await page.locator("[data-zilch-chat-toggle]").click();
      await page.locator("#zilchChatInput").fill("Third message");
      await page.locator("#zilchChatForm button[type=submit]").click();
      await expect(page.locator("#zilchChatHistory")).toContainText("Third message");
      await expect(page.locator("#zilchChatInput")).toHaveValue("");
      await expect(page.locator('#zilchChatHistory li > span[translate="no"]')).toHaveCount(3);
      await expectRetainedAvatars(page, selector);
      // A different account in the same participant slot must receive its
      // own image, while the first player's decoded image stays connected.
      snapshot._participants[1].user_id = 4;
      snapshot._players[1].user_id = 4;
      await page.evaluate(value => window.__zilchGameScreenFixturePush({ scoreboard: value }), snapshot);
      await expect(page.locator('[data-zilch-board-id="p2"] .player-avatar')).toHaveAttribute("data-user-avatar", "4");
      expect(await page.evaluate(() => ({
        firstConnected: window.__stableZilchAvatars[0].isConnected,
        replacedConnected: window.__stableZilchAvatars[1].isConnected,
      }))).toEqual({ firstConnected: true, replacedConnected: false });
    } finally { await context.close(); }
  });
}

for (const transferred of [true, false]) {
  test(`a Zilch fatal ${transferred ? "session transfer preserves" : "rejection clears"} guest resume credentials`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      const gameId = `session-transfer-fixture-${transferred}`;
      const shell = await readFile(path.join(__dirname, "../../app/static/zilch.html"), "utf8");
      // Reuse the shipped room with browser-only auth and socket fixtures.
      // This regression never creates an account, game or Push notification.
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.route("**/api/auth/me", route => route.fulfill({ json: {
        authenticated: false, user: null, game_access: { zilch_public: true },
      } }));
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html", body: shell }));
      await installGameScreenFixture(page, gameId, { initial: hotDiceChoiceSnapshot() });
      await page.addInitScript(id => {
        localStorage.setItem("zdwa_language", "de");
        localStorage.setItem(`zilch_player_${id}`, "p1");
        localStorage.setItem(`zilch_resume_${id}`, "fixture-resume");
        sessionStorage.setItem(`zilch_guest_host_${id}`, "fixture-host");
      }, gameId);
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator("[data-zilch-board-id]")).toHaveCount(2);
      const error = transferred
        ? "Das Spiel wurde auf einem anderen Gerät fortgesetzt."
        : "Wiederaufnahme abgelehnt. Die gespeicherte Spieler-Sitzung passt nicht.";
      await page.evaluate(({ error, transferred }) => {
        window.__zilchGameScreenFixturePush({ error, fatal: true, ...(transferred ? { error_code: "session_replaced" } : {}) });
        window.__zilchGameScreenFixtureClose();
        window.dispatchEvent(new Event("online"));
      }, { error, transferred });
      await expect(page.locator("#zilchLiveStatus")).toContainText(error);
      expect(await page.evaluate(id => ({
        player: localStorage.getItem(`zilch_player_${id}`),
        resume: localStorage.getItem(`zilch_resume_${id}`),
        host: sessionStorage.getItem(`zilch_guest_host_${id}`),
      }), gameId)).toEqual(transferred
        ? { player: "p1", resume: "fixture-resume", host: "fixture-host" }
        : { player: null, resume: null, host: null });
      await page.waitForTimeout(1_700);
      expect(await page.evaluate(() => window.__zilchGameScreenFixtureSocketCount)).toBe(1);
    } finally {
      await context.close();
    }
  });
}

for (const theme of ["lcars", "light"]) {
  test(`${theme} mobile standalone dice stay visible after selecting all and deselecting individual dice`, async ({ browser, baseURL }, testInfo) => {
    const context = await browser.newContext({
      baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    });
    const page = await context.newPage();
    try {
      await page.addInitScript(value => localStorage.setItem("zilch_theme", value), theme);
      await signInAsPreviewMani(page);
      const response = await page.goto("/zilch");
      const shellHtml = await response.text();
      const snapshot = hotDiceChoiceSnapshot();
      snapshot._dice = [1, 1, 1, 1, 1, 1];
      snapshot._zilch_quick_holds = [6, 5, 4, 3, 2, 1].map(count => ({
        ...snapshot._zilch_quick_holds[0],
        id: `fixture-ones-${count}`,
        combination_type: count > 3 ? "combined" : count === 3 ? "three_ones" : "single_one",
        dice_indices: Array.from({ length: count }, (_, index) => index),
        dice_values: Array(count).fill(1),
        points: count >= 3 ? 1000 + (count - 3) * 100 : count * 100,
        label_key: "zilch.option.single_one",
        label_params: { count },
        hot_dice: count === 6,
        free_roll: count === 6,
        all_available_dice: count === 6,
      }));
      const gameId = `standalone-deselect-${theme}`;
      await installGameScreenFixture(page, gameId, { initial: snapshot });
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
        status: 200, contentType: "text/html; charset=utf-8", body: shellHtml,
      }));
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator(".zilch-dice .zilch-die")).toHaveCount(6);
      await enableStandaloneGameStyles(page);

      const expectVisibleDice = async () => {
        const geometry = await page.evaluate(() => [...document.querySelectorAll(".zilch-dice .zilch-die")].map(die => {
          const face = die.querySelector(".zilch-die__face");
          const dieRect = die.getBoundingClientRect();
          const faceRect = face.getBoundingClientRect();
          const rack = die.closest(".zilch-dice").getBoundingClientRect();
          const actions = document.querySelector(".zilch-dice-dock .zilch-action-cards").getBoundingClientRect();
          const centerX = faceRect.left + faceRect.width / 2;
          const centerY = faceRect.top + faceRect.height / 2;
          return {
            index: die.style.getPropertyValue("--die-index"),
            interactive: die.matches("button[data-zilch-die-index]"),
            dieTop: dieRect.top,
            dieBottom: dieRect.bottom,
            dieTarget: Math.min(dieRect.width, dieRect.height),
            viewportHeight: window.innerHeight,
            faceWidth: faceRect.width,
            faceHeight: faceRect.height,
            faceCenterOffset: Math.abs(centerY - (dieRect.top + dieRect.height / 2)),
            faceTop: faceRect.top,
            faceBottom: faceRect.bottom,
            rackTop: rack.top,
            rackBottom: rack.bottom,
            actionTop: actions.top,
            hit: die.contains(document.elementFromPoint(centerX, centerY)),
            filters: [die, face, face.querySelector(".zilch-die__pips")].map(element => getComputedStyle(element).filter),
          };
        }));
        for (const die of geometry) {
          expect(die.interactive, JSON.stringify(die)).toBe(true);
          expect(die.dieTop, JSON.stringify(die)).toBeGreaterThanOrEqual(-1);
          expect(die.dieBottom, JSON.stringify(die)).toBeLessThanOrEqual(die.viewportHeight + 1);
          expect(die.dieTarget, JSON.stringify(die)).toBeGreaterThanOrEqual(44);
          expect(die.faceWidth, JSON.stringify(die)).toBeGreaterThan(30);
          expect(die.faceHeight, JSON.stringify(die)).toBeGreaterThan(30);
          expect(die.faceCenterOffset, JSON.stringify(die)).toBeLessThan(3);
          expect(die.faceTop, JSON.stringify(die)).toBeGreaterThanOrEqual(die.rackTop - 8);
          expect(die.faceBottom, JSON.stringify(die)).toBeLessThanOrEqual(die.rackBottom + 4);
          expect(die.faceBottom, JSON.stringify(die)).toBeLessThanOrEqual(die.actionTop + 1);
          expect(die.hit, JSON.stringify(die)).toBe(true);
          if (theme === "lcars") expect(die.filters).toEqual(["none", "none", "none"]);
        }
      };

      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        // Exercise the shipped landing animation before changing the draft.
        await page.evaluate(value => window.__zilchGameScreenFixturePush({ scoreboard: value, zilch_event: { type: "roll" } }), snapshot);
        await expect.poll(() => page.locator(".zilch-dice").evaluate(rack => (
          rack.getAnimations({ subtree: true }).every(animation => animation.playState === "finished")
        ))).toBe(true);
        const combined = page.locator("[data-zilch-combined-score]");
        await combined.tap();
        await expect(page.locator(".zilch-die--selected")).toHaveCount(6);
        await expectVisibleDice();
        for (const index of [5, 4, 3, 2, 1, 0]) {
          await page.locator(`[data-zilch-die-index="${index}"]`).tap();
          await expect(page.locator(".zilch-die--selected")).toHaveCount(index);
          await expectVisibleDice();
          if (index === 5) await page.screenshot({ path: testInfo.outputPath(`${theme}-deselect-${width}.png`), fullPage: true });
        }
        // Selecting only a subset and removing one must behave identically.
        await page.locator('[data-zilch-die-index="0"]').tap();
        await page.locator('[data-zilch-die-index="1"]').tap();
        await page.locator('[data-zilch-die-index="1"]').tap();
        await expect(page.locator(".zilch-die--selected")).toHaveCount(1);
        await expectVisibleDice();
        await page.locator('[data-zilch-die-index="0"]').tap();
      }
      // Match the reported rack: removing the middle three from four threes,
      // a one and a five leaves five scoring dice worth 450 points.
      const mixed = JSON.parse(JSON.stringify(snapshot));
      mixed._dice = [3, 3, 1, 3, 3, 5];
      mixed._zilch_turn_state.roll_id += 1;
      mixed._zilch_turn_state.version += 1;
      mixed._zilch_quick_holds = [
        { indices: [0, 1, 2, 3, 4, 5], points: 750 },
        { indices: [0, 1, 2, 4, 5], points: 450 },
        { indices: [0, 1, 4], points: 300 },
        { indices: [2, 5], points: 150 },
        { indices: [2], points: 100 },
        { indices: [5], points: 50 },
      ].map(({ indices, points }, index) => ({
        ...snapshot._zilch_quick_holds[0],
        id: `fixture-mixed-${index}`,
        combination_type: "combined",
        label_key: "zilch.option.combined",
        label_params: {},
        roll_id: mixed._zilch_turn_state.roll_id,
        dice_indices: indices,
        dice_values: indices.map(dieIndex => mixed._dice[dieIndex]),
        points,
        hot_dice: indices.length === 6,
        free_roll: indices.length === 6,
        all_available_dice: indices.length === 6,
      }));
      await page.evaluate(value => window.__zilchGameScreenFixturePush({ scoreboard: value }), mixed);
      await page.locator("[data-zilch-combined-score]").tap();
      await expect(page.locator(".zilch-die--selected")).toHaveCount(6);
      await page.locator('[data-zilch-die-index="3"]').tap();
      await expect(page.locator(".zilch-die--selected")).toHaveCount(5);
      await expect(page.locator('[data-zilch-die-index="3"]')).toHaveAttribute("aria-pressed", "false");
      await expectVisibleDice();
      await page.screenshot({ path: testInfo.outputPath(`${theme}-mixed-middle-deselect.png`), fullPage: true });
      expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => (
        ["zilch_select_hold", "zilch_roll_dice", "zilch_bank_points"].includes(message.action)
      )))).toBe(false);
    } finally {
      await context.close();
    }
  });

  test(`${theme} notebook follows every new roll and score but preserves reading position during draft updates`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({
      baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    });
    const page = await context.newPage();
    try {
      await page.addInitScript(value => localStorage.setItem("zilch_theme", value), theme);
      await signInAsPreviewMani(page);
      const response = await page.goto("/zilch");
      const shellHtml = await response.text();
      const snapshot = fixtureSnapshots().holdOptions;
      snapshot._zilch_final_round = null;
      snapshot._zilch_last_event = { type: "hold" };
      for (const player of Object.values(snapshot._zilch_boards)) {
        player.rounds = Array.from({ length: 40 }, (_, index) => ({
          turn_id: index + 1, round: index + 1, event: "bank", points: 100, total_after: (index + 1) * 100,
        }));
      }
      const gameId = `notebook-follow-${theme}`;
      await installGameScreenFixture(page, gameId, { initial: snapshot, heldForConfirmation: snapshot });
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
        status: 200, contentType: "text/html; charset=utf-8", body: shellHtml,
      }));
      await page.goto(`/zilch/spiel/${gameId}`);
      const log = page.locator('[data-zilch-round-log="p1"]');
      await expect(log).toBeVisible();
      await enableStandaloneGameStyles(page);
      const expectBottom = async () => {
        await expect.poll(() => log.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      };
      const scrollUp = async () => {
        expect(await log.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(100);
        await log.evaluate(node => { node.scrollTop = 40; });
      };
      const pushTwice = async value => page.evaluate(next => {
        // Multiple frames before the next animation frame used to capture a
        // freshly rebuilt scrollTop=0 and lose the saved reading position.
        window.__zilchGameScreenFixturePush({ scoreboard: next });
        window.__zilchGameScreenFixturePush({ scoreboard: next });
      }, value);
      await expectBottom();
      await scrollUp();
      await page.locator('[data-zilch-die-index="0"]').tap();
      await expect.poll(() => log.evaluate(node => node.scrollTop)).toBe(40);
      await pushTwice(snapshot);
      await expect.poll(() => log.evaluate(node => node.scrollTop)).toBe(40);
      await page.evaluate(() => window.__zilchGameScreenFixturePush({ chat: {
        from_id: "p2", sender: "PreviewFriend", text: "Guter Wurf!", ts: "2026-09-08T18:00:00+00:00", kind: "chat",
      } }));
      await expect.poll(() => log.evaluate(node => node.scrollTop)).toBe(40);
      await log.evaluate(node => { node.scrollTop = node.scrollHeight; });
      await pushTwice(snapshot);
      await expectBottom();

      // Sending a roll itself must follow the latest score, even when a
      // delayed response temporarily repeats exactly the preceding snapshot.
      await page.locator('[data-zilch-die-index="1"]').tap();
      await page.locator('[data-zilch-die-index="2"]').tap();
      await scrollUp();
      await page.locator("[data-zilch-roll]").tap();
      await expectBottom();

      // An incoming roll, including the same six face values, also follows.
      for (const rollId of [9, 10]) {
        await scrollUp();
        snapshot._zilch_turn_state.roll_id = rollId;
        snapshot._zilch_turn_state.version += 1;
        snapshot._zilch_last_event = { type: "roll" };
        await pushTwice(snapshot);
        await expectBottom();
      }
      await scrollUp();
      snapshot._zilch_boards.p1.rounds.push({ turn_id: 41, round: 41, event: "bank", points: 150, total_after: 4150 });
      snapshot._zilch_last_event = { type: "bank", points: 150 };
      await pushTwice(snapshot);
      await expectBottom();
    } finally {
      await context.close();
    }
  });
}

test("CPU creation leaves the strategy to the server", async ({ browser, baseURL }) => {
  // Service workers intentionally keep authenticated Zilch documents
  // network-only, but a fresh blocked context also makes this request-payload
  // assertion independent from a prior suite's cached shell.
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    await page.goto("/zilch");

    const solo = page.locator("[data-zilch-play-mode='solo']");
    const cpu = page.locator("[data-zilch-play-mode='cpu']");
    const strategy = page.locator("#zilchCpuStrategy");
    const strategySelect = page.locator("#zilchCpuStrategySelect");

    await expect(solo).toHaveAttribute("aria-checked", "true");
    expect(await page.locator("[data-zilch-play-mode]").evaluateAll(nodes => nodes.map(node => node.dataset.zilchPlayMode))).toEqual(["solo", "multiplayer", "cpu"]);
    await expect(strategy).toBeHidden();

    await cpu.click();
    await expect(cpu).toHaveAttribute("aria-checked", "true");
    await expect(strategy).toBeVisible();
    await expect(strategySelect).toHaveCount(0);
    await expect(strategy).toContainText("für jede Partie ausgelost");

    let createPayload = null;
    await page.route("**/api/games", async route => {
      if (route.request().method() !== "POST") return route.continue();
      createPayload = route.request().postDataJSON();
      // A successful, controlled response verifies the real UI request without
      // adding a test-only backend route or weakening production validation.
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ game_id: "cpu-create-ui-fixture" }),
      });
    });
    await page.route("**/zilch/spiel/cpu-create-ui-fixture", route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><title>CPU fixture</title>",
    }));

    await Promise.all([
      page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/games"),
      page.locator("#zilchCreateForm button[type='submit']").click(),
    ]);
    expect(createPayload).toMatchObject({
      game_type: "zilch",
      mode: "2",
      play_mode: "cpu",
    });
    expect(Object.keys(createPayload).filter(key => key.includes("strategy"))).toEqual([]);
  } finally {
    await context.close();
  }
});

test("the solo create controls expose the fixed sprint and send no client objective parameters", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    await page.goto("/zilch");

    const solo = page.locator("[data-zilch-play-mode='solo']");
    await solo.click();
    await expect(solo).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#zilchSoloObjective")).toBeVisible();
    await expect(page.locator("#zilchSoloObjective")).toContainText(/10(?:'|,|’|\s)000/);
    await expect(page.locator("#zilchCpuStrategy")).toBeHidden();
    await expect(page.locator(".zilch-create-options")).toBeHidden();

    let createPayload = null;
    await page.route("**/api/games", async route => {
      if (route.request().method() !== "POST") return route.continue();
      createPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ game_id: "solo-create-ui-fixture" }),
      });
    });
    await page.route("**/zilch/spiel/solo-create-ui-fixture", route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><title>Solo fixture</title>",
    }));

    await Promise.all([
      page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/games"),
      page.locator("#zilchCreateForm button[type='submit']").click(),
    ]);
    expect(createPayload).toMatchObject({
      game_type: "zilch",
      mode: "1",
      play_mode: "solo",
    });
    expect(Object.keys(createPayload).filter(key => /objective|strategy|pass/i.test(key))).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a newly created owned solo run is presented as continue, never as a joinable seat", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    await page.route(/\/api\/games(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (route.request().method() !== "GET" || url.searchParams.get("game_type") !== "zilch") return route.continue();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          games: [{
            id: "solo-owned-lobby-fixture",
            game_type: "zilch",
            name: "Mein Sprint",
            mode: "1",
            play_mode: "solo",
            started: false,
            finished: false,
            aborted: false,
            participant_count: 1,
            expected_participants: 1,
            my_solo_host: true,
            participants: [{ id: "p1", name: "Mani", type: "human", user_id: 2, connected: true }],
            solo_objective: {
              id: "reach_10000_fewest_turns",
              version: 1,
              parameters: {},
              progress: { target_score: 10000, total_points: 0, turns: 0, rolls: 0, zilchs: 0, hot_dice_events: 0, highest_banked_round: 0, active_duration_seconds: 0 },
              outcome: null,
              name_key: "zilch.solo_objective.reach_10000_fewest_turns.name",
              description_key: "zilch.solo_objective.reach_10000_fewest_turns.description",
              metrics: { target_score: 10000, total_points: 0, turns: 0, rolls: 0, zilchs: 0, hot_dice_events: 0, highest_banked_round: 0, active_duration_seconds: 0, remaining_points: 10000 },
            },
            solo_metrics: { target_score: 10000, total_points: 0, turns: 0, rolls: 0, zilchs: 0, hot_dice_events: 0, highest_banked_round: 0, active_duration_seconds: 0, remaining_points: 10000 },
          }],
          online_users: 1,
        }),
      });
    });
    await page.route("**/api/zilch/results", route => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ results: [] }),
    }));

    await page.goto("/zilch");
    const running = page.locator("#zilchRunningGames");
    await expect(running).toContainText(/Solo-Sprint|Solo sprint/);
    await expect(running).toContainText(/Solo-Lauf fortsetzen|Continue solo run/);
    await expect(running.getByRole("link", { name: /Solo-Lauf fortsetzen|Continue solo run/ })).toHaveAttribute("href", "/zilch/spiel/solo-owned-lobby-fixture");
    await expect(running).not.toContainText(/Beitreten|Join/);
    await expect(page.locator("#zilchWaitingGames")).not.toContainText("Mein Sprint");
  } finally {
    await context.close();
  }
});

test("the Zilch lobby lists a live human duel with both players and a watch link", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    await page.route(/\/api\/games(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (route.request().method() !== "GET" || url.searchParams.get("game_type") !== "zilch") return route.continue();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          games: [{
            id: "watchable-lobby-fixture",
            game_type: "zilch",
            name: "Abendrunde",
            mode: "2",
            play_mode: "multiplayer",
            started: true,
            finished: false,
            aborted: false,
            paused: false,
            locked: false,
            participant_count: 2,
            expected_participants: 2,
            spectator_available: true,
            current_player_id: "p2",
            current_player_name: "Birgit",
            participants: [
              { id: "p1", name: "Alice", type: "human", connected: true },
              { id: "p2", name: "Birgit", type: "human", connected: true },
            ],
            progress: [
              { id: "p1", name: "Alice", points: 1500 },
              { id: "p2", name: "Birgit", points: 1200 },
            ],
          }],
          online_users: 3,
        }),
      });
    });
    await page.goto("/zilch");

    const running = page.locator("#zilchRunningGames");
    await expect(running).toContainText("Alice");
    await expect(running).toContainText("Birgit");
    const watch = running.getByRole("link", { name: /Zuschauen|Watch/ });
    await expect(watch).toHaveAttribute("href", "/zilch/spiel/watchable-lobby-fixture/zuschauen");
    await expect(page.getByRole("button", { name: "Alle Bestenlisten" })).toHaveClass(/zilch-lobby-ranking-action/);
    await expect(page.getByRole("heading", { name: "Zilch-Ranglisten" })).toHaveCSS("color", "rgb(255, 253, 245)");
    await expect(page.locator("#zilchWaitingGames")).not.toContainText("Abendrunde");
  } finally {
    await context.close();
  }
});

test("a private solo result keeps its actions usable when background awards are unavailable", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const resultId = "solo-result-screen-fixture";
    const result = {
      schema_version: 2,
      payload_kind: "zilch_solo_result",
      game_type: "zilch",
      game_id: resultId,
      game_name: "Mein Sprint",
      ruleset: "zilch-house-v1",
      play_mode: "solo",
      mode: "1",
      target_score: 10000,
      started_at: "2026-09-03T10:00:00+00:00",
      finished_at: "2026-09-03T10:08:00+00:00",
      duration_seconds: 480,
      participants: [{ participant_id: "p1", display_name: "Mani", participant_type: "human", user_id: 2 }],
      participant_order: ["p1"],
      boards: {
        p1: {
          participant_id: "p1",
          total_points: 10050,
          round_points: 0,
          zilch_streak: 0,
          rounds: [{ turn_id: 1, round: 1, event: "bank", points: 10050, rolls_used: 5, hot_dice_events: 0 }],
        },
      },
      totals: { p1: 10050 },
      objective: {
        id: "reach_10000_fewest_turns",
        version: 1,
        parameters: {},
        progress: { target_score: 10000, total_points: 10050, turns: 1, rolls: 5, zilchs: 0, hot_dice_events: 0, highest_banked_round: 10050, active_duration_seconds: 420 },
        outcome: "completed",
        ranking: { primary: "turns", tie_breakers: ["rolls", "zilchs", "active_duration_seconds"] },
      },
      outcome: { status: "completed", objective_completed: true },
      metrics: {
        turns: 1,
        rolls: 5,
        zilch_count: 0,
        hot_dice_events: 0,
        hot_dice_events_complete: true,
        highest_banked_round: 10050,
        active_duration_seconds: 420,
        remaining_points: 0,
        zilch_penalties: [],
      },
    };
    await page.route(`**/api/zilch/results/${resultId}`, route => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ result }),
    }));
    await page.route(`**/zilch/ergebnis/${resultId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.route("**/api/zilch/achievements/pending", route => route.fulfill({
      status: 503,
      json: { detail: "temporary award outage" },
    }));

    await page.goto(`/zilch/ergebnis/${resultId}`);
    await expect(page.locator("#zilchLiveAnnouncements")).toContainText(/Zilch-Award konnte nicht bestätigt werden|Zilch award could not be acknowledged/);
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();
    await expect(page.locator(".zilch-result-moments--pending")).toHaveCount(0);
    await expect(page.locator(".zilch-result-board")).toHaveCount(1);
    await expect(page.locator(".zilch-result-summary")).toContainText(/Solo-Ergebnis|Solo result/);
    await expect(page.locator(".zilch-result-summary")).toContainText(/Solo-Ziel|Solo objective/);
    await expect(page.locator(".zilch-result-summary")).toContainText(/10(?:'|,|’|\s)000/);
    const soloActions = page.locator(".zilch-result-actions");
    await expect(soloActions.getByRole("button", { name: /Neues Solo|New solo/ })).toBeVisible();
    await expect(soloActions.getByRole("link", { name: /Zur Zilch-Lobby|Back to Zilch lobby/ })).toBeVisible();
    expect(await soloActions.evaluate(actions => {
      const summary = document.querySelector(".zilch-result-summary");
      return Boolean(summary && (actions.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_PRECEDING));
    })).toBe(true);
    // Only the final score, objective and actions are initially expanded.
    // The existing report remains reachable through its own disclosure.
    await expect(page.locator(".zilch-solo-objective, .zilch-solo-metrics")).toHaveCount(0);
    await expect(page.locator(".zilch-result-details")).not.toHaveAttribute("open");
    await expect(page.locator(".zilch-result-metrics")).toBeHidden();
    await page.locator(".zilch-result-details > summary").click();
    await expect(page.locator(".zilch-result-metrics")).toContainText(/Züge|Turns/);
    await expect(page.locator(".zilch-result-metrics")).toContainText(/Würfe|Rolls/);
    await expect(page.locator(".zilch-result-metrics")).toContainText(/Aktive Dauer|Active duration/);
    await expect(page.locator(".zilch-result-metrics")).toContainText("5");
    await expect(page.locator(".zilch-result-start-roll")).toHaveCount(0);
    await expect(page.locator(".zilch-result-final-round")).toHaveCount(0);
    await expect(page.locator(".zilch-result-board")).toContainText("Mani");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await expect(page.locator(".zilch-result-metrics")).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

test("a CPU participant is rendered from the authoritative participant snapshot without a fake online state", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();

    const gameId = "cpu-screen-fixture";
    await installGameScreenFixture(
      page,
      gameId,
      { initial: cpuTurnSnapshot() },
      { play_mode: "cpu", participants: [
        { id: "human-mani", type: "human", user_id: 2, connection_player_id: "connection-mani" },
        { id: "cpu-river", type: "cpu", user_id: null, connection_player_id: null, cpu_strategy: "aggressive" },
      ] },
    );
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    const cpuBoard = page.locator('[data-zilch-board-id="cpu-river"]');
    await expect(cpuBoard).toContainText("Tischgeist");
    await expect(cpuBoard).toContainText(/Würfelwirt|Dice keeper/);
    await expect(cpuBoard.locator(".zilch-connection-dot")).toHaveCount(0);
    await expect(page.locator("#zilchLiveStatus")).toContainText(/Würfelwirt überlegt|dice keeper is thinking/i);
    await expect(page.locator(".zilch-event")).toHaveCount(0);
    await expect(page.locator("[data-zilch-commit-hold]")).toHaveCount(0);
    await expect(page.locator("[data-zilch-roll]")).toBeDisabled();
    await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
  } finally {
    await context.close();
  }
});

test("a Zilch roll remains visible for 650 ms before the overlay and turn handoff", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  await page.clock.install({ time: new Date("2026-09-04T12:00:00Z") });
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const snapshots = fixtureSnapshots();
    const gameId = "zilch-roll-reveal-fixture";
    await installGameScreenFixture(page, gameId, { initial: snapshots.heldForConfirmation });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);
    await expect.poll(() => page.evaluate(() => typeof window.__zilchGameScreenFixturePush)).toBe("function");
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);

    await page.evaluate(zilchSnapshot => {
      window.__zilchGameScreenFixturePush({
        scoreboard: zilchSnapshot,
        zilch_event: zilchSnapshot._zilch_last_event,
      });
    }, snapshots.thirdZilch);

    const visibleFaces = () => page.locator(".zilch-dice .zilch-die__pips").evaluateAll(groups => (
      groups.map(group => group.querySelectorAll("circle").length)
    ));
    const overlay = page.locator("[data-zilch-event-overlay]");
    await expect(page.locator(".zilch-dice")).toHaveClass(/is-landing/);
    expect(await visibleFaces()).toEqual([1, 1, 1, 2, 3, 4]);
    await expect(page.locator(".zilch-die--held")).toHaveCount(3);
    await expect(overlay).toBeHidden();
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-zilch-board-id="p2"]')).toHaveClass(/is-inactive/);

    await page.clock.runFor(649);
    expect(await visibleFaces()).toEqual([1, 1, 1, 2, 3, 4]);
    await expect(overlay).toBeHidden();
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);

    await page.clock.runFor(1);
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("ZILCH!");
    await expect(overlay).toContainText("−500");
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);

    await page.clock.runFor(1_351);
    await expect(overlay).toBeHidden();
    await expect(page.locator('[data-zilch-board-id="p2"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-inactive/);
  } finally {
    await context.close();
  }
});

test("an incoming CPU roll lands visibly without a local roll action", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const cpuRoll = cpuTurnSnapshot();
    const cpuRollEvent = {
      type: "roll",
      player_id: "cpu-river",
      actor_participant_id: "cpu-river",
      turn_id: 19,
      roll_id: 4,
      cpu_reason_key: "zilch.cpu_reason.roll_for_target",
    };
    cpuRoll._zilch_last_event = cpuRollEvent;
    const cpuReady = {
      ...cpuRoll,
      _dice: [0, 0, 0, 0, 0, 0],
      _zilch_turn_state: {
        ...cpuRoll._zilch_turn_state,
        version: 2,
        phase: "ready_to_roll",
        roll_id: 3,
        rolls_used: 1,
        can_roll: true,
        can_select_hold: false,
        can_bank: false,
      },
      _zilch_quick_holds: [],
      _zilch_last_event: {
        type: "cpu_thinking",
        actor_participant_id: "cpu-river",
      },
    };
    const gameId = "cpu-roll-landing-fixture";
    await installGameScreenFixture(
      page,
      gameId,
      { initial: cpuReady },
      { play_mode: "cpu", participants: cpuReady._participants },
    );
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    await expect.poll(() => page.evaluate(() => typeof window.__zilchGameScreenFixturePush)).toBe("function");
    await expect(page.locator(".zilch-dice")).not.toHaveClass(/is-landing/);
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(
      message => message.action === "zilch_roll_dice",
    ))).toBe(false);

    await page.evaluate(({ scoreboard, event }) => {
      window.__zilchGameScreenFixturePush({ scoreboard, zilch_event: event });
    }, { scoreboard: cpuRoll, event: cpuRollEvent });

    await expect(page.locator(".zilch-dice")).toHaveClass(/is-landing/);
    expect(await page.locator(".zilch-dice .zilch-die__pips").evaluateAll(groups => (
      groups.map(group => group.querySelectorAll("circle").length)
    ))).toEqual([4, 4, 4, 5, 2, 6]);
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(
      message => message.action === "zilch_roll_dice",
    ))).toBe(false);
  } finally {
    await context.close();
  }
});

test("a finished Zilch game starts the same mode again with one click", async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "finished-restart-fixture";
    const finished = baseSnapshot({
      _finished: true,
      _turn: null,
      _zilch_outcome: { tied: false, winner_ids: ["p1"] },
      _zilch_boards: {
        p1: board({ playerId: "p1", totalPoints: 10400, roundPoints: 0 }),
        p2: board({ playerId: "p2", totalPoints: 9300, roundPoints: 0 }),
      },
      _zilch_turn_state: null,
      _zilch_quick_holds: [],
    });
    await installGameScreenFixture(page, gameId, { initial: finished }, { play_mode: "multiplayer" });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));

    let createPayload = null;
    await page.route("**/api/games", async route => {
      if (route.request().method() !== "POST") return route.continue();
      createPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ game_id: "restarted-ui-fixture" }),
      });
    });
    await page.route("**/zilch/spiel/restarted-ui-fixture", route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><title>Restart fixture</title>",
    }));

    await page.goto(`/zilch/spiel/${gameId}`);
    const restart = page.locator("[data-zilch-new-round]");
    await expect(restart).toBeVisible();
    await expect(restart).toHaveText(/Neue Runde|New round/);
    await expect(page.locator(".zilch-result-summary")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("zilch-two-player-compact-result.png") });
    await Promise.all([
      page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/games"),
      restart.click(),
    ]);
    expect(createPayload).toMatchObject({
      name: "Tischprobe",
      game_type: "zilch",
      mode: "2",
      play_mode: "multiplayer",
    });
  } finally {
    await context.close();
  }
});

test("the Zilch leave control mirrors ZDWA's stay, pause, and lobby choices", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "leave-flow-fixture";
    const live = fixtureSnapshots().hotDice;
    await installGameScreenFixture(page, gameId, { initial: live }, { play_mode: "multiplayer" });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));

    await page.goto(`/zilch/spiel/${gameId}`);
    const leave = page.locator("#zilchLeaveGameBtn");
    await expect(leave).toBeVisible();
    await leave.click();
    const dialog = page.locator("#appDialog");
    await expect(dialog).toContainText(/Zur Lobby wechseln|Return to Lobby/);
    await expect(dialog.getByRole("button", { name: /Pause/ })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /Zur Lobby|Return to Lobby/ })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /Im Spiel bleiben|Stay in Game/ })).toBeVisible();
    await dialog.getByRole("button", { name: /Im Spiel bleiben|Stay in Game/ }).click();
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "pause_game" }),
      expect.objectContaining({ action: "end_game" }),
    ]));

    await leave.click();
    await dialog.getByRole("button", { name: /Pause/ }).click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "pause_game" }),
    ]));
    await expect(dialog).toContainText(/Spiel pausiert|Game paused/);
    await Promise.all([
      page.waitForURL(/\/zilch$/),
      dialog.getByRole("button", { name: /Zur Lobby|Return to Lobby/ }).click(),
    ]);

    await page.goto(`/zilch/spiel/${gameId}`);
    const secondLeave = page.locator("#zilchLeaveGameBtn");
    await expect(secondLeave).toBeVisible();
    await secondLeave.click();
    await page.locator("#appDialog").getByRole("button", { name: /Zur Lobby|Return to Lobby/ }).click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "end_game" }),
    ]));
    await page.evaluate(snapshot => {
      window.__zilchGameScreenFixturePush({ notice: { type: "ended", by: "Mani" } });
      window.__zilchGameScreenFixturePush({ scoreboard: snapshot });
    }, {
      ...live,
      _started: false,
      _finished: true,
      _aborted: true,
      _abort_reason: "manual",
      _turn: null,
      _zilch_turn_state: null,
      _zilch_quick_holds: [],
    });
    await expect(page.locator("#appDialog")).toContainText(/Spiel abgebrochen|Game aborted/);
    await expect(page.locator("#appDialog")).toContainText(/Mani.*(?:beendet|ended)/);
    await Promise.all([
      page.waitForURL(/\/zilch$/),
      page.locator("#appDialog").getByRole("button", { name: /Zur Lobby|Return to Lobby/ }).click(),
    ]);
  } finally {
    await context.close();
  }
});

test("an inactivity-aborted Zilch game gives every player a clear lobby way out", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "inactivity-abort-fixture";
    const timedOut = baseSnapshot({
      _started: false,
      _finished: true,
      _aborted: true,
      _abort_reason: "inactivity_timeout",
      _turn: null,
      _zilch_outcome: null,
      _zilch_boards: {
        p1: board({ playerId: "p1", totalPoints: 4200, roundPoints: 0 }),
        p2: board({ playerId: "p2", totalPoints: 3900, roundPoints: 0 }),
      },
      _round_points: { p1: 0, p2: 0 },
      _total_points: { p1: 4200, p2: 3900 },
      _zilch_turn_state: null,
      _zilch_quick_holds: [],
    });
    const live = fixtureSnapshots().hotDice;
    await installGameScreenFixture(page, gameId, { initial: live }, {
      play_mode: "multiplayer",
      finished: false,
      aborted: false,
    });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));

    await page.goto(`/zilch/spiel/${gameId}`);
    await expect(page.locator(".zilch-dice")).toBeVisible();
    await page.evaluate(snapshot => window.__zilchGameScreenFixturePush({ scoreboard: snapshot }), timedOut);

    const terminal = page.locator(".zilch-final-result--aborted");
    await expect(terminal).toBeVisible();
    await expect(terminal).toContainText(/Partie wegen langer Pause beendet|Game ended after a long pause/);
    await expect(terminal).toContainText(/Nach einer Stunde ohne Aktivität|after one hour without activity/);
    await expect(terminal.getByRole("link", { name: /Zur Zilch-Lobby|Back to Zilch lobby/ })).toHaveAttribute("href", "/zilch");
    await expect(page.locator("[data-zilch-new-round]")).toHaveCount(0);
    await expect(page.locator("[data-zilch-reconnect]")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureSocketCount)).toBe(1);
    await page.evaluate(() => window.__zilchGameScreenFixtureClose());
    await page.waitForTimeout(1_700);
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureSocketCount)).toBe(1);
  } finally {
    await context.close();
  }
});

test("an abandoned solo run keeps score and result balanced with clear actions", async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    serviceWorkers: "block",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "abandoned-solo-layout-fixture";
    // The first terminal broadcast is deliberately not yet durable.  It must
    // keep the player on the local completion summary until the finalizer
    // publishes its result route in the following frame.
    const terminalPending = baseSnapshot({
      _players: [{ id: "p1", name: "Mani", user_id: 2, connected: true }],
      _participants: [{ id: "p1", name: "Mani", type: "human", user_id: 2 }],
      _play_mode: "solo",
      _mode: "1",
      _turn: null,
      _finished: true,
      _finalization_pending: true,
      _zilch_outcome: { status: "abandoned", tied: false, winner_ids: [] },
      _zilch_result: {
        game_id: gameId,
        route: `/zilch/ergebnis/${gameId}`,
        result_url: `/zilch/ergebnis/${gameId}`,
      },
      _zilch_boards: {
        p1: board({
          playerId: "p1",
          totalPoints: 1800,
          roundPoints: 0,
          rounds: [
            { round: 1, event: "bank", points: 1000, total_points: 1000 },
            { round: 2, event: "bank", points: 800, total_points: 1800 },
          ],
        }),
      },
      _round_points: { p1: 0 },
      _total_points: { p1: 1800 },
      _zilch_turn_state: null,
      // A stale server payload must not put scoring choices above the result.
      _zilch_quick_holds: [{ id: "stale-finished-option", points: 100 }],
      _zilch_can_abandon: false,
    });
    const terminalPersisted = { ...terminalPending, _finalization_pending: false };
    const resultReport = {
      schema_version: 2,
      payload_kind: "zilch_solo_result",
      game_type: "zilch",
      game_id: gameId,
      game_name: "Tischprobe",
      ruleset: "zilch-house-v1",
      play_mode: "solo",
      mode: "1",
      target_score: 10000,
      started_at: "2026-09-04T11:50:00+00:00",
      finished_at: "2026-09-04T12:00:00+00:00",
      duration_seconds: 600,
      participants: [{ participant_id: "p1", display_name: "Mani", participant_type: "human", user_id: 2 }],
      participant_order: ["p1"],
      boards: {
        p1: {
          participant_id: "p1",
          total_points: 1800,
          round_points: 0,
          zilch_streak: 0,
          rounds: [
            { turn_id: 1, round: 1, event: "bank", points: 1000, total_points: 1000 },
            { turn_id: 2, round: 2, event: "bank", points: 800, total_points: 1800 },
          ],
        },
      },
      totals: { p1: 1800 },
      objective: {
        id: "reach_10000_fewest_turns",
        version: 1,
        parameters: {},
        progress: { target_score: 10000, total_points: 1800, turns: 2, rolls: 4, zilchs: 0, hot_dice_events: 0, highest_banked_round: 1000, active_duration_seconds: 600 },
        outcome: "abandoned",
      },
      outcome: { status: "abandoned", tied: false, winner_ids: [] },
      moments: { status: "pending", participants: [] },
      metrics: {
        turns: 2,
        rolls: 4,
        zilch_count: 0,
        hot_dice_events: 0,
        hot_dice_events_complete: true,
        highest_banked_round: 1000,
        active_duration_seconds: 600,
        remaining_points: 8200,
        zilch_penalties: [],
      },
    };
    await installGameScreenFixture(page, gameId, { initial: terminalPending }, {
      mode: "1",
      play_mode: "solo",
      participants: [{ id: "p1", name: "Mani", type: "human", user_id: 2 }],
    });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.route(`**/zilch/ergebnis/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.route(`**/api/zilch/results/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ result: resultReport }),
    }));

    const currentAward = {
      key: "zilch.first_game",
      source_game_id: gameId,
      category: "entry",
      icon_key: "dice",
      title_key: "zilch.achievement.first_game.title",
      description_key: "zilch.achievement.first_game.description",
      unlocked_at: "2026-09-04T12:00:00+00:00",
      queued_at: "2026-09-04T12:00:00+00:00",
    };
    const olderAward = {
      key: "zilch.banked_round_500",
      source_game_id: "older-zilch-game",
      category: "scoring",
      icon_key: "star",
      title_key: "zilch.achievement.banked_round_500.title",
      description_key: "zilch.achievement.banked_round_500.description",
      unlocked_at: "2026-09-03T12:00:00+00:00",
      queued_at: "2026-09-03T12:00:00+00:00",
    };
    const currentCommunityAward = {
      key: "zilch.community_games_100",
      source_game_id: null,
      presentation_game_id: gameId,
      source_kind: "community",
      category: "community",
      icon_key: "star",
      title_key: "zilch.achievement.community_games_100.title",
      description_key: "zilch.achievement.community_games_100.description",
      points: 0,
      unlocked_at: "2026-09-04T12:00:01+00:00",
      queued_at: "2026-09-04T12:00:01+00:00",
    };
    const unrelatedCommunityAward = {
      key: "zilch.community_games_500",
      source_game_id: null,
      presentation_game_id: null,
      source_kind: "community",
      category: "community",
      icon_key: "star",
      title_key: "zilch.achievement.community_games_500.title",
      description_key: "zilch.achievement.community_games_500.description",
      points: 0,
      unlocked_at: "2026-09-03T12:00:01+00:00",
      queued_at: "2026-09-03T12:00:01+00:00",
    };
    const acknowledgements = [];
    let pendingAwards = [olderAward, unrelatedCommunityAward, currentAward, currentCommunityAward];
    let releaseAwardCheck;
    let delayAwardCheck = true;
    let awardCheckStarted = false;
    const awardCheck = new Promise(resolve => { releaseAwardCheck = resolve; });
    await page.route("**/api/zilch/achievements**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/api/zilch/achievements/pending") {
        if (delayAwardCheck) {
          awardCheckStarted = true;
          await awardCheck;
        }
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ version: 1, awards: pendingAwards }),
        });
        return;
      }
      if (request.method() === "POST" && /\/acknowledge$/.test(url.pathname)) {
        const key = decodeURIComponent(url.pathname.split("/").at(-2));
        acknowledgements.push(key);
        pendingAwards = pendingAwards.filter(award => award.key !== key);
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ ok: true, acknowledged_at: "2026-09-04T12:01:00+00:00" }),
        });
        return;
      }
      if (url.pathname === "/api/zilch/achievements") {
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            version: 2,
            categories: [],
            unlocked: [olderAward, unrelatedCommunityAward, currentAward, currentCommunityAward],
            locked: [],
          }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto(`/zilch/spiel/${gameId}`);

    await expect(page).toHaveURL(new RegExp(`/zilch/spiel/${gameId}$`));
    await expect(page.locator(".zilch-result-head")).toContainText(/Solo-Lauf aufgegeben|Solo run abandoned/);
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();

    await expect.poll(() => page.evaluate(() => typeof window.__zilchGameScreenFixturePush)).toBe("function");
    await page.evaluate(scoreboard => {
      window.__zilchGameScreenFixturePush({ scoreboard });
    }, terminalPersisted);

    await expect.poll(() => awardCheckStarted).toBe(true);
    await expect(page.locator(".zilch-result-head")).toContainText(/Solo-Lauf aufgegeben|Solo run abandoned/);
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();
    await expect(page.locator(".zilch-result-moments--pending")).toHaveCount(0);
    // Keep result navigation/rematch behind the mandatory award queue, but
    // do not show a transient checking dialog or replace the score summary.
    await expect(page.locator(".zilch-result-actions, [data-zilch-new-round]")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/zilch/spiel/${gameId}$`));
    delayAwardCheck = false;
    releaseAwardCheck();

    await expect(page.locator("#appDialog")).toContainText(/Erster Wurf|First Roll/);
    await page.getByRole("button", { name: /Weiter|Continue/ }).click();
    await expect(page.locator("#appDialog")).toContainText(/Die ersten Hundert|The First Hundred/);
    await Promise.all([
      page.waitForURL(new RegExp(`/zilch/ergebnis/${gameId}$`)),
      page.getByRole("button", { name: /Weiter|Continue/ }).click(),
    ]);
    await expect.poll(() => acknowledgements).toEqual([
      "zilch.first_game",
      "zilch.community_games_100",
    ]);
    expect(acknowledgements).not.toContain("zilch.banked_round_500");
    expect(acknowledgements).not.toContain("zilch.community_games_500");
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();
    await expect(page.locator(".zilch-result-moments--pending")).toHaveCount(0);
    await expect(page.locator(".zilch-result-head")).toContainText(/Solo-Lauf aufgegeben|Solo run abandoned/);
    const resultActions = page.locator(".zilch-result-actions");
    await expect(resultActions.getByRole("button", { name: /Neues Solo|New solo/ })).toBeVisible();
    await expect(resultActions.getByRole("link", { name: /Zur Zilch-Lobby|Back to Zilch lobby/ })).toHaveAttribute("href", "/zilch");
    expect(await resultActions.evaluate(actions => {
      const summary = document.querySelector(".zilch-result-summary");
      return Boolean(summary && (actions.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_PRECEDING));
    })).toBe(true);

    // A durable ready projection still displays the game's actual honors.
    resultReport.moments = { status: "ready", participants: [{ participant_id: "p1", awards: [currentAward], rank_ups: [] }] };
    await page.reload();
    await expect(page.locator(".zilch-result-moments")).toContainText(/Erster Wurf|First Roll/);
    await expect(page.locator("#appDialogBackdrop")).toBeHidden();
    await expect(resultActions.getByRole("button", { name: /Neues Solo|New solo/ })).toBeVisible();

    // A recipient who did not play the milestone's trigger game gets no
    // presentation game id. The award remains private and appears only in
    // the ordinary account-level pending flow, alongside other older awards.
    await page.goto("/zilch");
    await expect(page.locator("#appDialog")).toContainText(/Erste sichere Runde|First Safe Round/);
    await page.getByRole("button", { name: /Weiter|Continue/ }).click();
    await expect(page.locator("#appDialog")).toContainText(/Das Wirtshaus füllt sich|The House Is Filling Up/);
    await page.getByRole("button", { name: /Weiter|Continue/ }).click();
    await expect.poll(() => acknowledgements).toEqual([
      "zilch.first_game",
      "zilch.community_games_100",
      "zilch.banked_round_500",
      "zilch.community_games_500",
    ]);
  } finally {
    await context.close();
  }
});

test("a server-driven solo snapshot keeps the score sheet focused and offers abandon from the compact header", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();

    const gameId = "solo-screen-fixture";
    await installGameScreenFixture(
      page,
      gameId,
      { initial: soloTurnSnapshot() },
      {
        mode: "1",
        play_mode: "solo",
        participants: [{ id: "p1", type: "human", user_id: 2, connection_player_id: "p1" }],
      },
    );
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    await expect(page.locator("[data-zilch-board-id]")).toHaveCount(1);
    await expect(page.locator('[data-zilch-board-id="p1"]')).toContainText("Mani");
    await expect(page.locator(".zilch-start-roll")).toHaveCount(0);
    await expect(page.locator(".zilch-board--cpu")).toHaveCount(0);
    await expect(page.locator("#zilchChatForm")).toHaveCount(1);
    await expect(page.locator(".zilch-score-notebook")).toContainText(/10(?:'|,|’|\s)000/);
    await expect(page.locator(".zilch-solo-metrics")).toHaveCount(0);
    await expect(page.locator("[data-zilch-abandon-solo-header]")).toBeEnabled();

    await page.evaluate(() => {
      window.ZDWA_UI = { ...(window.ZDWA_UI || {}), confirm: () => Promise.resolve(true) };
    });
    await page.locator("[data-zilch-abandon-solo-header]").click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "zilch_abandon_solo", turn_id: 41, version: 7, confirmed: true }),
    ]));
  } finally {
    await context.close();
  }
});

for (const theme of ["light", "lcars"]) {
  for (const touch of [false, true]) {
    test(`recommendation stack keeps the strongest choice above all scoring dice: ${theme}, ${touch ? "touch" : "desktop"}`, async ({ browser, baseURL }, testInfo) => {
      test.setTimeout(90000);
      const context = await browser.newContext({
        baseURL, serviceWorkers: "block", hasTouch: touch, isMobile: touch,
        reducedMotion: "reduce", viewport: { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      try {
        await page.addInitScript(theme => localStorage.setItem("zilch_theme", theme), theme);
        await signInAsPreviewMani(page);
        const shellHtml = await page.goto("/zilch").then(response => response.text());
        const gameId = `recommendation-stack-${theme}-${touch}`;
        await installGameScreenFixture(page, gameId, { initial: equalScoreRecommendationSnapshot() });
        await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
          status: 200, contentType: "text/html; charset=utf-8", body: shellHtml,
        }));
        await page.goto(`/zilch/spiel/${gameId}`);
        await expect(page.locator("[data-zilch-recommendation]")).toHaveCount(5);
        const viewports = touch ? [
          { width: 320, height: 800 }, { width: 440, height: 956 },
          { width: 768, height: 1024 }, { width: 820, height: 1180 },
          { width: 1024, height: 1366 }, { width: 1366, height: 1024 },
          { width: 956, height: 440 },
        ] : [{ width: 1280, height: 900 }, { width: 1024, height: 768 }];
        for (const language of ["de", "en"]) {
          await page.evaluate(language => window.ZDWA_I18N.setLanguage(language, { persist: false, reload: false }), language);
          for (const viewport of viewports) {
            await test.step(`${language}, ${viewport.width}x${viewport.height}`, async () => {
              await page.setViewportSize(viewport);
              await page.evaluate(async () => {
                await document.fonts.ready;
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              });
              await expect(async () => {
                const layout = await page.evaluate(() => {
                  const rect = element => {
                    const box = element.getBoundingClientRect();
                    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
                  };
                  const cards = [...document.querySelectorAll("[data-zilch-recommendation]")].map(card => ({
                    ...rect(card), shortcut: card.dataset.zilchShortcut,
                  }));
                  const best = document.querySelector('[data-zilch-shortcut="q"]');
                  const box = rect(best);
                  return {
                    cards, combined: rect(document.querySelector("[data-zilch-combined-score]")),
                    bestReachable: best.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
                    documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
                  };
                });
                expect(layout.cards.map(card => card.shortcut)).toEqual(["q", "w", "e", "r", "t"]);
                expect([...layout.cards].sort((a, b) => a.top - b.top).map(card => card.shortcut)).toEqual(["t", "r", "e", "w", "q"]);
                for (let index = 0; index < layout.cards.length; index += 1) {
                  const card = layout.cards[index];
                  expect(Math.abs(card.left - layout.cards[0].left)).toBeLessThanOrEqual(1);
                  expect(Math.abs(card.width - layout.cards[0].width)).toBeLessThanOrEqual(1);
                  expect(card.height).toBeGreaterThanOrEqual(44);
                  if (index) expect(card.bottom).toBeLessThanOrEqual(layout.cards[index - 1].top);
                }
                expect(layout.bestReachable).toBe(true);
                expect(layout.combined.top - layout.cards[0].bottom).toBeGreaterThanOrEqual(0);
                expect(layout.combined.top - layout.cards[0].bottom).toBeLessThanOrEqual(16);
                expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth);
              }).toPass({ timeout: 5000 });

              // Overflow may be local to the choices, but every alternative
              // must remain reachable without moving the pinned controls.
              const dockBefore = await page.locator(".zilch-dice-dock").boundingBox();
              for (const shortcut of ["q", "w", "e", "r", "t"]) {
                const card = page.locator(`[data-zilch-shortcut="${shortcut}"]`);
                await card.scrollIntoViewIfNeeded();
                expect(await card.evaluate(element => {
                  const box = element.getBoundingClientRect();
                  return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
                }), `${shortcut}: reachable through local scrolling`).toBe(true);
              }
              const weakest = page.locator('[data-zilch-recommendation="fixture-single-five"]');
              if (touch) await weakest.tap();
              else await weakest.click();
              await expect(weakest).toHaveAttribute("aria-pressed", "true");
              if (touch) await weakest.tap();
              else await weakest.click();
              await expect(page.locator("[data-zilch-recommendation]")).toHaveCount(5);
              await expect(async () => {
                const dockAfter = await page.locator(".zilch-dice-dock").boundingBox();
                expect(dockAfter).not.toBeNull();
                expect(Math.abs(dockBefore.y - dockAfter.y)).toBeLessThanOrEqual(1);
              }).toPass({ timeout: 5000 });
              if (language === "de" && viewport.width === 1024) {
                await page.screenshot({ path: testInfo.outputPath(`recommendation-stack-${viewport.width}x${viewport.height}.png`) });
              }
            });
          }
        }
      } finally { await context.close(); }
    });
  }
}

test("equal-score recommendations stay distinct and game hotkeys respect interaction guards", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "recommendation-hotkeys-fixture";
    await installGameScreenFixture(page, gameId, { initial: equalScoreRecommendationSnapshot() });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    const recommendations = page.locator("[data-zilch-recommendation]");
    await expect(recommendations).toHaveCount(5);
    expect(await recommendations.evaluateAll(nodes => nodes.map(node => node.dataset.zilchShortcut))).toEqual([
      "q", "w", "e", "r", "t",
    ]);
    expect(await recommendations.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-keyshortcuts")))).toEqual([
      "q", "w", "e", "r", "t",
    ]);
    expect(await page.locator(".zilch-recommendation__shortcut").allTextContents()).toEqual([
      "Q", "W", "E", "R", "T",
    ]);

    const combinedScore = page.locator("[data-zilch-combined-score]");
    const currentRoll = page.locator(".zilch-turn-score");
    await expect(combinedScore).toContainText("Alle Punktewürfel");
    await expect(currentRoll).toContainText("400");
    await expect(currentRoll).toContainText("Bisher gehalten: 400");
    await expect(currentRoll).toContainText("Aktuell gehalten: 0");
    await expect(currentRoll.locator(":scope > strong")).toHaveText("400");
    await expect(currentRoll.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "4600");
    await expect(combinedScore).toBeEnabled();
    await expect(combinedScore).toHaveAttribute("aria-label", /\+200/);
    await combinedScore.click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_preview_selection",
        turn_id: 27,
        version: 9,
        roll_id: 22,
        dice_indices: [1, 4, 5],
      }),
    ]));
    await expect(combinedScore).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".zilch-die--selected")).toHaveCount(3);
    await expect(currentRoll).toContainText("600");
    await expect(currentRoll).toContainText("Bisher gehalten: 400");
    await expect(currentRoll).toContainText("Aktuell gehalten: 200");
    await combinedScore.click();
    await expect(combinedScore).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".zilch-die--selected")).toHaveCount(0);
    await expect(currentRoll).toContainText("400");
    await expect(currentRoll).toContainText("Aktuell gehalten: 0");

    await page.setViewportSize({ width: 390, height: 827 });
    await expect(page.locator(".emoji-fab")).toBeVisible();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const mobileRecommendationLayout = await page.evaluate(() => {
      const rail = document.querySelector(".zilch-recommendations").getBoundingClientRect();
      const cards = [...document.querySelectorAll("[data-zilch-recommendation]")].map(card => {
        const box = card.getBoundingClientRect();
        return {
          shortcut: card.dataset.zilchShortcut,
          top: box.top,
          bottom: box.bottom,
        };
      });
      const best = cards.find(card => card.shortcut === "q");
      const firstCard = document.querySelector("[data-zilch-recommendation]");
      const turnScore = document.querySelector(".zilch-turn-score").getBoundingClientRect();
      const combinedScore = document.querySelector("[data-zilch-combined-score]").getBoundingClientRect();
      const notebook = document.querySelector(".zilch-play-layout__notebook").getBoundingClientRect();
      const diceDock = document.querySelector(".zilch-dice-dock").getBoundingClientRect();
      const chat = document.querySelector(".zilch-chat").getBoundingClientRect();
      const reaction = document.querySelector(".emoji-fab").getBoundingClientRect();
      return {
        topToBottom: cards.sort((first, second) => first.top - second.top).map(card => card.shortcut),
        bestBottom: best.bottom,
        railBottom: rail.bottom,
        turnScoreTop: turnScore.top,
        turnScoreBottom: turnScore.bottom,
        combinedScoreTop: combinedScore.top,
        combinedScoreBottom: combinedScore.bottom,
        turnScoreRight: turnScore.right,
        combinedScoreLeft: combinedScore.left,
        notebookHeight: notebook.height,
        notebookBottom: notebook.bottom,
        diceDockTop: diceDock.top,
        diceDockBottom: diceDock.bottom,
        chatTop: chat.top,
        chatBottom: chat.bottom,
        chatPosition: getComputedStyle(document.querySelector(".zilch-chat")).position,
        reactionTop: reaction.top,
        reactionBottom: reaction.bottom,
        viewportHeight: window.innerHeight,
        scoreFontSize: Number.parseFloat(getComputedStyle(firstCard.querySelector("strong")).fontSize),
        labelFontSize: Number.parseFloat(getComputedStyle(firstCard.querySelector("span")).fontSize),
      };
    });
    expect(mobileRecommendationLayout.topToBottom).toEqual(["t", "r", "e", "w", "q"]);
    // Recommendations fill the extended score-sheet edge. The current roll
    // and the combined all-scoreable hold then share the row below it.
    expect(Math.abs(mobileRecommendationLayout.railBottom - mobileRecommendationLayout.notebookBottom)).toBeLessThanOrEqual(2);
    expect(mobileRecommendationLayout.turnScoreTop - mobileRecommendationLayout.railBottom).toBeGreaterThanOrEqual(0);
    expect(mobileRecommendationLayout.turnScoreTop - mobileRecommendationLayout.railBottom).toBeLessThanOrEqual(12);
    expect(Math.abs(mobileRecommendationLayout.turnScoreTop - mobileRecommendationLayout.combinedScoreTop)).toBeLessThanOrEqual(2);
    expect(Math.abs(mobileRecommendationLayout.turnScoreBottom - mobileRecommendationLayout.combinedScoreBottom)).toBeLessThanOrEqual(2);
    expect(mobileRecommendationLayout.combinedScoreLeft - mobileRecommendationLayout.turnScoreRight).toBeGreaterThanOrEqual(0);
    expect(mobileRecommendationLayout.diceDockTop - mobileRecommendationLayout.turnScoreBottom).toBeGreaterThanOrEqual(6);
    // The chat owns the lower edge. Dice/actions are a separate rail directly
    // above it, so neither can quietly swap places in a future dock change.
    expect(mobileRecommendationLayout.chatPosition).toBe("fixed");
    expect(mobileRecommendationLayout.viewportHeight - mobileRecommendationLayout.chatBottom).toBeLessThanOrEqual(1);
    expect(mobileRecommendationLayout.chatTop - mobileRecommendationLayout.diceDockBottom).toBeGreaterThanOrEqual(4);
    expect(mobileRecommendationLayout.chatTop - mobileRecommendationLayout.diceDockBottom).toBeLessThanOrEqual(18);
    expect(mobileRecommendationLayout.reactionTop).toBeGreaterThanOrEqual(mobileRecommendationLayout.chatTop - 1);
    expect(mobileRecommendationLayout.reactionBottom).toBeLessThanOrEqual(mobileRecommendationLayout.chatBottom + 1);
    expect(mobileRecommendationLayout.scoreFontSize).toBeGreaterThanOrEqual(17);
    expect(mobileRecommendationLayout.labelFontSize).toBeGreaterThanOrEqual(12);

    await page.locator(".emoji-fab").click();
    await expect(page.locator(".emoji-panel")).toBeVisible();
    const quickReactionGeometry = await page.evaluate(() => {
      const panel = document.querySelector(".emoji-panel").getBoundingClientRect();
      const chat = document.querySelector(".zilch-chat").getBoundingClientRect();
      return { panelBottom: panel.bottom, chatTop: chat.top };
    });
    expect(quickReactionGeometry.panelBottom).toBeLessThanOrEqual(quickReactionGeometry.chatTop + 2);

    await page.locator("[data-zilch-chat-toggle]").click();
    await expect(page.locator("#zilchChatInput")).toBeVisible();
    const openChatGeometry = await page.evaluate(() => {
      const chat = document.querySelector(".zilch-chat").getBoundingClientRect();
      return {
        bottomGap: window.innerHeight - chat.bottom,
        position: getComputedStyle(document.querySelector(".zilch-chat")).position,
      };
    });
    expect(openChatGeometry.position).toBe("fixed");
    expect(openChatGeometry.bottomGap).toBeLessThanOrEqual(1);
    await page.locator("[data-zilch-chat-toggle]").click();

    const compactRecommendationLayout = await page.evaluate(() => {
      const rail = document.querySelector(".zilch-recommendations");
      rail.style.height = "8rem";
      const railBox = rail.getBoundingClientRect();
      const bestBox = document.querySelector('[data-zilch-shortcut="q"]').getBoundingClientRect();
      const turnScoreBox = document.querySelector(".zilch-turn-score").getBoundingClientRect();
      return {
        overflows: rail.scrollHeight > rail.clientHeight,
        bestBottom: bestBox.bottom,
        railBottom: railBox.bottom,
        turnScoreTop: turnScoreBox.top,
        turnScoreBottom: turnScoreBox.bottom,
      };
    });
    expect(compactRecommendationLayout.overflows).toBe(true);
    expect(compactRecommendationLayout.turnScoreTop - compactRecommendationLayout.bestBottom).toBeGreaterThanOrEqual(0);
    expect(compactRecommendationLayout.turnScoreTop - compactRecommendationLayout.railBottom).toBeGreaterThanOrEqual(0);
    await page.locator(".zilch-recommendations").evaluate(rail => rail.style.removeProperty("height"));

    // Once the running-total tile disappears, the paper must retain the same
    // footprint rather than snapping back to the older, shorter board.
    const noTurnScoreLayout = await page.evaluate(() => {
      document.querySelector(".zilch-play-layout--has-turn-score")?.classList.remove("zilch-play-layout--has-turn-score");
      document.querySelector(".zilch-play-layout__current-score")?.remove();
      document.querySelector(".zilch-play-layout__combined-score")?.remove();
      const notebook = document.querySelector(".zilch-play-layout__notebook").getBoundingClientRect();
      const rail = document.querySelector(".zilch-recommendations").getBoundingClientRect();
      return { notebookHeight: notebook.height, notebookBottom: notebook.bottom, railBottom: rail.bottom };
    });
    expect(Math.abs(noTurnScoreLayout.notebookHeight - mobileRecommendationLayout.notebookHeight)).toBeLessThanOrEqual(2);
    expect(Math.abs(noTurnScoreLayout.railBottom - noTurnScoreLayout.notebookBottom)).toBeLessThanOrEqual(2);

    await page.setViewportSize({ width: 1280, height: 720 });
    expect(await recommendations.evaluateAll(nodes => nodes
      .map(node => ({ shortcut: node.dataset.zilchShortcut, top: node.getBoundingClientRect().top }))
      .sort((first, second) => first.top - second.top)
      .map(item => item.shortcut))).toEqual(["t", "r", "e", "w", "q"]);

    const twoFives = page.locator('[data-zilch-recommendation="fixture-two-fives"]');
    const singleOne = page.locator('[data-zilch-recommendation="fixture-single-one"]');
    await expect(twoFives).toHaveAttribute("aria-label", /\+100.*2 Fünfer/);
    await expect(singleOne).toHaveAttribute("aria-label", /\+100.*1/);
    await expect(twoFives).toContainText("2 Fünfer");
    await expect(singleOne).toContainText("1 Einser");
    expect(await twoFives.getAttribute("aria-label")).not.toBe(await singleOne.getAttribute("aria-label"));

    const dispatchKey = (key, options = {}) => page.evaluate(({ pressed, init }) => {
      const event = new KeyboardEvent("keydown", {
        key: pressed,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }, { pressed: key, init: options });
    expect(await dispatchKey("B")).toBe(false);
    expect(await dispatchKey("r", { ctrlKey: true })).toBe(false);
    expect(await page.evaluate(() => {
      const input = document.getElementById("zilchChatInput");
      const event = new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(false);
    expect(await page.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.textContent = "Fixture dialog";
      document.body.append(dialog);
      const event = new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      dialog.remove();
      return event.defaultPrevented;
    })).toBe(false);
    await expect(page.locator(".zilch-die--selected")).toHaveCount(0);

    expect(await dispatchKey("r")).toBe(true);
    await expect(singleOne).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-zilch-die-index="5"]')).toHaveAttribute("aria-pressed", "true");
    await page.locator("[data-zilch-chat-toggle]").click();
    await expect(page.locator("#zilchChatInput")).toBeVisible();
    await page.locator("#zilchChatInput").focus();
    const messagesBeforeInputShortcuts = await page.evaluate(() => window.__zilchGameScreenFixtureMessages.length);
    for (const key of [" ", "B", "6"]) {
      expect(await dispatchKey(key)).toBe(false);
    }
    await expect(page.locator('[data-zilch-die-index="5"]')).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.length)).toBe(messagesBeforeInputShortcuts);
    await page.locator("#zilchChatInput").blur();
    expect(await dispatchKey("6")).toBe(true);
    await expect(page.locator(".zilch-die--selected")).toHaveCount(0);
    expect(await dispatchKey("1")).toBe(false);

    expect(await dispatchKey("r")).toBe(true);
    expect(await dispatchKey("B", { shiftKey: true })).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_bank_points",
        turn_id: 27,
        version: 9,
        roll_id: 22,
        option_id: "fixture-single-one",
        dice_indices: [5],
        points: 100,
        combination_type: "single_one",
      }),
    ]));
  } finally {
    await context.close();
  }
});

test("larger recommendation tiles preview actual dice without clipping or committing the draft", async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const shellHtml = await (await page.goto("/zilch")).text();
    const gameId = "recommendation-preview-fixture";
    await installGameScreenFixture(page, gameId, { initial: fixtureSnapshots().holdOptions });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: shellHtml }));
    await page.goto(`/zilch/spiel/${gameId}`);
    const triple = page.locator('[data-zilch-recommendation="fixture-three-ones"]');
    const five = page.locator('[data-zilch-recommendation="fixture-single-five"]');
    await expect(triple.locator("[data-zilch-preview-values]")).toHaveAttribute("data-zilch-preview-values", "1,1,1");
    await expect(triple.locator(".zilch-recommendation__count")).toHaveText("×3");
    await expect(triple).toHaveClass(/is-high-value/);
    await expect(five.locator("[data-zilch-preview-values]")).toHaveAttribute("data-zilch-preview-values", "5");
    await expect(five).not.toHaveClass(/is-high-value/);
    await expect(triple.locator("[data-zilch-preview-values]")).toHaveAttribute("aria-hidden", "true");
    await expect(page.locator(".zilch-die")).toHaveCount(6);

    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await triple.scrollIntoViewIfNeeded();
      const geometry = await triple.evaluate(button => ({
        height: button.getBoundingClientRect().height,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        clipped: [...button.querySelectorAll("strong, .zilch-recommendation__label")]
          .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.textContent),
      }));
      await page.screenshot({ path: testInfo.outputPath(`recommendations-${width}.png`) });
      expect(geometry.height, `${width}px touch target`).toBeGreaterThanOrEqual(56);
      expect(geometry.overflow, `${width}px page fits`).toBe(false);
      expect(geometry.clipped, `${width}px labels fit`).toEqual([]);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await triple.locator("svg").click();
    await expect(triple).toHaveAttribute("aria-pressed", "true");
    expect(await triple.locator("strong").evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message =>
      ["zilch_select_hold", "zilch_roll_dice", "zilch_bank_points"].includes(message.action)))).toBe(false);
    await triple.focus();
    await page.keyboard.press("Enter");
    await expect(triple).toHaveAttribute("aria-pressed", "false");
    const profile = page.locator('.zilch-play-layout a.zilch-player-achievement-link').first();
    await expect(profile).toHaveAttribute("target", "_blank");
    expect(await page.evaluate(() => {
      const ids = [...document.querySelectorAll(".zilch-die__face [id]")].map(node => node.id);
      return new Set(ids).size === ids.length;
    })).toBe(true);
  } finally { await context.close(); }
});

test("recommendation previews distinguish straights and three pairs for players and viewers", async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const shellHtml = await (await page.goto("/zilch")).text();
    const gameId = "mixed-recommendation-preview-fixture";
    await installGameScreenFixture(page, gameId, { initial: hotDiceChoiceSnapshot() });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: shellHtml }));
    await page.goto(`/zilch/spiel/${gameId}`);
    const preview = page.locator('.zilch-recommendation [data-zilch-preview-values="1,2,3,4,5,6"]');
    await expect(preview.locator("svg")).toHaveCount(6);
    await expect(preview).toHaveClass(/is-six-dice/);
    await page.screenshot({ path: testInfo.outputPath("straight-mobile.png") });
    const pairs = threePairsHotDiceChoiceSnapshot();
    await page.evaluate(snapshot => window.__zilchGameScreenFixturePush({ scoreboard: snapshot }), pairs);
    const pairCard = page.locator('[data-zilch-recommendation="fixture-hot-three-pairs"]');
    await expect(pairCard.locator("[data-zilch-preview-values]")).toHaveAttribute("data-zilch-preview-values", "2,2,3,3,6,6");
    await expect(pairCard.locator("svg")).toHaveCount(6);
    await expect(pairCard).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("three-pairs-mobile.png") });
    pairs._turn = { player_id: "p2" };
    await page.evaluate(snapshot => window.__zilchGameScreenFixturePush({ scoreboard: snapshot }), pairs);
    await expect(pairCard).toBeDisabled();
    await expect(pairCard.locator("svg")).toHaveCount(6);
  } finally { await context.close(); }
});

test("the waiting room stays in the start-roll rail before a second player joins", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "waiting-room-rail-fixture";
    await installGameScreenFixture(page, gameId, { initial: waitingRoomSnapshot() });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/zilch/spiel/${gameId}`);
    await expect(page.locator(".zilch-start-roll-rail")).toBeVisible();
    await expect(page.locator(".zilch-start-roll-rail")).toContainText(/Bereit für den Startwurf|Ready for the opening roll/);
    await expect(page.locator(".zilch-play-layout + .zilch-start-roll")).toHaveCount(0);

    const geometry = await page.evaluate(() => {
      const box = selector => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      };
      return {
        notebook: box(".zilch-play-layout__notebook"),
        waitingRoom: box(".zilch-start-roll-rail"),
      };
    });
    expect(geometry.waitingRoom.left, "waiting room is in the right rail").toBeGreaterThanOrEqual(geometry.notebook.right - 1);
    expect(Math.abs(geometry.waitingRoom.top - geometry.notebook.top), "waiting room begins beside the notebook").toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
});

test("Space uses the enabled start roll first and otherwise the current roll action", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const startPage = await context.newPage();
  try {
    await signInAsPreviewMani(startPage);
    const lobbyResponse = await startPage.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const startGameId = "start-roll-space-fixture";
    await installGameScreenFixture(startPage, startGameId, { initial: openingRollShortcutSnapshot() });
    await startPage.route(`**/zilch/spiel/${startGameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await startPage.goto(`/zilch/spiel/${startGameId}`);
    await expect(startPage.locator("[data-zilch-start-roll]")).toBeEnabled();
    await expect(startPage.locator("[data-zilch-roll]")).toBeEnabled();

    await test.step("the mobile opening roll uses the unused rail and clears rounded chat corners", async () => {
      await startPage.setViewportSize({ width: 390, height: 844 });
      await expect(startPage.locator(".zilch-start-roll-rail")).toBeVisible();
      await expect(startPage.locator(".emoji-fab")).toBeVisible();
      const geometry = await startPage.evaluate(() => {
        const box = selector => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
        };
        return {
          notebook: box(".zilch-play-layout__notebook"),
          openingRoll: box(".zilch-start-roll-rail"),
          chatToggle: box("[data-zilch-chat-toggle]"),
          reaction: box(".emoji-fab"),
          bodyUsesOnlyScrollAttachments: getComputedStyle(document.body).backgroundAttachment
            .split(",")
            .every(value => value.trim() === "scroll"),
          bodyBackgroundOrigin: getComputedStyle(document.body).backgroundOrigin
            .split(",")
            .every(value => value.trim() === "content-box"),
          bodyBackgroundClip: getComputedStyle(document.body).backgroundClip
            .split(",")
            .every(value => value.trim() === "content-box"),
          rootBackground: getComputedStyle(document.documentElement).backgroundColor,
          rootBackgroundImage: getComputedStyle(document.documentElement).backgroundImage,
          themeColor: document.querySelector('meta[name="theme-color"]')?.content || "",
          viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") || "",
        };
      });
      expect(geometry.openingRoll.left, "opening roll is in the right rail").toBeGreaterThanOrEqual(geometry.notebook.right - 1);
      expect(Math.abs(geometry.openingRoll.top - geometry.notebook.top), "opening roll begins beside the notebook").toBeLessThanOrEqual(1);
      expect(geometry.chatToggle.left, "the complete Chat hit target clears the left corner").toBeGreaterThanOrEqual(15);
      expect(geometry.reaction.right, "the reaction hit target clears the right corner").toBeLessThanOrEqual(375);
      expect(geometry.reaction.width).toBeGreaterThanOrEqual(33);
      expect(geometry.reaction.height).toBeGreaterThanOrEqual(33);
      expect(geometry.bodyUsesOnlyScrollAttachments, "the PWA does not use a blurry fixed wood bitmap").toBe(true);
      expect(geometry.bodyBackgroundOrigin, "the wood begins below the PWA safe-top content edge").toBe(true);
      expect(geometry.bodyBackgroundClip, "the PWA status-bar canvas stays outside the wood bitmap").toBe(true);
      expect(geometry.themeColor).toMatch(/^#[a-f\d]{6}$/i);
      const themeChannels = geometry.themeColor.slice(1).match(/.{2}/g).map(channel => parseInt(channel, 16));
      expect(geometry.rootBackground, "the solid PWA canvas matches the current system-bar theme").toBe(`rgb(${themeChannels.join(", ")})`);
      expect(geometry.rootBackgroundImage, "the status-bar canvas remains free of bitmaps").toBe("none");
      expect(geometry.viewport).toContain("viewport-fit=cover");
    });

    await startPage.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.id = "space-fixture-dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.textContent = "Fixture dialog";
      document.body.append(dialog);
    });
    await startPage.keyboard.press("Space");
    expect(await startPage.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => (
      message.action === "zilch_start_roll" || message.action === "zilch_roll_dice"
    )))).toBe(false);
    await startPage.locator("#space-fixture-dialog").evaluate(node => node.remove());

    await startPage.keyboard.press("Space");
    await expect.poll(() => startPage.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "zilch_start_roll", start_roll_version: 3 }),
    ]));
    expect(await startPage.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => message.action === "zilch_roll_dice"))).toBe(false);

    const rollPage = await context.newPage();
    const rollGameId = "current-roll-space-fixture";
    const currentRollSnapshot = soloTurnSnapshot();
    for (const player of [...currentRollSnapshot._players, ...currentRollSnapshot._participants]) {
      player.zilch_achievement_rank = { stars: 2, title: "Fortgeschritten" };
    }
    await installGameScreenFixture(
      rollPage,
      rollGameId,
      { initial: currentRollSnapshot },
      {
        mode: "1",
        play_mode: "solo",
        participants: [{ id: "p1", type: "human", user_id: 2, connection_player_id: "p1" }],
      },
    );
    await rollPage.route(`**/zilch/spiel/${rollGameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await rollPage.goto(`/zilch/spiel/${rollGameId}`);
    await expect(rollPage.locator("[data-zilch-start-roll]")).toHaveCount(0);
    await expect(rollPage.locator(".zilch-notebook-player header .player-avatar")).toBeVisible();
    await expect(rollPage.locator(".zilch-notebook-player header")).toContainText("Mani");
    await expect(rollPage.locator(".zilch-notebook-player header .zilch-rank-badge")).toHaveCount(0);
    await expect(rollPage.locator("[data-zilch-roll]")).toBeEnabled();
    await expect(rollPage.locator("[data-zilch-roll]")).toHaveClass(/is-roll-ready/);

    await rollPage.keyboard.press("Space");
    await expect.poll(() => rollPage.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "zilch_roll_dice", turn_id: 41, version: 7 }),
    ]));
  } finally {
    await context.close();
  }
});

test("a three-pairs Hot Dice choice names the roll and stays optional until Weiterwürfeln commits it atomically", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "hot-dice-direct-fixture";
    const snapshot = threePairsHotDiceChoiceSnapshot();
    await installGameScreenFixture(page, gameId, { initial: snapshot, heldForConfirmation: snapshot });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    const combinedScore = page.locator("[data-zilch-combined-score]");
    const currentRoll = page.locator(".zilch-turn-score");
    await expect(combinedScore).toContainText("Drei Paare");
    await expect(combinedScore).not.toContainText("Kombinierte Wertung");
    await expect(combinedScore).toHaveAttribute("aria-label", /Freier Wurf/);
    await expect(combinedScore.locator(".zilch-combined-score__stamp")).toContainText("Freier Wurf!");
    await expect(currentRoll).toContainText("0");
    await expect(currentRoll).toContainText("Bisher gehalten: 0");
    await expect(currentRoll).toContainText("Aktuell gehalten: 0");
    await expect(page.locator(".zilch-hot-roll-stamp")).toHaveCount(0);
    await page.locator("[data-zilch-die-index='0']").click();
    await expect(combinedScore).toBeEnabled();
    await combinedScore.click();
    await expect(combinedScore).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".zilch-die--selected")).toHaveCount(6);
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => message.action === "zilch_select_hold"))).toBe(false);

    // Removing one die from three pairs also removes the now invalid dependent
    // draft; the committed state still remains untouched.
    await page.locator("[data-zilch-die-index='0']").click();
    await expect(page.locator(".zilch-die--selected")).toHaveCount(0);
    await combinedScore.click();
    await page.locator("[data-zilch-roll]").click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_roll_dice",
        turn_id: 17,
        version: 8,
        roll_id: 12,
        option_id: "fixture-hot-three-pairs",
        dice_indices: [0, 1, 2, 3, 4, 5],
        points: 1500,
      }),
    ]));
  } finally {
    await context.close();
  }
});

test("LCARS free-roll badge remains readable beside the score and selects the same hold on narrow screens", async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await page.addInitScript(() => localStorage.setItem("zilch_theme", "lcars"));
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "lcars-free-roll-fixture";
    const snapshot = threePairsHotDiceChoiceSnapshot();
    await installGameScreenFixture(page, gameId, { initial: snapshot, heldForConfirmation: snapshot });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "lcars");

    const combinedScore = page.locator("[data-zilch-combined-score]");
    const stamp = combinedScore.locator(".zilch-combined-score__stamp");
    await expect(stamp).toHaveText("Freier Wurf!");
    await expect(combinedScore).toHaveAttribute("aria-label", /Drei Paare.*Freier Wurf/);

    const expectReadableBadge = async () => {
      // A draft echo replaces the game DOM after a tap. Resolve the tile and
      // read its styles in the same browser task: a locator's element handle
      // can otherwise detach between resolution and evaluation, yielding
      // empty computed colors even though the new badge is visible.
      const appearance = await page.evaluate(() => {
        const tile = document.querySelector("[data-zilch-combined-score]");
        const badge = tile.querySelector(".zilch-combined-score__stamp");
        const text = badge.querySelector("strong");
        const rect = element => {
          const { top, right, bottom, left } = element.getBoundingClientRect();
          return { top, right, bottom, left };
        };
        const rgba = value => value.match(/[\d.]+/g).map(Number);
        const luminance = color => color.slice(0, 3).map(channel => {
          const value = channel / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        let surface = text;
        let background = rgba(getComputedStyle(surface).backgroundColor);
        while (background[3] === 0 && surface.parentElement) {
          surface = surface.parentElement;
          background = rgba(getComputedStyle(surface).backgroundColor);
        }
        const foregroundLuminance = luminance(rgba(getComputedStyle(text).color));
        const backgroundLuminance = luminance(background);
        return {
          badge: rect(badge),
          tile: rect(tile),
          label: rect(tile.querySelector(":scope > span:first-child")),
          points: rect(tile.querySelector(":scope > strong")),
          contrast: (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
            / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05),
          pageWidth: document.documentElement.scrollWidth,
          viewportWidth: innerWidth,
        };
      });
      expect(appearance.contrast).toBeGreaterThanOrEqual(4.5);
      expect(appearance.pageWidth).toBeLessThanOrEqual(appearance.viewportWidth);
      expect(appearance.badge.left).toBeGreaterThanOrEqual(appearance.tile.left);
      expect(appearance.badge.right).toBeLessThanOrEqual(appearance.tile.right);
      expect(appearance.badge.top).toBeGreaterThanOrEqual(appearance.tile.top);
      expect(appearance.badge.bottom).toBeLessThanOrEqual(appearance.tile.bottom);
      for (const content of [appearance.label, appearance.points]) {
        const overlaps = appearance.badge.left < content.right && appearance.badge.right > content.left
          && appearance.badge.top < content.bottom && appearance.badge.bottom > content.top;
        expect(overlaps, `The free-roll badge must not obscure the combination or points: ${JSON.stringify({ badge: appearance.badge, content, width: appearance.viewportWidth })}`).toBe(false);
      }
      return {
        x: (appearance.badge.left + appearance.badge.right) / 2 - appearance.tile.left,
        y: (appearance.badge.top + appearance.badge.bottom) / 2 - appearance.tile.top,
      };
    };

    for (const viewport of [
      { width: 1440, height: 844 },
      { width: 390, height: 844 },
      { width: 667, height: 375 },
      { width: 320, height: 844 },
    ]) {
      const { width } = viewport;
      await page.setViewportSize(viewport);
      await expect(combinedScore).toBeEnabled();
      const badgePosition = await expectReadableBadge();
      await page.screenshot({ path: testInfo.outputPath(`lcars-free-roll-${width}.png`), fullPage: true });
      // The decorative badge belongs to the existing choice button; tapping
      // its area must keep selecting a draft, without committing a hold.
      await combinedScore.click({ position: badgePosition });
      await expect(combinedScore).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".zilch-die--selected")).toHaveCount(6);
      await expectReadableBadge();
      if (width !== 320) await combinedScore.click();
    }
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => message.action === "zilch_select_hold"))).toBe(false);
    await page.locator("[data-zilch-roll]").click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_roll_dice",
        option_id: "fixture-hot-three-pairs",
        dice_indices: [0, 1, 2, 3, 4, 5],
        points: 1500,
      }),
    ]));
  } finally {
    await context.close();
  }
});

test("a waiting two-player opponent sees the active player's current scoring choices read-only", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "opponent-current-roll-fixture";
    await installGameScreenFixture(page, gameId, { initial: opponentTurnRecommendationSnapshot() });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    const recommendations = page.locator("[data-zilch-recommendation]");
    await expect(recommendations).toHaveCount(5);
    await expect(recommendations.first()).toBeDisabled();
    await expect(recommendations.first()).toHaveClass(/is-viewing/);
    expect(await recommendations.first().getAttribute("aria-keyshortcuts")).toBeNull();
    expect(await recommendations.first().locator(".zilch-recommendation__shortcut").count()).toBe(0);
    expect(await recommendations.first().evaluate(node => Number(getComputedStyle(node).opacity))).toBeGreaterThan(0.8);

    const currentRoll = page.locator(".zilch-turn-score");
    await expect(currentRoll).toHaveClass(/is-viewing/);
    await expect(currentRoll).toContainText("400");
    await expect(currentRoll).toContainText("Bisher gehalten: 400");
    await expect(currentRoll).toContainText("Aktuell gehalten: 0");

    const combinedScore = page.locator("[data-zilch-combined-score]");
    await expect(combinedScore).toBeDisabled();
    await expect(combinedScore).toHaveClass(/is-viewing/);
    expect(await combinedScore.evaluate(node => Number(getComputedStyle(node).opacity))).toBeGreaterThan(0.8);
    await expect(page.locator("[data-zilch-die-index]")).toHaveCount(0);

    await page.evaluate(() => window.__zilchGameScreenFixturePush({ zilch_draft_preview: {
      player_id: "p2",
      turn_id: 27,
      version: 9,
      roll_id: 22,
      dice_indices: [1, 4, 5],
    } }));
    await expect(recommendations).toHaveCount(1);
    const selectedRecommendation = page.locator("[data-zilch-recommendation='fixture-one-two-fives']");
    await expect(selectedRecommendation).toBeDisabled();
    await expect(selectedRecommendation).toHaveAttribute("aria-pressed", "true");
    await expect(currentRoll).toContainText("600");
    await expect(currentRoll).toContainText("Bisher gehalten: 400");
    await expect(currentRoll).toContainText("Aktuell gehalten: 200");
    await expect(combinedScore).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".zilch-die--selected")).toHaveCount(3);
  } finally {
    await context.close();
  }
});

test("a human-vs-human Zilch player can copy a clean invitation link", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "invite-link-fixture";
    await installGameScreenFixture(page, gameId, { initial: hotDiceChoiceSnapshot() });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);
    await page.evaluate(() => {
      history.replaceState(null, "", `${location.pathname}?pass=never-share-this`);
      window.__zilchCopiedInvite = "";
      Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: value => { window.__zilchCopiedInvite = value; return Promise.resolve(); } },
      });
    });

    const share = page.locator("#zilchShareGameBtn");
    await expect(share).toBeVisible();
    await share.click();
    await expect.poll(() => page.evaluate(() => window.__zilchCopiedInvite)).toBe(
      `${baseURL}/zilch/spiel/${gameId}`,
    );
  } finally {
    await context.close();
  }
});

test("a Zilch spectator connects read-only without taking a player seat", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", isMobile:true, hasTouch:true, viewport:{ width:440, height:956 } });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const gameId = "spectator-screen-fixture";
    await installGameScreenFixture(page, gameId, { initial: hotDiceChoiceSnapshot() }, {
      play_mode: "multiplayer",
      spectator_available: true,
    });
    await page.route(`**/zilch/spiel/${gameId}/zuschauen`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}/zuschauen`);

    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "spectate_game" }),
    ]));
    expect(await page.evaluate(() => window.__zilchGameScreenFixtureMessages.some(message => (
      message.action === "join_game" || message.action === "rejoin_game"
    )))).toBe(false);
    await expect(page.locator("#zilchRoomContext")).toContainText(/Zuschauen|Watch/);
    await expect(page.locator("#zilchLiveStatus")).toContainText(/Du schaust diesem Spiel zu|You are watching this game/);
    await expect(page.locator("[data-zilch-die-index]")).toHaveCount(0);
    await expect(page.locator("[data-zilch-roll]")).toBeDisabled();
    await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
    await expect(page.locator("#zilchShareGameBtn")).toBeHidden();
    await openChatWithKeyboardFocus(page, "[data-zilch-chat-toggle]", "#zilchChatInput");
    await page.locator("#zilchChatInput").pressSequentially("Spectator chat stays usable");
    await expectChatAboveKeyboard(page, "#zilchChatInput", "#zilchChatForm button[type=submit]");
    await page.locator("#zilchChatForm button[type=submit]").tap();
    await expect(page.locator("#zilchChatHistory")).toContainText("Spectator chat stays usable");
    await page.locator("[data-zilch-chat-toggle]").tap();
    await expect(page.locator("#zilchChatInput")).not.toBeFocused();
    await page.evaluate(() => {
      delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const leave = page.locator("#zilchLeaveGameBtn");
    await expect(leave).toBeVisible();
    await expect(leave).toHaveText(/Lobby/);
    await expect(leave).not.toHaveClass(/danger/);
    await Promise.all([
      page.waitForURL(/\/zilch$/),
      leave.click(),
    ]);
  } finally {
    await context.close();
  }
});

test("a selected score is banked atomically with its exact server option", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();

    const bankable = JSON.parse(JSON.stringify(fixtureSnapshots().holdOptions));
    bankable._zilch_turn_state.confirmation_required = false;
    bankable._zilch_turn_state.confirmation_reasons = [];
    bankable._zilch_quick_holds = bankable._zilch_quick_holds.map(option => (
      option.id === "fixture-single-five"
        ? { ...option, follow_up_actions: ["zilch_roll_dice", "zilch_bank_points"] }
        : option
    ));

    const gameId = "atomic-bank-fixture";
    await installGameScreenFixture(page, gameId, { initial: bankable });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    const option = page.locator('[data-zilch-recommendation="fixture-single-five"]');
    await expect(option).toBeEnabled();
    await option.click();
    await expect(option).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-zilch-bank]")).toBeEnabled();
    await page.locator("[data-zilch-bank]").click();

    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_bank_points",
        turn_id: 11,
        version: 5,
        roll_id: 8,
        option_id: "fixture-single-five",
        dice_indices: [3],
        points: 50,
        combination_type: "single_five",
      }),
    ]));
  } finally {
    await context.close();
  }
});

test.describe("Classic chat bar", () => {
  for (const touch of [false, true]) {
    test(`keeps its dark surface through ${touch ? "touch" : "mouse and keyboard"} open/close cycles`, async ({ browser, baseURL, browserName }, testInfo) => {
      const context = await browser.newContext({
        baseURL, serviceWorkers: "block", isMobile: touch, hasTouch: touch,
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      try {
        await page.addInitScript(() => localStorage.setItem("zilch_theme", "light"));
        await signInAsPreviewMani(page);
        const lobby = await page.goto("/zilch");
        expect(lobby.status()).toBe(200);
        const shellHtml = await lobby.text();
        const gameId = `classic-chat-${browserName}-${touch}`;
        await installGameScreenFixture(page, gameId, { initial: fixtureSnapshots().holdOptions });
        await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
          status: 200, contentType: "text/html; charset=utf-8", body: shellHtml,
        }));
        await page.goto(`/zilch/spiel/${gameId}`);
        const toggle = page.locator("[data-zilch-chat-toggle]");
        const input = page.locator("#zilchChatInput");
        const finishColorTransition = () => toggle.evaluate(async element => {
          await new Promise(requestAnimationFrame);
          await Promise.all(element.getAnimations().map(animation => animation.finished));
        });
        await expect(toggle).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        const background = await toggle.evaluate(element => getComputedStyle(element).backgroundColor);
        await expectTextContrast(toggle);
        if (!touch) {
          await toggle.hover();
          await finishColorTransition();
          await expect(toggle).toHaveCSS("background-color", background);
          await expectTextContrast(toggle);
        }
        for (const expanded of [true, false, true, false]) {
          if (touch) await toggle.tap();
          else await toggle.click();
          await finishColorTransition();
          await expect(toggle).toHaveAttribute("aria-expanded", String(expanded));
          if (expanded) await expect(input).toBeVisible();
          else await expect(input).toBeHidden();
          // Keep the pointer/finger on the toggle: touch browsers may retain
          // :hover after tapping, even after the chat closes again.
          await expect(toggle).toHaveCSS("background-color", background);
          await expectTextContrast(toggle);
        }
        if (!touch) {
          await toggle.focus();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Shift+Tab");
          await expect(toggle).toBeFocused();
          expect(await toggle.evaluate(element => element.matches(":focus-visible"))).toBe(true);
          await page.keyboard.press("Enter");
          await expect(input).toBeVisible();
          await expectTextContrast(toggle);
        }
        await page.screenshot({ path: testInfo.outputPath("classic-chat.png"), fullPage: true });
      } finally { await context.close(); }
    });
  }
});

test("the mobile Zilch chat keeps a focused draft while a filled history receives live updates", async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    serviceWorkers: "block",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();
    const snapshot = fixtureSnapshots().hotDice;
    snapshot._chat_history = [
      "Der Tisch ist gedeckt.",
      "Ich bin bereit.",
      "Gutes Würfeln!",
      "Die Runde läuft.",
      "Der nächste Zug gehört dir.",
      "Das wird spannend.",
    ].map((text, index) => ({
      from_id: index % 2 ? "p2" : "p1",
      sender: index % 2 ? "PreviewFriend" : "Mani",
      text,
      ts: `2026-09-04T12:0${index}:00+00:00`,
      kind: "chat",
    }));
    const gameId = "mobile-chat-focus-fixture";
    await installGameScreenFixture(page, gameId, { initial: snapshot });
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    await expect(page.locator("#zilchChatHistory li")).toHaveCount(6);
    await page.locator("[data-zilch-chat-toggle]").click();
    const input = page.locator("#zilchChatInput");
    await expect(input).toBeVisible();
    await input.fill("Ich kann diese Nachricht ohne Unterbruch weiterschreiben");
    await input.focus();
    await page.evaluate(() => {
      window.__zilchGameScreenFixtureChatInput = document.getElementById("zilchChatInput");
    });

    await page.evaluate(() => window.__zilchGameScreenFixturePush({
      chat: {
        from_id: "p2",
        sender: "PreviewFriend",
        text: "Eine neue Nachricht kommt herein.",
        ts: "2026-09-04T12:10:00+00:00",
        kind: "chat",
      },
    }));
    await expect(page.locator("#zilchChatHistory")).toContainText("Eine neue Nachricht kommt herein.");

    expect(await page.evaluate(() => {
      const current = document.getElementById("zilchChatInput");
      return {
        sameNode: current === window.__zilchGameScreenFixtureChatInput,
        focused: document.activeElement === current,
        draft: current?.value,
        open: document.querySelector(".zilch-chat")?.classList.contains("is-open"),
      };
    })).toEqual({
      sameNode: true,
      focused: true,
      draft: "Ich kann diese Nachricht ohne Unterbruch weiterschreiben",
      open: true,
    });
  } finally {
    await context.close();
  }
});

test("a controlled server snapshot drives both boards, dice, Quick Holds, and high-risk Zilch states", async ({ browser, baseURL }, testInfo) => {
  // The client fixture intercepts only a private game's detail request and
  // WebSocket frames. It uses the real protected shell and never adds a test
  // endpoint or a client-side scoring path to production.
  const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobbyResponse = await page.goto("/zilch");
    expect(lobbyResponse?.status()).toBe(200);
    const shellHtml = await lobbyResponse.text();

    const gameId = "product-screen-fixture";
    await installGameScreenFixture(page, gameId, fixtureSnapshots());
    await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: shellHtml,
    }));
    await page.goto(`/zilch/spiel/${gameId}`);

    await expect(page.locator("html")).toHaveAttribute("data-game", "zilch");
    await expect(page.locator("#createGameCard")).toHaveCount(0);
    await expect(page.locator("[data-zilch-board-id]")).toHaveCount(2);
    await expect(page.locator('[data-zilch-board-id="p1"]')).toContainText("Mani");
    await expect(page.locator('[data-zilch-board-id="p2"]')).toContainText("PreviewFriend");
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);
    await expect(page.locator(".zilch-score-notebook")).not.toContainText(/Gegenzug offen|Reply pending|Schlussrunde ausgelöst|Final round triggered/);
    await expect(page.locator(".zilch-header [data-zilch-logout]")).toHaveCount(0);
    await expect(page.locator("#zilchAccountLogout")).toHaveCount(0);
    const leaveGame = page.locator("#zilchLeaveGameBtn");
    await expect(leaveGame).toBeVisible();
    await expect(leaveGame).toBeEnabled();
    await expect(leaveGame).toHaveAttribute("aria-label", /Spiel verlassen|Leave game/);
    await expect(leaveGame.locator(".zilch-control-label")).toHaveText(/Spiel verlassen|Leave game/);
    await expect(page.locator("#zilchRoomRules")).toBeVisible();
    await expect(page.locator("#zilchRoomRules .zilch-control-label")).toHaveText(/Regeln|Rules/i);
    await expect(page.locator(".zilch-header-tools [data-game-switch]")).toHaveCount(0);
    await page.evaluate(() => window.ZDWA_APP_MODE?.refresh());
    await expect(page.locator(".zilch-header-tools [data-game-switch]")).toHaveCount(0);
    const roomPath = new URL(page.url()).pathname;
    await page.keyboard.press("Alt+Shift+Z");
    await page.waitForTimeout(150);
    expect(new URL(page.url()).pathname).toBe(roomPath);

    const dice = page.locator(".zilch-die");
    await expect(dice).toHaveCount(6);
    await expect(dice.first()).toHaveAttribute("data-zilch-roll-die-index", "0");
    await expect(dice.first()).toHaveAttribute("aria-label", /(?:Würfel 1: Noch nicht gewürfelt|Die 1: Not rolled yet)/);
    const rollLabel = (await page.locator("[data-zilch-roll] strong").textContent())?.trim();
    expect(rollLabel).toBeTruthy();
    expect(await dice.first().getAttribute("aria-label")).toContain(rollLabel);
    expect(await dice.evaluateAll(nodes => nodes.every((node, index) => (
      node instanceof HTMLButtonElement
      && node.dataset.zilchRollDieIndex === String(index)
      && !node.hasAttribute("tabindex")
    )))).toBe(true);
    await expect(page.locator(".zilch-event")).toHaveCount(0);
    await expect(page.locator("[data-zilch-event-overlay]")).toBeHidden();
    await expect(page.locator("#zilchLiveStatus")).toContainText("Freier Wurf");
    await expect(page.locator("[data-zilch-roll]")).toContainText(/Bestätigen|confirm/i);
    await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
    await expect(page.locator(".zilch-action-cards > button").nth(0)).toHaveAttribute("data-zilch-bank", "");
    await expect(page.locator(".zilch-action-cards > button").nth(1)).toHaveAttribute("data-zilch-roll", "");
    // A confirmed Hot-Dice hold has no new selectable score option yet, but
    // the running total remains visible in the reserved right rail.
    await expect(page.locator(".zilch-play-layout")).toHaveClass(/zilch-play-layout--has-choices/);
    await expect(page.locator(".zilch-recommendations")).toHaveCount(1);
    await expect(page.locator("[data-zilch-recommendation]")).toHaveCount(0);
    await expect(page.locator(".zilch-turn-score")).toContainText(/2(?:'|,|’|\s)000/);
    const initialNotebookWidths = new Map();
    // Even before the first recommendation exists, the score sheet keeps the
    // left-hand playing zone and leaves the right thumb rail ready. This avoids
    // a full-width-to-split layout jump as soon as the first roll arrives.
    for (const viewport of [
      { name: "narrow-phone", width: 320, height: 800 },
      { name: "phone", width: 390, height: 827 },
      { name: "desktop", width: 1280, height: 900 },
    ]) {
      await test.step(`initial room reserves its recommendation rail on ${viewport.name}`, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        const geometry = await page.evaluate(() => new Promise(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const layout = document.querySelector(".zilch-play-layout");
            const notebook = document.querySelector(".zilch-play-layout__notebook");
            const layoutBox = layout.getBoundingClientRect();
            const notebookBox = notebook.getBoundingClientRect();
            const tracks = getComputedStyle(layout).gridTemplateColumns
              .split(/\s+/)
              .map(value => Number.parseFloat(value))
              .filter(Number.isFinite);
            resolve({
              layoutLeft: layoutBox.left,
              layoutRight: layoutBox.right,
              layoutWidth: layoutBox.width,
              notebookLeft: notebookBox.left,
              notebookRight: notebookBox.right,
              notebookWidth: notebookBox.width,
              tracks,
            });
          }));
        }));
        const notebookShare = geometry.notebookWidth / geometry.layoutWidth;
        const reservedShare = (geometry.layoutRight - geometry.notebookRight) / geometry.layoutWidth;
        initialNotebookWidths.set(viewport.name, geometry.notebookWidth);
        expect(Math.abs(geometry.notebookLeft - geometry.layoutLeft), `${viewport.name}: notebook starts on the left`).toBeLessThanOrEqual(2);
        expect(notebookShare, `${viewport.name}: notebook is roughly the left half`).toBeGreaterThanOrEqual(0.4);
        expect(notebookShare, `${viewport.name}: notebook does not consume the recommendation rail`).toBeLessThanOrEqual(0.65);
        expect(reservedShare, `${viewport.name}: right recommendation rail remains available`).toBeGreaterThanOrEqual(0.3);
        expect(geometry.tracks, `${viewport.name}: initial layout retains two grid tracks`).toHaveLength(2);
        expect(geometry.tracks[1] / geometry.layoutWidth, `${viewport.name}: second grid track remains useful`).toBeGreaterThanOrEqual(0.3);
      });
    }

    // Text chat is sent through the shared social transport and rendered live.
    await page.locator("[data-zilch-chat-toggle]").click();
    await expect(page.locator("#zilchChatInput")).toBeVisible();
    await page.locator("#zilchChatInput").fill("Der Tisch ist bereit.");
    await page.locator("#zilchChatForm button[type='submit']").click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "chat_message", text: "Der Tisch ist bereit." }),
    ]));
    await expect(page.locator("#zilchChatHistory")).toContainText("Der Tisch ist bereit.");
    await page.locator("[data-zilch-chat-toggle]").click();

    // Reactions follow ZDWA's social path: the server echoes them to the
    // sender, shows a transient bubble, and adds a reaction line to the chat.
    await expect(page.locator(".emoji-fab")).toBeVisible();
    await page.locator(".emoji-fab").click();
    await page.locator(".emoji-btn").first().click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "send_emoji", emoji: "👍" }),
    ]));
    await expect(page.locator(".emoji-pop")).toContainText("Mani");
    await expect(page.locator("#zilchChatHistory")).toContainText("👍");
    await page.evaluate(() => window.emojiUI.handleChat({
      sender: "Mani",
      user_id: 2,
      achievement_rank: { stars: 2, title: "Fortgeschritten" },
      text: "Der Nachrichtentext bleibt sichtbar.",
    }));
    const incomingBubble = page.locator(".emoji-pop.chat-pop").last();
    await expect(incomingBubble.locator(".player-avatar, .emoji-pop-avatar")).toHaveAttribute("src", "/api/avatars/2");
    await expect(incomingBubble.locator(".player-rank, .zilch-rank-badge")).toHaveCount(0);
    await expect(incomingBubble.locator(".txt")).toContainText("Der Nachrichtentext bleibt sichtbar.");

    await page.locator("[data-zilch-roll]").click();
    await expect(page.locator("#zilchChatHistory")).toContainText("👍");
    await expect(page.locator(".zilch-die")).toHaveCount(6);
    await expect(page.locator(".zilch-die").nth(0)).toHaveAttribute("aria-label", /(?:Würfel 1: zeigt 1|Die 1: shows 1)/);
    await expect(page.locator(".zilch-die--non-scoring")).toHaveCount(2);
    await expect(page.locator("[data-zilch-roll]")).toContainText(/Weiterwürfeln|roll again/i);

    // Measure settled tap targets after the shipped landing animation finishes.
    await expect.poll(() => page.locator(".zilch-dice").evaluate(rack => (
      rack.getAnimations({ subtree: true }).every(animation => animation.playState === "finished")
    ))).toBe(true);

    for (const viewport of [
      { name: "narrow-phone", width: 320, height: 800, minimumDie: 50 },
      { name: "phone", width: 390, height: 827, minimumDie: 62 },
      { name: "desktop", width: 1280, height: 900, minimumDie: 63 },
    ]) {
      await test.step(`first scoring roll preserves notebook geometry on ${viewport.name}`, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        const geometry = await page.evaluate(() => new Promise(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const notebook = document.querySelector(".zilch-play-layout__notebook").getBoundingClientRect();
            const choices = document.querySelector(".zilch-recommendations").getBoundingClientRect();
            const dice = document.querySelectorAll(".zilch-dice .zilch-die");
            const die = dice[0].getBoundingClientRect();
            const lastDie = dice[dice.length - 1].getBoundingClientRect();
            const table = document.querySelector(".zilch-dice-dock .zilch-table");
            const tableBox = table.getBoundingClientRect();
            const tableStyle = getComputedStyle(table);
            resolve({
              notebookWidth: notebook.width,
              notebookX: notebook.x,
              choicesX: choices.x,
              dieWidth: die.width,
              dieHeight: die.height,
              firstDieLeft: die.left,
              lastDieRight: lastDie.right,
              tableClipLeft: tableBox.left + parseFloat(tableStyle.borderLeftWidth),
              tableClipRight: tableBox.right - parseFloat(tableStyle.borderRightWidth),
              documentWidth: document.documentElement.scrollWidth,
              viewportWidth: window.innerWidth,
            });
          }));
        }));
        expect(
          Math.abs(geometry.notebookWidth - initialNotebookWidths.get(viewport.name)),
          `${viewport.name}: score sheet does not resize after the first roll`,
        ).toBeLessThanOrEqual(1);
        expect(geometry.choicesX, `${viewport.name}: choices remain to the right`).toBeGreaterThan(geometry.notebookX);
        expect(Math.abs(geometry.dieWidth - geometry.dieHeight), `${viewport.name}: die stays square`).toBeLessThanOrEqual(1);
        expect(geometry.dieWidth, `${viewport.name}: dice remain comfortably tappable`).toBeGreaterThanOrEqual(viewport.minimumDie);
        expect(geometry.firstDieLeft, `${viewport.name}: first die stays inside the table clip box`).toBeGreaterThanOrEqual(geometry.tableClipLeft);
        expect(geometry.lastDieRight, `${viewport.name}: last die stays inside the table clip box`).toBeLessThanOrEqual(geometry.tableClipRight);
        expect(geometry.documentWidth, `${viewport.name}: no horizontal overflow`).toBeLessThanOrEqual(geometry.viewportWidth);
        await page.screenshot({ path: testInfo.outputPath(`settled-dice-${viewport.name}.png`), fullPage: true });
      });
    }

    // The active room is deliberately mobile-first: at a regular phone
    // width the shared score sheet stays on the left and the actionable
    // score choices stay in the right thumb zone, without horizontal scroll.
    await page.setViewportSize({ width: 390, height: 827 });
    const [notebookBox, choicesBox, pageWidths, headerGeometry] = await Promise.all([
      page.locator(".zilch-play-layout__notebook").boundingBox(),
      page.locator(".zilch-recommendations").boundingBox(),
      page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
      })),
      page.evaluate(() => {
        const header = document.querySelector(".zilch-header").getBoundingClientRect();
        const context = document.querySelector("#zilchRoomContext").getBoundingClientRect();
        const controls = [...document.querySelectorAll(".zilch-header-tools > *")]
          .filter(element => element.getClientRects().length)
          .map(element => element.getBoundingClientRect().height);
        return {
          headerHeight: header.height,
          contextCenter: context.top + context.height / 2,
          headerCenter: header.top + header.height / 2,
          controlHeights: controls,
        };
      }),
    ]);
    expect(notebookBox).not.toBeNull();
    expect(choicesBox).not.toBeNull();
    expect(notebookBox.x).toBeLessThan(choicesBox.x);
    expect(Math.abs(notebookBox.y - choicesBox.y)).toBeLessThanOrEqual(1);
    expect(pageWidths.scroll).toBeLessThanOrEqual(pageWidths.client);
    expect(pageWidths.scrollHeight).toBeLessThanOrEqual(pageWidths.viewportHeight);
    expect(headerGeometry.headerHeight).toBeLessThanOrEqual(56);
    expect(Math.abs(headerGeometry.contextCenter - headerGeometry.headerCenter)).toBeLessThanOrEqual(3);
    expect(headerGeometry.controlHeights.length).toBeGreaterThanOrEqual(2);
    expect(headerGeometry.controlHeights.every(height => Math.abs(height - headerGeometry.controlHeights[0]) <= 1)).toBe(true);

    const scoringDice = page.locator("[data-zilch-die-index]");
    await expect(scoringDice).toHaveCount(4);
    await scoringDice.nth(0).click();
    await scoringDice.nth(1).click();
    await scoringDice.nth(2).click();
    const selectedScore = page.locator("[data-zilch-recommendation='fixture-three-ones']");
    await expect(selectedScore).toContainText(/1(?:'|,|’|\s)000/);
    await expect(selectedScore).toBeEnabled();
    await expect(selectedScore).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".zilch-die--selected")).toHaveCount(3);
    await expect(page.locator("[data-zilch-bank]")).toBeDisabled();

    await page.locator("[data-zilch-roll]").click();
    await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "zilch_roll_dice",
        turn_id: 11,
        version: 5,
        roll_id: 8,
        option_id: "fixture-three-ones",
        dice_indices: [0, 1, 2],
        points: 1000,
      }),
    ]));

    await expect(page.locator(".zilch-event")).toHaveCount(0);
    await expect(page.locator("#zilchLiveStatus")).toContainText(/Zilch-Serie|Zilch streak/);
    const zilchOverlay = page.locator("[data-zilch-event-overlay]");
    await expect(zilchOverlay).toBeVisible();
    await expect(zilchOverlay).toContainText("ZILCH!");
    await expect(zilchOverlay).toContainText("−500");
    await expect(page.locator("#zilchRoomContext")).toContainText("ZILCH!");
    await expect(page.locator('[data-zilch-board-id="p1"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-zilch-board-id="p2"]')).toHaveClass(/is-inactive/);
    await expect(page.locator('[data-zilch-board-id="p1"] .zilch-notebook-entry__divider')).toHaveCount(1);
    await expect(page.locator('[data-zilch-board-id="p1"]')).toContainText(/7(?:'|,|’|\s)900.*Zilch|Zilch.*7(?:'|,|’|\s)900/);
    const overlayGeometry = await page.evaluate(() => {
      const overlay = document.querySelector("[data-zilch-event-overlay]").getBoundingClientRect();
      const notebook = document.querySelector(".zilch-play-layout__notebook").getBoundingClientRect();
      return {
        overlay: { left: overlay.left, top: overlay.top, right: overlay.right, bottom: overlay.bottom },
        notebook: { left: notebook.left, top: notebook.top, right: notebook.right, bottom: notebook.bottom },
      };
    });
    expect(Math.abs(overlayGeometry.overlay.left - overlayGeometry.notebook.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(overlayGeometry.overlay.top - overlayGeometry.notebook.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(overlayGeometry.overlay.right - overlayGeometry.notebook.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(overlayGeometry.overlay.bottom - overlayGeometry.notebook.bottom)).toBeLessThanOrEqual(1);
    await expect(page.locator('[data-zilch-board-id="p1"]')).toContainText(/(?:Zilch.*500|500.*Zilch|−500)/);
    await expect(zilchOverlay).toBeHidden({ timeout: 2_500 });
    await expect(page.locator('[data-zilch-board-id="p2"]')).toHaveClass(/is-active/);
    await expect(page.locator("#zilchRoomContext")).toContainText(/PreviewFriend|Am Zug|turn/i);
    await expect(page.locator(".zilch-die")).toHaveCount(6);
  } finally {
    await context.close();
  }
});

for (const theme of ["light", "lcars"]) {
  test(`Zilch ${theme} keeps the table fixed across phone, landscape and keyboard viewports`, async ({ browser, baseURL }, testInfo) => {
    const { expectFixedTable, expectReachable } = require("./table-viewport");
    const context = await browser.newContext({ baseURL, serviceWorkers: "block", hasTouch: true, isMobile: true, viewport: { width: 440, height: 956 } });
    await context.addInitScript(value => localStorage.setItem("zilch_theme", value), theme);
    const page = await context.newPage();
    try {
      await signInAsPreviewMani(page);
      const lobby = await page.goto("/zilch");
      const shellHtml = await lobby.text();
      const gameId = `fixed-table-${theme}`;
      await installGameScreenFixture(page, gameId, fixtureSnapshots());
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: shellHtml }));
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator(".zilch-die")).toHaveCount(6);
      for (const viewport of [{ width: 440, height: 956 }, { width: 390, height: 844 }, { width: 320, height: 480 }, { width: 844, height: 390 }, { width: 1024, height: 1366 }]) {
        await page.setViewportSize(viewport);
        await expectFixedTable(page, [".zilch-header", ".zilch-play-layout", ".zilch-dice-dock"]);
        await expectReachable(page, "[data-zilch-roll]");
        await expectReachable(page, "[data-zilch-bank]");
        await expectReachable(page, "#zilchLeaveGameBtn");
        const notebook = await page.locator(".zilch-play-layout__notebook").boundingBox();
        const dock = await page.locator(".zilch-dice-dock").boundingBox();
        expect(notebook.height).toBeGreaterThan(70);
        expect(notebook.y + notebook.height).toBeLessThan(dock.y);
        await page.screenshot({ path: testInfo.outputPath(`table-${viewport.width}x${viewport.height}.png`) });
      }
      await page.setViewportSize({ width: 320, height: 480 });
      await page.locator("[data-zilch-chat-toggle]").click();
      await page.locator("#zilchChatInput").fill("Mein Entwurf bleibt sichtbar");
      await page.locator("#zilchChatInput").focus();
      await page.setViewportSize({ width: 320, height: 340 });
      await expectReachable(page, "#zilchChatInput");
      await expectReachable(page, "#zilchChatForm button[type='submit']");
      await expect(page.locator("#zilchChatInput")).toHaveValue("Mein Entwurf bleibt sichtbar");
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally { await context.close(); }
  });
}

test("Zilch spectator avatars survive history, live messages and reactions outside the player roster", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", hasTouch: true, isMobile: true, viewport: { width: 440, height: 956 } });
  const page = await context.newPage();
  try {
    await signInAsPreviewMani(page);
    const lobby = await page.goto("/zilch");
    const shellHtml = await lobby.text();
    const gameId = "spectator-avatar-fixture";
    const snapshot = fixtureSnapshots().hotDice;
    snapshot._chat_history = [{
      from_id: "S-departed", sender: "Former viewer", user_id: 4242,
      text: "History avatar", ts: "2026-09-20T12:00:00+00:00", kind: "chat",
    }];
    await installGameScreenFixture(page, gameId, { initial: snapshot });
    await page.route("**/api/avatars/4242", route => route.fulfill({
      status: 200, contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="purple"/></svg>',
    }));
    await page.route(`**/zilch/spiel/${gameId}/zuschauen`, route => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: shellHtml }));
    await page.goto(`/zilch/spiel/${gameId}/zuschauen`);
    await page.locator("[data-zilch-chat-toggle]").click();
    const historyAvatar = page.locator("#zilchChatHistory li", { hasText: "History avatar" }).locator(".player-avatar");
    await expect(historyAvatar).toHaveAttribute("src", "/api/avatars/4242");
    await expect(historyAvatar).toHaveJSProperty("naturalWidth", 20);
    await page.evaluate(() => window.__zilchGameScreenFixturePush({ chat: {
      from_id: "S-viewer", sender: "Current viewer", user_id: 4242,
      text: "Live spectator avatar", ts: "2026-09-20T12:01:00+00:00", kind: "chat",
    } }));
    await expect(page.locator("#zilchChatHistory li", { hasText: "Live spectator avatar" }).locator(".player-avatar")).toHaveAttribute("src", "/api/avatars/4242");
    await page.evaluate(() => window.__zilchGameScreenFixturePush({ emoji: {
      from_id: "S-viewer", from: "Current viewer", user_id: 4242,
      emoji: "😲", ts: "2026-09-20T12:02:00+00:00",
    } }));
    await expect(page.locator("#zilchChatHistory li", { hasText: "😲" }).locator(".player-avatar")).toHaveAttribute("src", "/api/avatars/4242");
    await expect(page.locator("#zilchChatHistory li", { hasText: "Current viewer" }).locator("a")).toHaveCount(2);
    // A normal game refresh must not discard reaction identity metadata.
    await page.evaluate(value => window.__zilchGameScreenFixturePush({ scoreboard: value }), snapshot);
    await expect(page.locator("#zilchChatHistory li", { hasText: "😲" }).locator(".player-avatar")).toHaveAttribute("src", "/api/avatars/4242");
  } finally { await context.close(); }
});

for (const theme of ["light", "lcars"]) {
  test(`Zilch ${theme}: closed chat is only its bottom bar across phone and tablet safe areas`, async ({ browser, baseURL }, testInfo) => {
    test.setTimeout(90000);
    const { exerciseCollapsedChatDock } = require("./chat-mobile");
    const context = await browser.newContext({ baseURL, serviceWorkers:"block", hasTouch:true, isMobile:true, viewport:{ width:440, height:956 } });
    await context.addInitScript(value => localStorage.setItem("zilch_theme", value), theme);
    const page = await context.newPage();
    try {
      await signInAsPreviewMani(page);
      const lobby = await page.goto("/zilch");
      const shellHtml = await lobby.text();
      const gameId = `collapsed-chat-${theme}`;
      const snapshot = fixtureSnapshots().hotDice;
      snapshot._chat_history = Array.from({ length:30 }, (_, index) => ({
        from_id:"p2", sender:"PreviewFriend", text:`Nachricht ${index}`, kind:"chat", ts:"2026-09-20T19:00:00Z",
      }));
      await installGameScreenFixture(page, gameId, { initial:snapshot });
      await page.route(`**/zilch/spiel/${gameId}/zuschauen`, route => route.fulfill({ status:200, contentType:"text/html; charset=utf-8", body:shellHtml }));
      await page.goto(`/zilch/spiel/${gameId}/zuschauen`);
      await expect(page.locator("#zilchChatHistory li")).toHaveCount(30);
      await exerciseCollapsedChatDock(page, "zilch", testInfo);
      await page.screenshot({ path:testInfo.outputPath(`closed-chat-${theme}.png`) });
      await page.evaluate(() => {
        document.addEventListener("click", event => {
          if (event.target.closest(".chat-pop")) window.__chatPopupFocusedDuringTap = document.activeElement?.id === "zilchChatInput";
        });
        window.emojiUI.handleChat({ sender:"PreviewFriend", text:"Öffnen über Nachrichtenvorschau" });
      });
      const chatPreview = page.locator(".chat-pop", { hasText:"Öffnen über Nachrichtenvorschau" });
      await chatPreview.tap();
      expect(await page.evaluate(() => window.__chatPopupFocusedDuringTap)).toBe(true);
      await expect(page.locator("#zilchChatContent")).toBeVisible();
      await page.locator("#zilchChatInput").fill("Entwurf aus der Nachrichtenvorschau");
      await chatPreview.tap();
      await expect(page.locator("#zilchChatInput")).toBeFocused();
      await expect(page.locator("#zilchChatInput")).toHaveValue("Entwurf aus der Nachrichtenvorschau");
      await page.locator("[data-zilch-chat-toggle]").tap();
      await openChatWithKeyboardFocus(page, "[data-zilch-chat-toggle]", "#zilchChatInput");
      await page.locator("#zilchChatInput").fill("Zuschauen und mitreden");
      await expectChatAboveKeyboard(page, "#zilchChatInput", "#zilchChatForm button[type='submit']");
      await page.locator("#zilchChatForm button[type='submit']").tap();
      await expect(page.locator("#zilchChatHistory")).toContainText("Zuschauen und mitreden");
      await expect.poll(() => page.evaluate(() => window.__zilchGameScreenFixtureMessages)).toEqual(expect.arrayContaining([
        expect.objectContaining({ action:"chat_message", text:"Zuschauen und mitreden" }),
      ]));
    } finally { await context.close(); }
  });
}

for (const language of ["de", "en"]) {
  test(`${language}: bank preview and next step follow the chosen points in a final reply`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, viewport: { width: 1180, height: 820 }, hasTouch: true, serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await signInAsPreviewMani(page);
      const shellHtml = await (await page.goto("/zilch")).text();
      const snapshot = equalScoreRecommendationSnapshot();
      snapshot._zilch_boards.p1.total_points = 9600;
      snapshot._zilch_boards.p1.final_reply_pending = true;
      snapshot._zilch_boards.p2.total_points = 10150;
      // Selecting this roll can fulfill an old confirmation requirement.
      snapshot._zilch_turn_state.confirmation_required = true;
      const gameId = `bank-preview-${language}`;
      await installGameScreenFixture(page, gameId, { initial: snapshot });
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html", body: shellHtml }));
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10000");
      await page.evaluate(language => window.ZDWA_I18N.setLanguage(language, { persist: false, reload: false }), language);
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), snapshot);
      const guidance = page.locator(".zilch-tablet-guide");
      await expect(guidance).toContainText(language === "de" ? "Tippe Punktewürfel" : "Tap scoring dice");
      await expect(guidance).not.toContainText(/Wurf ausgeführt|Roll completed/);
      await expect(page.locator(".zilch-turn-score__bank-total")).toContainText(language === "de" ? "Stand beim Sichern" : "Total if banked");
      await expect(page.locator(".zilch-notebook-player footer")).toHaveCount(0);
      await expect(page.locator('[data-zilch-board-id="p1"] header [data-zilch-total]')).toHaveAttribute("data-zilch-total", /^9['’,]600$/);
      await page.locator("[data-zilch-combined-score]").click();
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10200");
      await expect(guidance).toContainText(language === "de" ? "Mit Sichern liegst du vorn." : "Banking puts you in the lead.");
      await expect(page.locator("[data-zilch-bank]")).toBeEnabled();
      await expect(page.locator('[data-zilch-board-id="p1"] header [data-zilch-total]')).toHaveAttribute("data-zilch-total", /^9['’,]600$/);
      const level = structuredClone(snapshot);
      level._zilch_boards.p2.total_points = 10200;
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), level);
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10200");
      await expect(guidance).toContainText(language === "de" ? "Mit Sichern erreichst du Gleichstand." : "Banking brings the scores level.");
      await expect(page.locator("[data-zilch-bank]")).toBeEnabled();
      const behind = structuredClone(level);
      behind._zilch_boards.p2.total_points = 10250;
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), behind);
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10200");
      await expect(guidance).toContainText(language === "de" ? "Zum Überholen brauchst du noch mehr Punkte." : "You need more points to take the lead.");
      await expect(page.locator("[data-zilch-bank]")).toBeEnabled();
      await page.locator("[data-zilch-combined-score]").click();
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10000");
      await expect(page.locator("[data-zilch-bank]")).toBeDisabled();

      const other = structuredClone(snapshot);
      other._turn.player_id = "p2";
      other._zilch_turn_state = { ...other._zilch_turn_state, turn_id: 28, roll_id: 23, round_points: 600, confirmation_required: false };
      other._zilch_draft_preview = { player_id: "p2", turn_id: 28, version: 9, roll_id: 23, dice_indices: [5] };
      other._zilch_boards.p1.active = false;
      other._zilch_boards.p2.active = true;
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), other);
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "10850");
      await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
      await expect(guidance).toContainText(language === "de" ? "Du siehst die Auswahl live." : "You can see the choices live.");

      // A newly chosen triple creates its own confirmation requirement.
      const confirmation = fixtureSnapshots().holdOptions;
      confirmation._zilch_turn_state.confirmation_required = false;
      confirmation._zilch_turn_state.confirmation_reasons = [];
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), confirmation);
      await page.locator('[data-zilch-recommendation="fixture-three-ones"]').click();
      await expect(page.locator("[data-zilch-bank-total]")).toHaveAttribute("data-zilch-bank-total", "11400");
      await expect(guidance).toContainText(language === "de" ? "Würfle noch einmal: Ein Punktewürfel bestätigt deinen Zug." : "Roll again: a scoring die confirms your turn.");
      await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
      await expect(page.locator("[data-zilch-roll]")).toBeEnabled();
      await expect(page.locator('[data-zilch-board-id="p1"] header [data-zilch-total]')).toHaveAttribute("data-zilch-total", /^8['’,]400$/);
    } finally { await context.close(); }
  });
}

function screenshotRollSnapshots() {
  // Projection of the user's valid 4,1,1,3,3,1 roll. Three ones require a
  // confirmation roll; the same faces retained from an old turn are history.
  const current = fixtureSnapshots().holdOptions;
  current._dice = [4, 1, 1, 3, 3, 1];
  current._zilch_final_round = null;
  current._zilch_boards.p1 = board({ playerId: "p1", totalPoints: -500, roundPoints: 0, active: true,
    rounds: [{ round: 1, event: "zilch", points: 0 }, { round: 2, event: "zilch", points: 0 }, { round: 3, event: "zilch", penalty: 500, total_after: -500 }] });
  current._zilch_boards.p2 = board({ playerId: "p2", totalPoints: 0, roundPoints: 0 });
  current._zilch_turn_state = { ...current._zilch_turn_state, round_points: 0, committed_holds: [],
    confirmation_required: false, confirmation_reasons: [], rolls_used: 1 };
  current._zilch_quick_holds = [[1, 2, 5], [1, 2], [1, 5], [2, 5], [1], [2], [5]].map(indices => ({
    id: `screenshot-ones-${indices.join("-")}`, combination_type: indices.length === 3 ? "three_ones" : indices.length === 1 ? "single_one" : "combined",
    dice_indices: indices, dice_values: indices.map(() => 1), points: indices.length === 3 ? 1000 : indices.length * 100,
    label_key: `zilch.option.${indices.length === 3 ? "three_ones" : "single_one"}`, label_params: { count: indices.length },
    roll_id: 8, requires_confirmation: indices.length === 3, hot_dice: false, free_roll: false,
    all_available_dice: false, follow_up_actions: ["zilch_roll_dice"],
  }));
  const ready = structuredClone(current);
  ready._dice = [0, 0, 0, 0, 0, 0]; ready._zilch_quick_holds = [];
  ready._zilch_turn_state = { ...ready._zilch_turn_state, version: 0, roll_id: 0, phase: "ready_to_roll", rolls_used: 0, can_roll: true, can_select_hold: false };
  ready._zilch_last_event = { type: "ready" };
  const retained = structuredClone(ready);
  retained._zilch_last_zilch_dice = { player_id: "p2", turn_id: 10, dice: [4, 1, 1, 3, 3, 1], held_dice_indices: [1, 2, 5] };
  return { ready, current, retained };
}

for (const theme of ["lcars", "light"]) for (const language of ["de", "en"]) {
  test(`${language} ${theme}: phones distinguish a valid current selection from the previous Zilch rack`, async ({ browser, baseURL }, info) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block", hasTouch: true, isMobile: true, reducedMotion: "reduce", viewport: { width: 440, height: 956 } });
    const page = await context.newPage();
    try {
      await page.addInitScript(theme => localStorage.setItem("zilch_theme", theme), theme);
      await signInAsPreviewMani(page);
      await page.route("**/api/auth/tours", route => route.fulfill({ json: { enabled: false, games: {} } }));
      const shellHtml = await (await page.goto("/zilch")).text();
      const { ready, current, retained } = screenshotRollSnapshots();
      const gameId = `phone-guidance-${language}-${theme}`;
      await installGameScreenFixture(page, gameId, { initial: ready, holdOptions: current });
      await page.route(`**/zilch/spiel/${gameId}`, route => route.fulfill({ contentType: "text/html", body: shellHtml }));
      await page.goto(`/zilch/spiel/${gameId}`);
      await expect(page.locator(".zilch-die")).toHaveCount(6);
      await page.evaluate(language => window.ZDWA_I18N.setLanguage(language, { persist: false, reload: false }), language);
      await page.clock.install();
      const guide = page.locator(".zilch-tablet-guide");
      const label = page.locator(".zilch-dice-source");
      const expectDiceInsideDock = async () => {
        const bounds = await page.locator(".zilch-dice").evaluate(rack => ({
          table: rack.closest(".zilch-table").getBoundingClientRect().toJSON(),
          dice: [...rack.children].map(die => die.getBoundingClientRect().toJSON()),
        }));
        for (const die of bounds.dice) {
          expect(die.left).toBeGreaterThanOrEqual(bounds.table.left);
          expect(die.right).toBeLessThanOrEqual(bounds.table.right);
        }
      };
      for (const viewport of [{ width: 320, height: 800 }, { width: 440, height: 956 }, { width: 956, height: 440 }]) {
        await page.setViewportSize(viewport);
        await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), retained);
        await expect(label).toHaveText(language === "de" ? "Letzter Zilch-Wurf von PreviewFriend" : "Last Zilch roll by PreviewFriend");
        await expect(guide).toBeVisible();
        await expect(guide).toContainText(language === "de" ? "Würfle los" : "Roll the dice");
        await expectTextContrast(guide.locator("h2"));
        await expectTextContrast(guide.locator("p"));
        await expect(page.locator(".zilch-dice button")).toHaveCount(0);
        await expect(page.locator("[data-zilch-recommendation], .zilch-turn-score")).toHaveCount(0);
        await expect(page.locator("[data-zilch-bank]")).toBeDisabled();
        await expect(page.locator("[data-zilch-roll]")).toBeEnabled();
        await expect(page.locator("[data-zilch-roll]")).toHaveText(language === "de" ? "Würfeln" : "Roll");
        const geometry = await label.evaluate(node => {
          const label = node.getBoundingClientRect(), dice = document.querySelector(".zilch-dice").getBoundingClientRect();
          return { left: label.left, right: label.right, top: label.top, bottom: label.bottom, diceTop: dice.top,
            opacity: Number(getComputedStyle(document.querySelector(".zilch-die")).opacity), width: innerWidth, scrollWidth: document.documentElement.scrollWidth };
        });
        expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(geometry.width);
        expect(geometry.top).toBeGreaterThanOrEqual(0); expect(geometry.bottom).toBeLessThanOrEqual(geometry.diceTop);
        expect(geometry.opacity).toBeLessThan(0.8); expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
        await expectDiceInsideDock();
        if (viewport.width !== 956) await page.screenshot({ path: info.outputPath(`retained-${viewport.width}.png`) });

        // Capture the real pending render before the fixture's asynchronous
        // reply; no private state hook or altered production action is used.
        const pending = await page.evaluate(() => {
          document.querySelector("[data-zilch-roll]").click();
          return { disabled: document.querySelector("[data-zilch-roll]").disabled,
            guidance: Boolean(document.querySelector(".zilch-recommendations--empty-guidance")) };
        });
        expect(pending).toEqual({ disabled: true, guidance: false });
        await expect(page.locator('[data-zilch-recommendation="screenshot-ones-1-2-5"]')).toBeVisible();
        await page.locator("[data-zilch-combined-score]").tap();
        await expect(label).toHaveCount(0); await expect(guide).toBeHidden();
        await expect(page.locator(".zilch-die--selected")).toHaveCount(3);
        await expect(page.locator('[data-zilch-recommendation="screenshot-ones-1-2-5"]')).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator(".zilch-turn-score")).toContainText(/1(?:'|,|’|\s)000/);
        await expect(page.locator("[data-zilch-bank]")).toBeDisabled(); await expect(page.locator("[data-zilch-roll]")).toBeEnabled();
        await expectDiceInsideDock();
        if (viewport.width !== 956) await page.screenshot({ path: info.outputPath(`current-${viewport.width}.png`) });
        // Complete the 650ms production dice-motion window before the next
        // independent viewport projection, without a real-time sleep.
        await page.clock.runFor(700);
      }
      // The same retained faces identify an own old roll without a foreign
      // name, and a waiting opponent gets observational next-step language.
      retained._zilch_last_zilch_dice.player_id = "p1";
      retained._turn.player_id = "p2";
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), retained);
      await expect(label).toHaveText(language === "de" ? "Letzter Zilch-Wurf" : "Last Zilch roll");
      await expect(guide).toContainText(language === "de" ? "Gleich rollen" : "The next roll is coming up.");
      await expect(page.locator("[data-zilch-roll]")).toBeDisabled();
      for (const blocked of [{ _paused: true }, { _zilch_cpu_error: "unavailable" }]) {
        await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), { ...retained, ...blocked });
        await expect(guide).toBeHidden();
      }
      // Tablet guidance keeps its objective and current-selection explanation.
      await page.setViewportSize({ width: 1180, height: 820 });
      const newRoll = structuredClone(current);
      newRoll._zilch_turn_state.roll_id += 1;
      newRoll._zilch_turn_state.version += 1;
      newRoll._zilch_quick_holds.forEach(option => { option.roll_id = newRoll._zilch_turn_state.roll_id; });
      await page.evaluate(scoreboard => window.__zilchGameScreenFixturePush({ scoreboard }), newRoll);
      // No extra server frame or interaction restores the tablet's text.
      await page.clock.runFor(700);
      await expect(guide).toBeVisible(); await expect(guide.locator(".zilch-tablet-guide__objective")).toBeVisible();
      await expect(guide).toContainText(language === "de" ? "Tippe Punktewürfel" : "Tap scoring dice");
    } finally { await context.close(); }
  });
}
