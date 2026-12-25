// ==UserScript==
// @name         SongBird BC Bridge
// @namespace    https://github.com/songbird-bc
// @version      1.1.3
// @description  Connects BondageClub background music to the local SongBird DJ & R2 buffer app
// @match        https://www.bondageprojects.elementfx.com/*
// @match        https://bondageprojects.elementfx.com/*
// @match        https://www.bondage-europe.com/*
// @match        https://bondage-europe.com/*
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  const W = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
  const USERSCRIPT_VERSION = "1.1.3";
  const WS_URL = "ws://127.0.0.1:47821/ws?client=bc";

  let ws = null;
  let reconnectTimer = null;
  let autoDj = true;
  let isActiveTab = true;
  let lastManagedUrl = "";
  let endedSentForSrc = "";
  const tabId =
    (typeof crypto !== "undefined" && crypto.randomUUID?.()) ||
    `tab_${Math.random().toString(36).slice(2, 10)}`;

  // Tiny unobtrusive status badge (shown only under your character on the Profile screen)
  const badge = document.createElement("div");
  badge.style.cssText = [
    "position:fixed",
    "left:13.75%",
    "bottom:2%",
    "transform:translateX(-50%)",
    "display:none",
    "z-index:99999",
    "padding:5px 10px",
    "border-radius:999px",
    "font:600 12px/1.2 system-ui,sans-serif",
    "background:rgba(24,27,36,0.88)",
    "color:#fcd34d",
    "border:1px solid rgba(245,158,11,0.45)",
    "pointer-events:none",
    "backdrop-filter:blur(4px)",
  ].join(";");
  badge.textContent = "♫ SongBird: Connecting…";
  document.body.appendChild(badge);

  function updateBadgeVisibility() {
    try {
      const onOwnProfile =
        W.CurrentScreen === "InformationSheet" &&
        (!W.InformationSheetSelection ||
          W.InformationSheetSelection === W.Player ||
          W.InformationSheetSelection?.ID === W.Player?.ID);
      badge.style.display = onOwnProfile ? "block" : "none";
    } catch {
      badge.style.display = "none";
    }
  }

  function setBadge(connected, text) {
    badge.textContent = `♫ SongBird: ${text}`;
    badge.style.color = connected ? "#86efac" : "#fcd34d";
    badge.style.borderColor = connected
      ? "rgba(34,197,94,0.45)"
      : "rgba(245,158,11,0.45)";
    updateBadgeVisibility();
  }

  function inRoom() {
    try {
      if (typeof W.ServerPlayerIsInChatRoom === "function" && W.ServerPlayerIsInChatRoom()) {
        return true;
      }
      // Sub-screens opened from a room (e.g. Appearance / Wardrobe) change CurrentScreen
      // while the player is still in the room (`ChatRoomData.Name` remains populated).
      return Boolean(W.ChatRoomData && W.ChatRoomData.Name);
    } catch {
      return false;
    }
  }

  function isAdmin() {
    try {
      return typeof W.ChatRoomPlayerIsAdmin === "function" && W.ChatRoomPlayerIsAdmin();
    } catch {
      return false;
    }
  }

  function updateRoomCustom(mutateFn) {
    if (!inRoom()) {
      console.warn("[SongBird] Not in a chat room; cannot update room settings.");
      return false;
    }
    if (!isAdmin()) {
      W.ChatRoomSendLocal?.("SongBird: You need room admin privileges to change room settings.");
      return false;
    }
    if (!W.ChatRoomData || typeof W.ServerSend !== "function") return false;

    const customData = W.CommonCloneDeep(W.ChatRoomData.Custom ?? {});
    mutateFn(customData);

    const updatedRoom = W.ChatRoomGetSettings(W.ChatRoomData);
    updatedRoom.Custom = W.ServerChatRoomDataValidationRecord.Custom(customData);

    W.ServerSend("ChatRoomAdmin", {
      MemberNumber: W.Player.ID,
      Room: updatedRoom,
      Action: "Update",
    });
    return true;
  }

  function getBcNowMs() {
    if (typeof W.CurrentTime === "number" && Number.isFinite(W.CurrentTime)) return W.CurrentTime;
    if (typeof W.CommonTime === "function") {
      const t = W.CommonTime();
      if (Number.isFinite(t)) return t;
    }
    return Date.now();
  }

  function pushMusicUrlToRoom(musicUrl, sync = true) {
    const ok = updateRoomCustom((customData) => {
      customData.MusicURL = musicUrl || undefined;
      if (musicUrl && sync) {
        customData.MusicStart = getBcNowMs();
      } else if (!musicUrl) {
        customData.MusicStart = undefined;
      }
    });
    if (!ok) return false;

    if (musicUrl) {
      lastManagedUrl = musicUrl;
      endedSentForSrc = "";
    } else {
      lastManagedUrl = "";
    }
    return true;
  }

  function pushBackgroundUrlToRoom(imageUrl) {
    return updateRoomCustom((customData) => {
      customData.ImageURL = imageUrl || undefined;
    });
  }

  function sendStatus() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      const audio = W.AudioBackgroundMusic;
      ws.send(
        JSON.stringify({
          type: "bc_status",
          data: {
            tabId,
            userscriptVersion: USERSCRIPT_VERSION,
            playerName: W.Player?.Nickname || W.Player?.Name || "",
            playerId: W.Player?.MemberNumber ?? W.Player?.ID ?? null,
            inRoom: inRoom(),
            isAdmin: isAdmin(),
            roomName: W.ChatRoomData?.Name || "",
            musicUrl: audio?.src || "",
            roomMusicUrl: W.ChatRoomData?.Custom?.MusicURL || "",
            currentTime: Number.isFinite(audio?.currentTime) ? audio.currentTime : 0,
            duration: Number.isFinite(audio?.duration) ? audio.duration : 0,
            paused: audio ? audio.paused : true,
          },
        })
      );
    } catch {
      // Ignore transient BC state errors during room/screen transitions
    }
  }

  function notifyTrackEnded(src) {
    if (!isActiveTab || !src || endedSentForSrc === src) return;
    endedSentForSrc = src;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "bc_track_ended", musicUrl: src }));
    }
  }

  function hookAudioElement() {
    try {
      const audio = W.AudioBackgroundMusic;
      if (!audio || audio._songbirdHooked) return;
      audio._songbirdHooked = true;

    // Workaround for base BC AudioBackgroundMusicPlay() syncPlayback() bug:
    // syncPlayback captures the first call's `Location` in a closure, so later
    // calls with a new `_playState.location` before metadata loads can assign NaN
    // to `audio.currentTime` and throw a non-finite double TypeError.
    if (!audio._songbirdCurrentTimeGuarded) {
      audio._songbirdCurrentTimeGuarded = true;
      const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
      if (desc && typeof desc.get === "function" && typeof desc.set === "function") {
        Object.defineProperty(audio, "currentTime", {
          configurable: true,
          enumerable: desc.enumerable,
          get() {
            return desc.get.call(this);
          },
          set(val) {
            if (typeof val !== "number" || !Number.isFinite(val)) return;
            desc.set.call(this, val);
          },
        });
      }
    }

    audio.addEventListener("ended", () => {
      if (autoDj && lastManagedUrl && audio.src === lastManagedUrl) {
        notifyTrackEnded(audio.src);
      }
    });

    audio.addEventListener("timeupdate", () => {
      if (!autoDj || !lastManagedUrl || audio.src !== lastManagedUrl) return;
      if (audio.loop) {
        audio.loop = false;
      }
      if (Number.isFinite(audio.duration) && audio.duration > 2) {
        const remaining = audio.duration - audio.currentTime;
        if (remaining <= 0.4) {
          notifyTrackEnded(audio.src);
        }
      }
    });

    audio.addEventListener("play", () => {
      if (autoDj && lastManagedUrl && audio.src === lastManagedUrl) {
        audio.loop = false;
      }
      const loc = audio._playState?.location;
      if (typeof loc === "number" && Number.isFinite(loc) && !(Number.isFinite(audio.duration) && audio.duration > 0)) {
        audio.addEventListener(
          "loadedmetadata",
          () => {
            const pendingLoc = audio._playState?.location;
            if (
              typeof pendingLoc === "number" &&
              Number.isFinite(pendingLoc) &&
              Number.isFinite(audio.duration) &&
              audio.duration > 0
            ) {
              audio.currentTime = pendingLoc % audio.duration;
            }
          },
          { once: true }
        );
      }
      sendStatus();
    });

      audio.addEventListener("pause", sendStatus);
    } catch {
      // Ignore transient audio element errors while BC initializes
    }
  }

  function scheduleReconnect(delayMs = 2000) {
    if (reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delayMs);
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      ws = new WebSocket(`${WS_URL}&tabId=${encodeURIComponent(tabId)}&v=${encodeURIComponent(USERSCRIPT_VERSION)}`);
    } catch {
      setBadge(false, "Disconnected (retrying…)");
      scheduleReconnect(2000);
      return;
    }

    ws.onopen = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      setBadge(true, "Connected");
      hookAudioElement();
      sendStatus();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "play_url") {
          pushMusicUrlToRoom(msg.url, msg.sync !== false);
          if (msg.title && inRoom() && !msg.silent) {
            const label = msg.artist ? `${msg.artist} - ${msg.title}` : msg.title;
            if (msg.announceMode === "public") {
              const text = msg.lyricsUrl
                ? `**♫ SongBird: Now playing "${label}" — Lyrics: ${msg.lyricsUrl}`
                : `**♫ SongBird: Now playing "${label}"`;
              if (typeof W.ChatRoomSendEmote === "function") {
                W.ChatRoomSendEmote(text);
              } else {
                W.ServerSend?.("ChatRoomChat", {
                  Content: text.slice(1),
                  Type: "Emote",
                });
              }
            } else {
              const esc = (s) =>
                String(s || "")
                  .replace(/&/g, "&amp;")
                  .replace(/</g, "&lt;")
                  .replace(/>/g, "&gt;")
                  .replace(/"/g, "&quot;");
              const lyricsLink = msg.lyricsUrl
                ? ` — <a href="${esc(msg.lyricsUrl)}" target="_blank" rel="noopener noreferrer">Lyrics</a>`
                : "";
              W.ChatRoomSendLocal?.(`♫ SongBird: Now playing "${esc(label)}"${lyricsLink}`);
            }
          }
        } else if (msg.type === "stop_music") {
          pushMusicUrlToRoom("", false);
        } else if (msg.type === "pause_music") {
          if (W.AudioBackgroundMusic && !W.AudioBackgroundMusic.paused) {
            W.AudioBackgroundMusic.pause();
          }
          sendStatus();
        } else if (msg.type === "resume_music") {
          if (msg.url) {
            pushMusicUrlToRoom(msg.url, true);
          } else if (W.AudioBackgroundMusic?.src) {
            W.AudioBackgroundMusic.play().catch(() => {});
            sendStatus();
          }
        } else if (msg.type === "seek_music") {
          const t = Math.max(0, Number(msg.timeSec) || 0);
          if (W.AudioBackgroundMusic && (!msg.url || W.AudioBackgroundMusic.src === msg.url)) {
            W.AudioBackgroundMusic.currentTime = t;
          }
          if (inRoom() && isAdmin() && W.ChatRoomData && typeof W.ServerSend === "function") {
            const customData = W.CommonCloneDeep(W.ChatRoomData.Custom ?? {});
            if (customData.MusicURL) {
              customData.MusicStart = getBcNowMs() - Math.round(t * 1000);
              const updatedRoom = W.ChatRoomGetSettings(W.ChatRoomData);
              updatedRoom.Custom = W.ServerChatRoomDataValidationRecord.Custom(customData);
              W.ServerSend("ChatRoomAdmin", {
                MemberNumber: W.Player.ID,
                Room: updatedRoom,
                Action: "Update",
              });
            }
          }
          sendStatus();
        } else if (msg.type === "bc_active_state") {
          isActiveTab = Boolean(msg.active);
          setBadge(isActiveTab, isActiveTab ? "Connected" : "Standby (Other tab active)");
        } else if (msg.type === "set_room_bg") {
          pushBackgroundUrlToRoom(msg.url || "");
        } else if (msg.type === "metadata_updated") {
          W.dispatchEvent(
            new CustomEvent("songbird:metadata-updated", {
              detail: {
                url: msg.url || "",
                title: msg.title || "",
                artist: msg.artist || "",
                album: msg.album || "",
                artworkUrl: msg.artworkUrl || "",
                lyricsUrl: msg.lyricsUrl || "",
              },
            })
          );
        } else if (msg.type === "lyrics_updated") {
          W.dispatchEvent(
            new CustomEvent("songbird:lyrics-updated", {
              detail: {
                url: msg.url || "",
                lyricsUrl: msg.lyricsUrl || "",
                lyrics: msg.lyrics || "",
              },
            })
          );
        } else if (msg.type === "set_auto_dj") {
          autoDj = Boolean(msg.enabled);
          if (typeof msg.managedUrl === "string" && msg.managedUrl) {
            lastManagedUrl = msg.managedUrl;
          }
          if (W.AudioBackgroundMusic && lastManagedUrl && W.AudioBackgroundMusic.src === lastManagedUrl) {
            W.AudioBackgroundMusic.loop = !autoDj;
          }
        }
      } catch (err) {
        console.error("[SongBird] Message error:", err);
      }
    };

    ws.onclose = () => {
      setBadge(false, "Disconnected (retrying…)");
      scheduleReconnect(2000);
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        scheduleReconnect(2000);
      }
    };
  }

  setInterval(updateBadgeVisibility, 250);

  setInterval(() => {
    hookAudioElement();
    sendStatus();
  }, 1000);

  const ensureConnected = () => {
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      scheduleReconnect(250);
    }
  };
  W.addEventListener("online", ensureConnected);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) ensureConnected();
  });

  connect();
})();
