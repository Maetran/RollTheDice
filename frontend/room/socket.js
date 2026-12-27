  import { requestGameInvitePush, webPushErrorMessage } from "../shared/web-push.js";
  import { setAdminHelpGameContext } from "../shared/admin-help.js";

  function syncAdminHelpControl() {
    setAdminHelpGameContext({ gameId: qs.game_id, spectator: IS_SPECTATOR,
      canRequest: Boolean(myId && sb && !sb._finished && !sb._aborted) });
  }

  function syncOpenSeatPushControl(snapshot = sb) {
    const button = document.getElementById("notifyOpenSeatBtn");
    if (!(button instanceof HTMLButtonElement)) return;
    const player = Array.isArray(snapshot?._players)
      ? snapshot._players.find(candidate => String(candidate?.id || "") === String(myId || ""))
      : null;
    const expected = Number(snapshot?._expected || 0);
    const joined = Number(snapshot?._players_joined ?? snapshot?._players?.length ?? 0);
    const ownAccountSeat = Boolean(
      authState?.authenticated
      && authState?.user?.id
      && player
      && Number(player.user_id) === Number(authState.user.id),
    );
    const available = Boolean(
      !IS_SPECTATOR
      && ownAccountSeat
      && !snapshot?.locked
      && !snapshot?._passphrase
      && !snapshot?._started
      && !snapshot?._finished
      && !snapshot?._aborted
      && expected >= 2
      && joined < expected,
    );
    button.hidden = !available;
    if (button.dataset.bound) return;
    button.dataset.bound = "true";
    button.addEventListener("click", async () => {
      if (button.disabled || !qs.game_id) return;
      const translate = window.ZDWA_I18N?.t || (value => value);
      button.disabled = true;
      try {
        const result = await requestGameInvitePush(qs.game_id);
        showToast(
          translate(result.notified
            ? "Spieler mit aktivierten Push-Benachrichtigungen wurden informiert."
            : "Aktuell konnten keine Spieler mit aktivierten Push-Benachrichtigungen informiert werden."),
          { kind: result.notified ? "success" : "info" },
        );
      } catch (error) {
        showToast(webPushErrorMessage(error), { kind: "error", duration: 5000 });
      } finally {
        button.disabled = false;
      }
    });
  }

  // ---------- WebSocket ----------
  /**
   * Stellt die WebSocket-Verbindung her und verarbeitet Server-Events.
   * Verantwortlich für Join/Rejoin/Spectate, Snapshot-Handling,
   * Abbruch-Notices, Chat-Weiterleitung und Auto-Reconnect.
   */
  function connect() {
      // --- "Zurück zur Lobby" mit Auswahl: pausieren oder abbrechen ---
    bindRulesSheet();
    bindRoomHeaderMenu();
    bindShareGameButton();
    bindLeaveGameDialog();
    (function bindBackToLobby() {
      const btn = document.getElementById("backToLobbyBtn");
      if (!btn || btn._bound) return;
      btn._bound = true;
      if (IS_SPECTATOR) {
        btn.textContent = "Lobby";
        btn.classList.remove("danger", "leave-game-trigger");
        btn.setAttribute("aria-label", "Lobby");
        btn.setAttribute("title", "Lobby");
      } else {
        btn.setAttribute("aria-haspopup", "dialog");
        btn.setAttribute("aria-controls", "leaveGameDialog");
      }
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        if (IS_SPECTATOR) { location.href = zdwaPath("/"); return; }  // Zuschauer: nur verlassen
        openLeaveGameDialog();
      });
    })();
    setConnectionStatus(reconnectAttempts ? "reconnecting" : "connecting", reconnectAttempts ? "Verbindung wird wiederhergestellt …" : "Verbindung wird hergestellt …");
    ws = new WebSocket(wsURL(qs.game_id));
    // Each new connection hydrates silently, including writes missed offline.
    let receivedScoreboard = false;

	    ws.addEventListener("open", () => {
	      roomAudio.socketOpen();
	      reconnectAttempts = 0;
	      setConnectionStatus("online", "Verbunden", { hideAfter: 1400 });
	      initChat(ws, { meName: myName });
	      syncSideChatAnchor();
	      if (IS_SPECTATOR) {
        safeSend(ws, { action: "spectate_game", name: myName, pass: qs.pass });
      } else if (myId) {
        safeSend(ws, {
          action: "rejoin_game",
          player_id: myId,
          resume_token: localStorage.getItem(TOKEN_KEY) || "",
          pass: qs.pass
        });
      } else {
        safeSend(ws, { action: "join_game", name: myName, pass: qs.pass });
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (roomAudio.receive(msg)) return;

      if (msg.auth) {
        authState = msg.auth;
        roomAudio.updateAuth(authState);
        if (authState?.user?.username) myName = String(authState.user.username);
        syncOpenSeatPushControl();
        syncAdminHelpControl();
        // Room-only account signal for presentation features such as the design preview.
        window.dispatchEvent(new CustomEvent("zdwa:room-auth", { detail: authState }));
      }

      // Abbruch-Notice (kommt vor dem Snapshot)
      if (msg.notice && msg.notice.type === "ended") {
        window._lastEndedBy = msg.notice.by || null;
      }

      // Join-Response
      if (msg.player_id) {
        myId = String(msg.player_id);
        sessionStorage.setItem(PID_KEY, myId);
        localStorage.setItem(PID_KEY, myId);
        localStorage.setItem(PLAYER_NAME_KEY, myName);
        if (qs.pass) sessionStorage.setItem(PASS_KEY, qs.pass);
        roomAudio.bound();
      }
      if (msg.resume_token) {
        localStorage.setItem(TOKEN_KEY, String(msg.resume_token));
      }
      if (msg.spectator_id) {
        mySpectatorId = String(msg.spectator_id);
      }
      if (msg.paused) {
        roomAudio.destroy();
        const label = msg.pause_remaining_label || pauseDurationLabel(sb);
        window._fatalWsClose = true;
        try { ws.close(1000); } catch {}
        showNotice({
          title: "Spiel pausiert",
          message: `Du kannst es innerhalb von ${label} wieder aufnehmen.`,
          kind: "info",
          buttonLabel: "Zur Lobby",
        }).finally(() => { location.href = zdwaPath("/"); });
        return;
      }

      // Fehler
      if (msg.error) {
        if (msg.error_code === "admin_help_completed") {
          window._fatalWsClose = true;
          void window.__adminHelpController?.refresh();
          return;
        }
        console.warn("Serverfehler:", msg.error);
        clearPendingWrite();
        if (rollRequestPending) {
          clearPendingRoll();
          clearRollAnimation();
          syncActionButtons(sb);
        }
        if (msg.fatal) {
          if (msg.error_code === "game_result_available" && IS_SPECTATOR) {
            // Late visitors of a finished game get its stored game view.
            window._fatalWsClose = true;
            location.replace(zdwaPath(`/ergebnis/${encodeURIComponent(qs.game_id)}`));
            return;
          }
          if (/Spieler-Sitzung nicht gefunden/i.test(String(msg.error || ""))) {
            localStorage.removeItem(PID_KEY);
            localStorage.removeItem(TOKEN_KEY);
            sessionStorage.removeItem(PID_KEY);
          }
          if (/Wiederaufnahme abgelehnt/i.test(String(msg.error || ""))) {
            localStorage.removeItem(PID_KEY);
            localStorage.removeItem(TOKEN_KEY);
            sessionStorage.removeItem(PID_KEY);
          }
          leaveRoomAfterFatalError(msg.error);
          return;
        }
        if (/passphrase/i.test(msg.error) || /pass/i.test(msg.error)) {
          leaveRoomAfterFatalError("Beitritt abgelehnt: " + msg.error);
          return;
        }
        showToast(msg.error, { kind: "error", duration: 5000 });
      }

      if (msg.superadmin && msg.superadmin.active) {
        superadminState = { active: true, boardId: String(msg.superadmin.board_id || ""), draft: {} };
        normalizeTransientLayoutForAdmin({ scrollTop: false });
        applySuperadminUiState();
      }
      if (msg.superadmin && msg.superadmin.dice_rolled) {
        startRollAnimation(sb, msg.superadmin.changed_indices || []);
      }
      if (msg.superadmin && msg.superadmin.saved) {
        superadminState.draft = {};
        applySuperadminUiState();
      }
      if (msg.superadmin && msg.superadmin.active === false) {
        superadminState = { active: false, boardId: null, draft: {} };
        resetAfterSuperadminExit({ scrollTop: false });
      }

      // Scoreboard-Update
      if (msg.scoreboard) {
        clearPendingWrite();
        const wasSuperadminActive = lastSuperadminSnapshotActive;
        celebrateSixtyScore(msg.score_event);
        const previousSnapshot = sb;
        sb = msg.scoreboard;
        roomAudio.update(sb, myId);
        syncRollAnimationFromServer(previousSnapshot, sb, msg.roll_event, { hydrated: receivedScoreboard });
        syncOpenSeatPushControl(sb);
        syncAdminHelpControl();
        const isSuperadminActive = !!sb?._superadmin_active;
        lastSuperadminSnapshotActive = isSuperadminActive;
        seedChatHistoryFromSnapshot(sb);
        // A terminal result must still be shown if a non-essential renderer
        // enhancement fails (for example a malformed rank badge). Rendering
        // cannot be allowed to swallow the only completion frame.
        try {
          renderFromSnapshot(sb, { animateWrites: receivedScoreboard, resetWrites: !receivedScoreboard });
          receivedScoreboard = true;
        } catch (error) {
          console.error("Spielstand konnte nicht vollständig gerendert werden:", error);
        }
        if (wasSuperadminActive && !isSuperadminActive) {
          resetAfterSuperadminExit({ scrollTop: true });
        }

        // Spielende
        if (sb && sb._finished) {
          if (sb._aborted) {
            roomAudio.leave();
            if (window._abortAlerted) return;
            window._abortAlerted = true;
            window._fatalWsClose = true;
            const by = window._lastEndedBy;
            showNotice({
              title: "Spiel abgebrochen",
              message: by ? `${by} hat das Spiel beendet.` : "Das Spiel wurde beendet.",
              kind: "warning",
              buttonLabel: "Zur Lobby",
            }).finally(() => { location.href = zdwaPath("/"); });
            return;
          }
          const unlockedAchievements = msg.achievement_unlocks?.[String(myId)] || [];
          const achievementRankUp = msg.achievement_rank_ups?.[String(myId)] || null;
          const finalizationPending = msg.finalization_pending === true
            || sb._finalization_pending === true
            || sb.finalization_pending === true;
          showGameResults(sb, Array.isArray(unlockedAchievements) ? unlockedAchievements : [], {
            finalizationPending,
            achievementRankUp,
          });
          return;
        }
      }

      // Quick-Reaction
      if (msg.emoji && window.emojiUI && typeof window.emojiUI.handleRemote === "function") {
        window.emojiUI.handleRemote(msg.emoji);
        addChatMessage(msg.emoji.from || "???", msg.emoji.emoji || "", {
          ts: msg.emoji.ts,
          kind: "reaction",
          user_id: msg.emoji.user_id,
            is_admin: msg.emoji.is_admin,
          achievement_rank: msg.emoji.achievement_rank,
        });
      }

      // Chat-Varianten
      if (msg.chat && typeof msg.chat === "object") {
        const sender = msg.chat.sender || "???";
        const text = msg.chat.text || "";
        if (text) {
          addChatMessage(sender, text, {
            ts: msg.chat.ts,
            kind: msg.chat.kind,
            user_id: msg.chat.user_id,
            is_admin: msg.chat.is_admin,
            achievement_rank: msg.chat.achievement_rank,
          });
          const ownIds = [myId, mySpectatorId ? `S-${mySpectatorId}` : null].filter(Boolean).map(String);
          const isOwn = msg.chat.from_id && ownIds.includes(String(msg.chat.from_id));
          if (!isOwn && window.emojiUI && typeof window.emojiUI.handleChat === "function") {
            window.emojiUI.handleChat(msg.chat);
          }
        }
      } else if (msg.type === "chat" && msg.text) {
        addChatMessage(msg.sender || "???", msg.text, { user_id: msg.user_id, is_admin: msg.is_admin });
      } else if (msg.message && msg.sender) {
        addChatMessage(msg.sender, msg.message, { user_id: msg.user_id, is_admin: msg.is_admin });
      } else if (msg.kind === "chat" && msg.payload?.text) {
        addChatMessage(msg.payload.sender || "???", msg.payload.text, { user_id: msg.payload.user_id, is_admin: msg.payload.is_admin });
      }

      // Zuschauer-Toast
      if (msg.spectator && typeof msg.spectator.name === "string") {
        showSpectatorToast(msg.spectator); // Objekt übergeben, kein fertiger Text
      }

      if (Array.isArray(msg.chat_history)) {
        msg.chat_history.forEach(m => {
          if (m?.text) addChatMessage(m.sender || "???", m.text, {
            ts: m.ts,
            kind: m.kind,
            user_id: m.user_id,
            is_admin: m.is_admin,
            achievement_rank: m.achievement_rank,
          });
        });
      }
    });

    ws.addEventListener("close", event => {
      roomAudio.disconnected({ revoke: [1008, 4001].includes(event.code) });
      syncBeginnerTour(sb);
      clearPendingWrite();
      clearPendingRoll();
      clearAutoRollRetry();
      clearRollAnimation();
      syncActionButtons(sb);
      if (window._fatalWsClose) return;
      reconnectAttempts += 1;
      setConnectionStatus(navigator.onLine ? "reconnecting" : "offline", navigator.onLine ? "Verbindung unterbrochen – neuer Versuch …" : "Offline – warte auf eine Internetverbindung");
      const delay = Math.min(1000 * Math.pow(1.6, reconnectAttempts - 1), 10000);
      setTimeout(connect, delay);
    });
  }
  window.addEventListener("offline", () => setConnectionStatus("offline", "Offline – warte auf eine Internetverbindung"));
  window.addEventListener("online", () => {
    if (!ws || ws.readyState === WebSocket.CLOSED) setConnectionStatus("reconnecting", "Internetverbindung verfügbar – verbinde neu …");
  });
  if (qs.game_id) connect();

  function seedChatHistoryFromSnapshot(snapshot){
    try {
      if (chatHistorySeeded) return;
      chatHistorySeeded = true;
      const hist = Array.isArray(snapshot?._chat_history) ? snapshot._chat_history : [];
      if (!hist.length) return;
      hist.forEach(m => {
        if (m && m.text) addChatMessage(m.sender || "???", m.text, {
          ts: m.ts,
          kind: m.kind,
          user_id: m.user_id,
            is_admin: m.is_admin,
          achievement_rank: m.achievement_rank,
        });
      });
    } catch {}
  }
