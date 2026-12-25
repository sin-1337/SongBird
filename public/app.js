let appState = null;
let selectedPlaylistId = null;
let currentTab = "playlist"; // "playlist" | "library"
let dragTrackIndex = null;
let dragTrackIds = null;
let dragReqIndex = null;
let dragPlaylistIndex = null;
let searchQuery = "";
let currentSortField = "added";
let currentSortDir = "asc";
let librarySortMode = null;
let selectedTrackIds = new Set();
let lastSelectedVisibleIdx = null;
let currentVisibleTrackIds = [];
let currentQueueRowMeta = [];
let lastTrackListSignature = "";
let lastTrackListContextKey = "";
let trackListObserver = null;
const TRACK_PAGE_SIZE = 60;
const localAudio = new Audio();
localAudio.hidden = true;
localAudio.preload = "auto";
if (document.body) {
  document.body.appendChild(localAudio);
} else {
  window.addEventListener("DOMContentLoaded", () => document.body.appendChild(localAudio));
}
let localAudioTrackUrl = "";
let localEndInFlight = false;
let isScrubbing = false;
let scrubTargetSec = 0;

/** Returns the duration in seconds of the currently active track. */
function getCurrentDurationSec() {
  if (!appState?.store?.nowPlaying) return 0;
  if (appState.store.localOnly) {
    return Number.isFinite(localAudio.duration) && localAudio.duration > 0
      ? localAudio.duration
      : appState.store.nowPlaying.duration || 0;
  }
  return appState.bcStatus?.duration || appState.store.nowPlaying.duration || 0;
}

/** Updates the playback progress bar fill, thumb position, and time labels. */
function renderProgressBar(cur, dur) {
  const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
  $("#np-time-cur").textContent = fmtTime(cur);
  $("#np-time-dur").textContent = fmtTime(dur);
  $("#np-progress-fill").style.width = `${pct}%`;
  const thumb = $("#np-progress-thumb");
  if (thumb) {
    thumb.style.left = `${pct}%`;
    thumb.classList.toggle("hidden", !(dur > 0 && appState?.store?.nowPlaying));
  }
}

localAudio.addEventListener("timeupdate", () => {
  if (!appState?.store?.localOnly || isScrubbing) return;
  const dur = Number.isFinite(localAudio.duration) ? localAudio.duration : 0;
  const cur = Number.isFinite(localAudio.currentTime) ? localAudio.currentTime : 0;
  renderProgressBar(cur, dur);
});

localAudio.addEventListener("ended", async () => {
  if (!appState?.store?.localOnly || localEndInFlight) return;
  if (appState.store.loopTrack && appState.store.nowPlaying) {
    localEndInFlight = true;
    try {
      localAudio.currentTime = 0;
      localAudio.play().catch(() => {});
      await api("/api/playback/replay", { method: "POST" });
    } catch (err) {
      showToast(err.message);
    } finally {
      localEndInFlight = false;
    }
    return;
  }
  if (!appState.store.autoDj) return;
  if (isLyricsEditorOpen()) {
    showToast("Lyrics editor is open — auto-advance paused until you save or cancel.");
    return;
  }
  localEndInFlight = true;
  try {
    await api("/api/playback/next", {
      method: "POST",
      body: JSON.stringify({ fromEnded: true }),
    });
  } catch (err) {
    showToast(err.message);
  } finally {
    localEndInFlight = false;
  }
});

/** Returns true if playback is currently paused for the active mode. */
function isPlaybackPaused(store, bcStatus) {
  const np = store?.nowPlaying;
  if (!np) return true;
  if (np.paused) return true;
  if (store.localOnly) return localAudio.paused;
  const justStarted = Date.now() - (np.startedAt || 0) < 2000;
  if (justStarted) return false;
  if (bcStatus?.paused) return true;
  if (bcStatus?.inRoom && typeof bcStatus.roomMusicUrl === "string" && np.publicUrl && bcStatus.roomMusicUrl !== np.publicUrl) {
    return true;
  }
  return false;
}

let lastMediaSessionKey = "";

/**
 * Syncs browser MediaSession metadata, playbackState, and position so OS/browser
 * media controls and hardware media keys show SongBird track info and stay in sync.
 */
/** Synchronizes browser `navigator.mediaSession` metadata and playback state. */
function syncMediaSession() {
  if (!("mediaSession" in navigator) || !appState) return;
  const { store, bcStatus } = appState;
  const np = store?.nowPlaying;
  if (!np) {
    navigator.mediaSession.playbackState = "none";
    if (lastMediaSessionKey) {
      lastMediaSessionKey = "";
      navigator.mediaSession.metadata = null;
    }
    return;
  }

  const paused = isPlaybackPaused(store, bcStatus);
  navigator.mediaSession.playbackState = paused ? "paused" : "playing";

  const metaKey = `${np.trackId || ""}|${np.title || ""}|${np.artist || ""}|${np.album || ""}|${np.artworkFile || ""}`;
  if (metaKey !== lastMediaSessionKey && typeof MediaMetadata === "function") {
    lastMediaSessionKey = metaKey;
    const artUrl = np.artworkFile
      ? `${location.origin}/artwork/${encodeURIComponent(np.artworkFile)}`
      : "";
    navigator.mediaSession.metadata = new MediaMetadata({
      title: np.title || "SongBird",
      artist: np.artist || "SongBird",
      album: np.album || "",
      artwork: artUrl ? [{ src: artUrl }] : [],
    });
  }

  if (typeof navigator.mediaSession.setPositionState === "function") {
    const dur = getCurrentDurationSec();
    const pos = store.localOnly
      ? (Number.isFinite(localAudio.currentTime) ? localAudio.currentTime : 0)
      : (bcStatus?.currentTime || 0);
    if (dur > 0 && Number.isFinite(pos)) {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: 1,
          position: Math.min(dur, Math.max(0, pos)),
        });
      } catch {
        // Ignore transient invalid position states during track switches
      }
    }
  }
}

function updatePlayButtonLabel() {
  const btn = $("#btn-play");
  if (!btn || !appState) return;
  const { store, bcStatus } = appState;
  const playing = Boolean(store?.nowPlaying) && !isPlaybackPaused(store, bcStatus);
  btn.textContent = playing ? "⏸ Pause" : "▶ Play";
  btn.title = playing
    ? "Pause playback"
    : store?.nowPlaying
      ? "Resume playback"
      : "Play selected track or start of playlist";
  syncMediaSession();
}

let localAudioOverride = null;

localAudio.addEventListener("play", () => {
  const store = appState?.store;
  if (store?.localOnly && store.nowPlaying?.localOnly && store.nowPlaying.paused && localAudioTrackUrl === store.nowPlaying.publicUrl) {
    localAudioOverride = { trackUrl: localAudioTrackUrl, paused: false, until: Date.now() + 1500 };
    store.nowPlaying.paused = false;
    api("/api/playback/resume", { method: "POST" }).catch(() => {});
  }
  updatePlayButtonLabel();
});
localAudio.addEventListener("pause", () => {
  const store = appState?.store;
  if (
    store?.localOnly &&
    store.nowPlaying?.localOnly &&
    !store.nowPlaying.paused &&
    !localAudio.ended &&
    localAudioTrackUrl === store.nowPlaying.publicUrl &&
    localAudio.src
  ) {
    localAudioOverride = { trackUrl: localAudioTrackUrl, paused: true, until: Date.now() + 1500 };
    store.nowPlaying.paused = true;
    api("/api/playback/pause", { method: "POST" }).catch(() => {});
  }
  updatePlayButtonLabel();
});
localAudio.addEventListener("loadedmetadata", syncMediaSession);

function syncLocalAudio(store) {
  if (store.localOnly && store.nowPlaying?.localOnly && store.nowPlaying?.publicUrl) {
    const url = store.nowPlaying.publicUrl;
    let shouldPause = Boolean(store.nowPlaying.paused);
    if (localAudioOverride && localAudioOverride.trackUrl === url && Date.now() < localAudioOverride.until) {
      if (shouldPause === localAudioOverride.paused) {
        localAudioOverride = null;
      } else {
        shouldPause = localAudioOverride.paused;
      }
    } else {
      localAudioOverride = null;
    }
    if (localAudioTrackUrl !== url) {
      localAudioTrackUrl = url;
      localAudio.src = url;
      localAudio.load();
      if (!shouldPause) {
        localAudio.play().catch((err) => showToast(`Local audio blocked: ${err.message}`));
      }
    } else if (shouldPause) {
      if (!localAudio.paused) localAudio.pause();
    } else if (localAudio.paused && !localAudio.ended) {
      localAudio.play().catch(() => {});
    }
  } else {
    localAudioOverride = null;
    if (localAudioTrackUrl || !localAudio.paused) {
      localAudio.pause();
      localAudio.removeAttribute("src");
      localAudio.load();
      localAudioTrackUrl = "";
    }
  }
}

/**
 * @fileoverview SongBird Web UI controller: WebSocket state sync, playlist/queue
 * management, local audio + MediaSession playback, lyrics/metadata editors, and
 * BondageClub DJ room controls.
 */
const $ = (sel) => document.querySelector(sel);

/** Displays a temporary toast notification in the bottom corner. */
function showToast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2800);
}

/** Formats a duration in seconds as `m:ss`. */
function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Formats a byte count in MB. */
function fmtSize(bytes) {
  if (!bytes) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Sums durations of `trackIds` and formats them as `Xh Ym` or `Mm Ss`. */
function fmtTotalRuntime(trackIds, tracksMap) {
  let totalSec = 0;
  for (const tid of trackIds) {
    totalSec += tracksMap[tid]?.duration || 0;
  }
  if (!totalSec) return "";
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Sends a JSON API request and throws a descriptive Error on non-2xx responses. */
async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
  return data;
}

function bufferBadge(trackId, { showSkipped = true } = {}) {
  const st = appState?.bufferStates?.[trackId];
  if (st?.status === "uploading") return `<span class="badge badge-warn">Uploading…</span>`;
  if (st?.status === "buffered") return `<span class="badge badge-ok">Buffered ✓</span>`;
  if (st?.status === "grace") return `<span class="badge badge-warn">Grace</span>`;
  if (st?.status === "error") return `<span class="badge badge-err" title="${escapeHtml(st.error || "")}">Error</span>`;
  if (appState?.store?.requests?.includes(trackId)) {
    return `<span class="badge badge-warn">Queued</span>`;
  }
  if (showSkipped && appState?.skippedTrackIds?.includes(trackId)) {
    return `<span class="badge badge-warn">Skipped</span>`;
  }
  return "";
}

/** Escapes HTML special characters for safe template rendering. */
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Returns true if the Play Queue currently has at least one visible track. */
function hasPlayQueueItems(store, state) {
  if (!store) return false;
  if (store.nowPlaying?.trackId && store.tracks?.[store.nowPlaying.trackId]) return true;
  if (Array.isArray(store.requests) && store.requests.some((tid) => Boolean(store.tracks?.[tid]))) {
    return true;
  }
  const activePl = store.playlists?.[store.activePlaylistId];
  const queueIds = store.shuffle
    ? (Array.isArray(store.shuffleOrder) ? store.shuffleOrder.slice(Math.max(0, store.shuffleIndex)) : [])
    : (Array.isArray(activePl?.trackIds) ? activePl.trackIds : []);
  const queueRemoved = new Set(state?.queueRemovedIds || []);
  const localPlayed = new Set(state?.localPlayedTrackIds || []);
  const historyPlayed = new Set((store.history || []).map((entry) => entry.trackId));
  return queueIds.some((tid) => {
    if (!store.tracks?.[tid] || queueRemoved.has(tid)) return false;
    if (store.noRepeat && (historyPlayed.has(tid) || (store.localOnly && localPlayed.has(tid)))) {
      return false;
    }
    return true;
  });
}

/** Renders the full SongBird UI from the latest `appState` snapshot. */
function render() {
  if (!appState) return;
  const { store, config, bcStatus } = appState;

  if (!selectedPlaylistId || !store.playlists[selectedPlaylistId]) {
    selectedPlaylistId = store.activePlaylistId;
  }

  // Topbar pills
  const bcPill = $("#bc-pill");
  const bcClients = Array.isArray(appState.bcClients) ? appState.bcClients : [];
  const bcSelect = $("#bc-client-select");
  if (bcSelect) {
    if (bcClients.length > 1) {
      bcSelect.classList.remove("hidden");
      bcSelect.innerHTML = "";
      if (!appState.activeBcTabId) {
        const ph = document.createElement("option");
        ph.value = "";
        ph.textContent = "Select BC Character…";
        ph.selected = true;
        bcSelect.appendChild(ph);
      }
      for (const client of bcClients) {
        const opt = document.createElement("option");
        opt.value = client.tabId;
        const who = client.playerName || (client.playerId ? `#${client.playerId}` : "BC Tab");
        const where = client.inRoom ? (client.roomName || "In Room") : "Lobby";
        opt.textContent = `${who} · ${where}`;
        if (client.active) opt.selected = true;
        bcSelect.appendChild(opt);
      }
    } else {
      bcSelect.classList.add("hidden");
    }
  }

  $("#local-mode-pill")?.classList.toggle("hidden", !store.localOnly);

  if (bcStatus.connected) {
    const readyToPlay = Boolean(bcStatus.inRoom && bcStatus.isAdmin);
    bcPill.className = `pill ${readyToPlay ? "pill-ok" : "pill-warn"}`;
    const whoPrefix = bcStatus.playerName ? `${bcStatus.playerName} · ` : "";
    bcPill.textContent = bcStatus.inRoom
      ? `BC: ${whoPrefix}${bcStatus.roomName || "In Room"}${bcStatus.isAdmin ? " (Admin)" : " (Not Admin)"}`
      : `BC: ${whoPrefix}Connected (Lobby)`;
  } else if (bcClients.length > 1) {
    bcPill.className = "pill pill-warn";
    bcPill.textContent = `BC: Select Tab (${bcClients.length})`;
  } else {
    bcPill.className = "pill pill-err";
    bcPill.textContent = "BC: Disconnected";
  }

  const usBtn = $("#btn-userscript");
  if (usBtn) {
    const outdated = Boolean(bcStatus.connected && bcStatus.userscriptOutdated);
    usBtn.textContent = outdated ? "Userscript (Update!)" : "Userscript";
    usBtn.style.borderColor = outdated ? "var(--warn)" : "";
    usBtn.style.color = outdated ? "#fcd34d" : "";
    usBtn.title = outdated
      ? `Userscript outdated (expected v${bcStatus.expectedUserscriptVersion || ""}) — click to update`
      : "Install or view Tampermonkey userscript";
  }

  const r2Pill = $("#r2-pill");
  if (config.configured) {
    r2Pill.className = "pill pill-ok";
    r2Pill.textContent = `R2: ${config.r2Bucket}`;
  } else {
    r2Pill.className = "pill pill-warn";
    r2Pill.textContent = "R2: Setup Needed";
  }

  // Now Playing
  const np = store.nowPlaying;
  const npTrack = np?.trackId ? store.tracks[np.trackId] : null;
  const activePl = store.playlists[store.activePlaylistId];
  const pendingPl = store.pendingPlaylistId ? store.playlists[store.pendingPlaylistId] : null;
  const isActivelyPlaying = Boolean(np) && !bcStatus?.paused;
  const remoteUrl = !np && !store.localOnly && bcStatus?.connected && bcStatus?.inRoom
    ? String(bcStatus.roomMusicUrl || bcStatus.musicUrl || "").trim()
    : "";
  const remoteTrack = remoteUrl && appState?.remoteTrack?.url === remoteUrl
    ? appState.remoteTrack
    : null;
  let remoteName = "";
  if (remoteUrl) {
    try {
      const parsedUrl = new URL(remoteUrl);
      remoteName = decodeURIComponent(parsedUrl.pathname.split("/").pop() || "") || parsedUrl.hostname;
    } catch {
      remoteName = remoteUrl;
    }
  }

  $("#np-title").textContent = np
    ? np.title
    : remoteTrack?.title || (remoteUrl ? (remoteName || "Remote Audio") : "Nothing playing");
  $("#btn-copy-np")?.classList.toggle("hidden", !np && !remoteTrack?.title);

  const npArtist = np?.artist || npTrack?.artist || remoteTrack?.artist || "";
  const npAlbum = np?.album || npTrack?.album || remoteTrack?.album || "";
  const npArtFile = np?.artworkFile || npTrack?.artworkFile || "";
  if (npArtFile) {
    $("#np-art").src = `/artwork/${encodeURIComponent(npArtFile)}`;
    $("#np-art").classList.remove("hidden");
    $("#np-art-fallback").classList.add("hidden");
  } else if (remoteTrack?.hasArtwork) {
    $("#np-art").src = `/api/remote/artwork?u=${encodeURIComponent(remoteTrack.url)}`;
    $("#np-art").classList.remove("hidden");
    $("#np-art-fallback").classList.add("hidden");
  } else {
    $("#np-art").classList.add("hidden");
    $("#np-art-fallback").classList.remove("hidden");
  }

  const npMetaParts = [];
  if (npArtist) npMetaParts.push(npArtist);
  if (npAlbum) npMetaParts.push(npAlbum);
  if (np) {
    npMetaParts.push(`Active: ${activePl?.name || "—"}`);
    if (pendingPl) npMetaParts.push(`Swapping to "${pendingPl.name}" after this song`);
  } else if (remoteUrl) {
    npMetaParts.push(`Playing in ${bcStatus.roomName || "BC Room"}`);
    if (remoteTrack?.status === "loading") {
      npMetaParts.push("Identifying…");
    } else if (remoteName) {
      npMetaParts.push(remoteName);
    }
  }
  $("#np-meta").textContent = np || remoteUrl
    ? npMetaParts.join(" · ")
    : "Select a playlist or drop MP3s below to begin";

  $("#np-label").textContent = store.localOnly
    ? "NOW PLAYING LOCALLY (NO R2 / NO HISTORY)"
    : remoteUrl
      ? "NOW PLAYING IN BC (REMOTE)"
      : "NOW PLAYING IN BC";

  const dur = store.localOnly
    ? (Number.isFinite(localAudio.duration) ? localAudio.duration : 0)
    : (bcStatus.duration || 0);
  const cur = store.localOnly
    ? (Number.isFinite(localAudio.currentTime) ? localAudio.currentTime : 0)
    : (bcStatus.currentTime || 0);
  if (!isScrubbing) {
    renderProgressBar(cur, dur);
  }

  $("#chk-autodj").checked = Boolean(store.autoDj);
  $("#chk-loop").checked = Boolean(store.loopPlaylist);
  $("#chk-loop-track").checked = Boolean(store.loopTrack);
  $("#chk-norepeat").checked = Boolean(store.noRepeat);
  $("#chk-local-only").checked = Boolean(store.localOnly);
  const shuffleBtn = $("#btn-shuffle");
  if (shuffleBtn) {
    shuffleBtn.classList.toggle("btn-primary", Boolean(store.shuffle));
    shuffleBtn.classList.toggle("btn-secondary", !store.shuffle);
    shuffleBtn.textContent =
      selectedTrackIds.size >= 2 ? `🔀 Shuffle (${selectedTrackIds.size})` : "🔀 Shuffle";
  }
  $("#btn-reset-queue-order")?.classList.toggle(
    "hidden",
    !(currentTab === "shuffle" && store.shuffle)
  );
  const r2Ready = Boolean(config?.configured);
  $("#chk-announce-public").checked = store.announceMode === "public";
  const includeLyricsChk = $("#chk-include-lyrics");
  if (includeLyricsChk) {
    includeLyricsChk.checked = r2Ready && Boolean(store.includeLyrics);
    includeLyricsChk.disabled = !r2Ready;
    const lbl = includeLyricsChk.closest("label");
    if (lbl) {
      lbl.style.opacity = r2Ready ? "" : "0.5";
      lbl.title = r2Ready
        ? "Upload embedded lyrics to R2 and include link in BC announcements"
        : "Requires Cloudflare R2 to be configured in Settings";
    }
  }
  const purgeR2Btn = $("#btn-purge-r2");
  if (purgeR2Btn) purgeR2Btn.disabled = !r2Ready;

  syncLocalAudio(store);
  updatePlayButtonLabel();
  syncLyricsForNowPlaying(store);

  const bgWrap = $("#room-bg-wrap");
  const canSetRoomBg =
    !store.localOnly && r2Ready && Boolean(bcStatus?.connected && bcStatus?.inRoom && bcStatus?.isAdmin);
  if (bgWrap) {
    bgWrap.classList.toggle("hidden", !canSetRoomBg);
    if (!canSetRoomBg) $("#room-bg-popover")?.classList.add("hidden");
  }
  const hasBg = Boolean(store.roomBackgroundUrl);
  const bgPreview = $("#room-bg-preview");
  if (bgPreview) {
    if (hasBg) bgPreview.src = store.roomBackgroundUrl;
    bgPreview.classList.toggle("hidden", !hasBg);
  }
  $("#room-bg-empty")?.classList.toggle("hidden", hasBg);
  $("#btn-room-bg-apply")?.classList.toggle("hidden", !hasBg);
  $("#btn-room-bg-clear")?.classList.toggle("hidden", !hasBg);

  // Playlists sidebar
  const plContainer = $("#playlists-list");
  plContainer.innerHTML = "";
  const orderedPlIds = (Array.isArray(store.playlistOrder) && store.playlistOrder.length
    ? store.playlistOrder
    : Object.keys(store.playlists)
  ).filter((id) => Boolean(store.playlists[id]));

  orderedPlIds.forEach((plId, plIdx) => {
    const pl = store.playlists[plId];
    const isActive = pl.id === store.activePlaylistId;
    const isPending = pl.id === store.pendingPlaylistId;
    const isSelected = pl.id === selectedPlaylistId;
    const div = document.createElement("div");
    div.className = `pl-item${isSelected ? " selected" : ""}`;
    div.draggable = true;
    div.innerHTML = `
      <div class="pl-item-top">
        <span class="pl-name"><span class="drag-handle" title="Drag to reorder">⋮⋮</span> ${escapeHtml(pl.name)} <span class="muted">(${pl.trackIds.length})</span></span>
        <span>
          ${isActive ? `<span class="badge badge-ok">${isActivelyPlaying ? "PLAYING" : "ACTIVE"}</span>` : ""}
          ${isPending ? `<span class="badge badge-warn">NEXT</span>` : ""}
        </span>
      </div>
      <div class="pl-actions">
        <button class="btn btn-small btn-primary" data-act="load-pl" title="Load into Play Queue (finishes current song first if playing)">Load</button>
        <button class="btn btn-small btn-secondary" data-act="queue-pl" title="Append tracks to the current Play Queue">Queue</button>
        <button class="btn btn-small btn-ghost" data-act="rename">Rename</button>
        <button class="btn btn-small btn-danger" data-act="delete">✕</button>
      </div>
    `;
    div.addEventListener("dragstart", (e) => {
      dragPlaylistIndex = plIdx;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(plIdx));
      }
    });
    div.addEventListener("dragenter", (e) => {
      if (dragTrackIds !== null) {
        e.preventDefault();
        div.classList.add("pl-drop-target");
        return;
      }
      if (dragPlaylistIndex === null) return;
      e.preventDefault();
      div.classList.add("drag-target");
    });
    div.addEventListener("dragover", (e) => {
      if (dragTrackIds !== null) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = e.shiftKey ? "move" : "copy";
        div.classList.add("pl-drop-target");
        return;
      }
      if (dragPlaylistIndex === null) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      div.classList.add("drag-target");
    });
    div.addEventListener("dragleave", (e) => {
      if (!div.contains(e.relatedTarget)) {
        div.classList.remove("drag-target", "pl-drop-target");
      }
    });
    div.addEventListener("drop", async (e) => {
      div.classList.remove("drag-target", "pl-drop-target");
      if (dragTrackIds !== null && dragTrackIds.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const ids = [...dragTrackIds];
        const move = Boolean(e.shiftKey && currentTab === "playlist" && selectedPlaylistId && selectedPlaylistId !== pl.id);
        dragTrackIds = null;
        dragTrackIndex = null;
        try {
          const res = await api("/api/playlists/transfer", {
            method: "POST",
            body: JSON.stringify({
              fromPlaylistId: move ? selectedPlaylistId : null,
              toPlaylistId: pl.id,
              trackIds: ids,
              move,
            }),
          });
          const verb = move ? "Moved" : "Copied";
          showToast(
            res.skipped > 0
              ? `${verb} ${res.added} to ${pl.name} (${res.skipped} already there)`
              : `${verb} ${res.added} track(s) to ${pl.name}`
          );
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
      const fromIdx =
        dragPlaylistIndex !== null
          ? dragPlaylistIndex
          : Number.parseInt(e.dataTransfer?.getData("text/plain") || "", 10);
      if (!Number.isInteger(fromIdx) || fromIdx === plIdx) return;
      e.preventDefault();
      e.stopPropagation();
      const nextOrder = [...orderedPlIds];
      const [moved] = nextOrder.splice(fromIdx, 1);
      nextOrder.splice(plIdx, 0, moved);
      dragPlaylistIndex = null;
      try {
        await api("/api/playlists/reorder", {
          method: "POST",
          body: JSON.stringify({ playlistOrder: nextOrder }),
        });
      } catch (err) {
        showToast(err.message);
      }
    });
    div.addEventListener("dragend", () => {
      dragPlaylistIndex = null;
      document.querySelectorAll(".pl-item.drag-target").forEach((el) => el.classList.remove("drag-target"));
    });
    div.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      selectedPlaylistId = pl.id;
      currentTab = "playlist";
      selectedTrackIds.clear();
      lastSelectedVisibleIdx = null;
      render();
    });
    div.querySelector('[data-act="load-pl"]').onclick = () => activatePlaylist(pl.id, "load");
    div.querySelector('[data-act="queue-pl"]').onclick = () => activatePlaylist(pl.id, "append");
    div.querySelector('[data-act="rename"]').onclick = async () => {
      const name = promptUniquePlaylistName("Rename playlist:", pl.name, pl.id);
      if (!name) return;
      try {
        await api(`/api/playlists/${pl.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      } catch (err) {
        showToast(err.message);
      }
    };
    div.querySelector('[data-act="delete"]').onclick = async () => {
      if (!confirm(`Delete playlist "${pl.name}"?`)) return;
      try {
        await api(`/api/playlists/${pl.id}`, { method: "DELETE" });
      } catch (err) {
        showToast(err.message);
      }
    };
    plContainer.appendChild(div);
  });

  // Requests queue
  const reqHintEl = $("#requests-hint");
  if (reqHintEl) {
    const validReqs = (store.requests || []).filter((tid) => Boolean(store.tracks[tid]));
    if (validReqs.length === 0) {
      reqHintEl.textContent = "Injected into queue";
    } else {
      const reqRuntime = fmtTotalRuntime(validReqs, store.tracks);
      reqHintEl.textContent = reqRuntime
        ? `${validReqs.length} (${reqRuntime}) in queue`
        : `${validReqs.length} in queue`;
    }
  }
  const reqContainer = $("#requests-list");
  reqContainer.innerHTML = "";
  if (store.requests.length === 0) {
    reqContainer.innerHTML = `<div class="muted">No inserted songs. Click "+ Queue" or paste a URL above.</div>`;
  } else {
    store.requests.forEach((tid, idx) => {
      const reqTrack = store.tracks[tid];
      if (!reqTrack) return;
      const item = document.createElement("div");
      item.className = "req-item";
      item.draggable = true;
      item.innerHTML = `
        <span>⋮⋮ ${idx + 1}. ${escapeHtml(reqTrack.title)}${reqTrack.externalUrl || reqTrack.sourceUrl ? ` <span class="badge">URL</span>` : ""}</span>
        <button class="btn btn-small btn-ghost">✕</button>
      `;
      item.querySelector("button").onclick = () => api(`/api/requests/${idx}`, { method: "DELETE" });
      item.addEventListener("dragstart", () => (dragReqIndex = idx));
      item.addEventListener("dragover", (e) => e.preventDefault());
      item.addEventListener("drop", async (e) => {
        e.preventDefault();
        if (dragReqIndex === null || dragReqIndex === idx) return;
        const nextReqs = [...store.requests];
        const [moved] = nextReqs.splice(dragReqIndex, 1);
        nextReqs.splice(idx, 0, moved);
        dragReqIndex = null;
        await api("/api/requests/reorder", { method: "POST", body: JSON.stringify({ requests: nextReqs }) });
      });
      reqContainer.appendChild(item);
    });
  }

  // Main pane header
  const selPl = store.playlists[selectedPlaylistId];
  const headerTitles = {
    playlist: selPl?.name || "",
    library: "All Library Tracks",
    shuffle: "Play Queue",
    history: "Play History",
  };
  $("#selected-pl-name").textContent = headerTitles[currentTab] || "";
  $("#overlay-pl-name").textContent = selPl?.name || "this playlist";
  const badgeEl = $("#selected-pl-badge");
  if (currentTab === "playlist" && selPl?.id === store.activePlaylistId) {
    badgeEl.textContent = isActivelyPlaying ? "PLAYING" : "ACTIVE";
    badgeEl.className = "badge badge-ok";
  } else if (currentTab === "playlist" && selPl?.id === store.pendingPlaylistId) {
    badgeEl.textContent = "QUEUED NEXT";
    badgeEl.className = "badge badge-warn";
  } else {
    badgeEl.className = "badge hidden";
  }

  $("#norepeat-badge")?.classList.toggle("hidden", !store.noRepeat);
  const isPlaylistTab = currentTab === "playlist";
  const isLibraryTab = currentTab === "library";
  const showResetOrder = currentTab === "shuffle" && Boolean(store.shuffle);
  const showClearQueue = currentTab === "shuffle" && hasPlayQueueItems(store, appState);
  const showClearHistory = currentTab === "history" && Array.isArray(store.history) && store.history.length > 0;
  const showPaneActions = isPlaylistTab || isLibraryTab || showResetOrder || showClearQueue || showClearHistory;
  document.querySelector(".pane-actions")?.classList.toggle("hidden", !showPaneActions);
  $("#btn-load-pl")?.classList.toggle("hidden", !isPlaylistTab);
  $("#btn-queue-pl")?.classList.toggle("hidden", !isPlaylistTab);
  $("#btn-export-pl")?.classList.toggle("hidden", !isPlaylistTab);
  $("#sort-btn-group")?.classList.toggle("hidden", !(isPlaylistTab || isLibraryTab));
  $("#btn-scan-meta")?.classList.toggle("hidden", !(isPlaylistTab || isLibraryTab));
  $("#btn-add-files-label")?.classList.toggle("hidden", !(isPlaylistTab || isLibraryTab));
  $("#btn-reset-queue-order")?.classList.toggle("hidden", !showResetOrder);
  $("#btn-clear-queue")?.classList.toggle("hidden", !showClearQueue);
  $("#btn-clear-history")?.classList.toggle("hidden", !showClearHistory);
  const reqUrlInput = $("#req-url-input");
  if (reqUrlInput) {
    reqUrlInput.placeholder = appState.hasYouTubeSupport
      ? "Paste .mp3 / .mp4 / YouTube URL"
      : "Paste .mp3 / .mp4 URL";
  }

  const reqList = Array.isArray(store.requestList) ? store.requestList : [];
  const reqTabBtn = $("#tab-requests");
  if (reqTabBtn) {
    reqTabBtn.classList.toggle("hidden", reqList.length === 0);
    reqTabBtn.textContent = `Request List (${reqList.length})`;
  }
  if (currentTab === "requests" && reqList.length === 0) {
    currentTab = "playlist";
  }

  $("#tab-playlist").classList.toggle("active", currentTab === "playlist");
  $("#tab-library").classList.toggle("active", currentTab === "library");
  $("#tab-shuffle").classList.toggle("active", currentTab === "shuffle");
  $("#tab-history").classList.toggle("active", currentTab === "history");
  if (reqTabBtn) reqTabBtn.classList.toggle("active", currentTab === "requests");

  renderTrackList();
  if (appState.r2Stats) renderR2Stats(appState.r2Stats);
}

function fuzzyFieldScore(query, text) {
  if (!query || !text) return 0;
  const q = query.toLowerCase();
  const s = text.toLowerCase();
  if (s === q) return 100;
  if (s.startsWith(q)) return 85;
  const subIdx = s.indexOf(q);
  if (subIdx !== -1) {
    const atWordBoundary = subIdx === 0 || /[\s\-_([/]/.test(s[subIdx - 1]);
    return atWordBoundary ? 72 : 58;
  }
  // Fuzzy subsequence match
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let si = 0; si < s.length && qi < q.length; si++) {
    if (s[si] === q[qi]) {
      qi++;
      consecutive++;
      score += 2 + Math.min(consecutive, 4);
    } else {
      consecutive = 0;
    }
  }
  if (qi < q.length) return 0;
  return Math.min(50, Math.round((score / (q.length * 5)) * 45) + 5);
}

function rankTrackForQuery(t, query) {
  const titleScore = fuzzyFieldScore(query, t.title) * 4;
  const artistScore = fuzzyFieldScore(query, t.artist) * 3;
  const albumScore = fuzzyFieldScore(query, t.album) * 2;
  const genreScore = fuzzyFieldScore(query, t.genre) * 1;
  return Math.max(titleScore, artistScore, albumScore, genreScore) +
    (titleScore + artistScore + albumScore + genreScore) * 0.05;
}

function fmtPlayedAt(ts) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const timeStr = new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (diffSec < 60) return `Just now (${timeStr})`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago (${timeStr})`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago (${timeStr})`;
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" }) + ` ${timeStr}`;
}

function fmtBytesGb(bytes) {
  const gb = (Number(bytes) || 0) / (1024 * 1024 * 1024);
  if (gb >= 0.01) return `${gb.toFixed(2)} GB`;
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

/** Renders the Request List tab with copy-URL click and right-click actions. */
function renderRequestListView() {
  const { store } = appState;
  const listEl = $("#track-list");
  listEl.innerHTML = "";
  const reqList = Array.isArray(store.requestList) ? store.requestList : [];
  const totalBytes = reqList.reduce((sum, it) => sum + (Number(it.fileSize) || 0), 0);

  $("#selected-pl-stats").textContent = `${reqList.length} / 50 tracks • ${fmtBytesGb(totalBytes)} / 8.00 GB`;

  if (reqList.length > 0) {
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;";
    bar.innerHTML = `<span class="muted" style="font-size:12px;">Click a track to copy its Request URL</span><button class="btn btn-small btn-ghost" id="btn-clear-request-list">Clear Request List</button>`;
    bar.querySelector("#btn-clear-request-list").onclick = async () => {
      if (!confirm("Clear the Request List and purge uploaded request files from R2?")) return;
      try {
        await api("/api/request-list/clear", { method: "POST" });
        showToast("Cleared Request List.");
      } catch (err) {
        showToast(err.message);
      }
    };
    listEl.appendChild(bar);
  }

  if (reqList.length === 0) {
    listEl.innerHTML += `<div class="muted" style="padding:24px;text-align:center;">Request List is empty.</div>`;
    return;
  }

  reqList.forEach((item, idx) => {
    const artHtml = item.artworkFile
      ? `<img class="track-art" src="/artwork/${encodeURIComponent(item.artworkFile)}" alt="" loading="lazy" />`
      : `<div class="art-fallback small">♫</div>`;
    const metaParts = [];
    if (item.artist) metaParts.push(item.artist);
    if (item.duration) metaParts.push(fmtTime(item.duration));
    if (item.fileSize) metaParts.push(fmtBytesGb(item.fileSize));

    const isPlayingReq = Boolean(
      item.publicUrl &&
      ((appState?.activeRequestPlayUrl && appState.activeRequestPlayUrl === item.publicUrl) ||
        (!store.nowPlaying && !store.localOnly && appState?.remoteTrack?.url === item.publicUrl))
    );

    const badgeInfo = isPlayingReq
      ? { cls: "badge-ok", text: "▶ Playing" }
      : item.status === "ready"
        ? { cls: "badge-ok", text: "Ready" }
        : item.status === "uploading"
          ? { cls: "badge-warn", text: "Uploading…" }
          : item.status === "error"
            ? { cls: "badge-err", text: "Error" }
            : { cls: "badge-played", text: "Standby" };

    const row = document.createElement("div");
    row.className = isPlayingReq ? "track-row playing" : "track-row";
    row.style.cursor = "pointer";
    row.title = item.publicUrl ? "Click to copy Request URL" : "Standby — click to upload & copy Request URL";
    row.innerHTML = `
      <span class="track-idx">${idx + 1}</span>
      ${artHtml}
      <div class="track-info">
        <div class="track-title">${escapeHtml(item.title)}</div>
        <div class="track-meta">${escapeHtml(metaParts.join(" • "))}</div>
      </div>
      <span class="badge ${badgeInfo.cls}">${badgeInfo.text}</span>
      <button class="btn btn-icon" data-act="rm-req-item" title="Remove from Request List">✕</button>
    `;

    row.onclick = async (e) => {
      if (e.target.closest("button")) return;
      try {
        let url = item.publicUrl;
        if (!url || item.status !== "ready") {
          showToast(`Uploading "${item.title}" for request...`);
          const res = await api("/api/request-list/ensure", {
            method: "POST",
            body: JSON.stringify({ id: item.id }),
          });
          url = res.publicUrl;
        }
        await navigator.clipboard.writeText(url);
        showToast(`Copied Request URL for "${item.title}" to clipboard!`);
      } catch (err) {
        showToast(err.message);
      }
    };

    row.querySelector('[data-act="rm-req-item"]').onclick = async (e) => {
      e.stopPropagation();
      try {
        await api("/api/request-list/remove", {
          method: "POST",
          body: JSON.stringify({ id: item.id }),
        });
      } catch (err) {
        showToast(err.message);
      }
    };

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openRequestListContextMenu(e, item);
    };

    listEl.appendChild(row);
  });
}

/** Renders the Play History tab with search filtering and re-queue actions. */
function renderHistoryList() {
  const { store } = appState;
  const listEl = $("#track-list");
  listEl.innerHTML = "";
  const history = Array.isArray(store.history) ? store.history : [];
  const q = searchQuery.trim();
  const indexedHistory = history.map((h, origIdx) => ({ h, origIdx }));
  const filtered = q
    ? indexedHistory.filter(({ h }) => rankTrackForQuery(h, q) > 0)
    : indexedHistory;

  $("#selected-pl-stats").textContent = q
    ? `Showing ${filtered.length} of ${history.length} played songs`
    : `${history.length} played song(s)`;

  if (filtered.length === 0) {
    listEl.innerHTML += `<div class="muted" style="padding:24px;text-align:center;">${
      q ? `No history entries match "${escapeHtml(q)}".` : "No songs played yet."
    }</div>`;
    return;
  }

  filtered.forEach(({ h, origIdx }, idx) => {
    const existsInLib = Boolean(store.tracks[h.trackId]);
    const artHtml = h.artworkFile
      ? `<img class="track-art" src="/artwork/${encodeURIComponent(h.artworkFile)}" alt="" loading="lazy" />`
      : `<div class="art-fallback small">♫</div>`;
    const metaParts = [];
    if (h.artist) metaParts.push(h.artist);
    if (h.playlistName) metaParts.push(h.playlistName);
    if (h.duration) metaParts.push(fmtTime(h.duration));
    metaParts.push(fmtPlayedAt(h.playedAt));

    const row = document.createElement("div");
    row.className = "track-row";
    row.innerHTML = `
      <span class="track-idx">${idx + 1}</span>
      ${artHtml}
      <div class="track-main">
        <div class="track-title">${escapeHtml(h.title)}</div>
        <div class="track-sub">${escapeHtml(metaParts.join(" · "))}</div>
      </div>
      <div>${existsInLib ? bufferBadge(h.trackId, { showSkipped: false }) : `<span class="badge">Removed</span>`}</div>
      <div class="track-actions">
        ${
          existsInLib
            ? `<button class="btn btn-small btn-primary" data-act="play" title="Play again">▶</button>
               <button class="btn btn-small btn-secondary" data-act="req" title="Insert into Play Queue">+ Queue</button>`
            : ""
        }
        <button class="btn btn-small btn-ghost" data-act="del-hist" title="Remove from history">✕</button>
      </div>
    `;
    row.querySelector('[data-act="del-hist"]').onclick = () =>
      api(`/api/history/${origIdx}`, { method: "DELETE" }).catch((e) => showToast(e.message));
    if (existsInLib) {
      row.querySelector('[data-act="play"]').onclick = () =>
        api("/api/playback/play", { method: "POST", body: JSON.stringify({ trackId: h.trackId }) }).catch((e) =>
          showToast(e.message)
        );
      row.querySelector('[data-act="req"]').onclick = async () => {
        const res = await api("/api/requests", { method: "POST", body: JSON.stringify({ trackId: h.trackId, position: "end" }) });
        showToast(res.bumped ? `Bumped "${h.title}" to top of Play Queue` : `Inserted "${h.title}" into Play Queue`);
      };
    }
    listEl.appendChild(row);
  });
}

/**
 * Updates the selected-tracks cumulative runtime pill in the tab bar.
 * Shown only when 2 or more valid tracks are highlighted outside Play History.
 */
/** Updates the selected-tracks count and cumulative runtime pill. */
function updateSelectionSummary() {
  const wrapEl = $("#selection-summary");
  const textEl = $("#selection-summary-text");
  if (!wrapEl || !textEl) return;

  const tracksMap = appState?.store?.tracks || {};
  const validIds = [...selectedTrackIds].filter((tid) => Boolean(tracksMap[tid]));
  if (currentTab === "history" || validIds.length < 2) {
    wrapEl.classList.add("hidden");
    return;
  }

  const runtimeStr = fmtTotalRuntime(validIds, tracksMap);
  textEl.textContent = runtimeStr
    ? `${validIds.length} selected · ${runtimeStr}`
    : `${validIds.length} selected`;
  wrapEl.classList.remove("hidden");
}

/** Renders the active tab's track list (Playlist, Library, Play Queue, History, or Request List). */
function renderTrackList({ force = false } = {}) {
  updateSelectionSummary();
  if (currentTab === "history") {
    lastTrackListSignature = "";
    if (trackListObserver) trackListObserver.disconnect();
    renderHistoryList();
    return;
  }
  if (currentTab === "requests") {
    lastTrackListSignature = "";
    if (trackListObserver) trackListObserver.disconnect();
    renderRequestListView();
    return;
  }

  const { store } = appState;
  const listEl = $("#track-list");

  const selPl = store.playlists[selectedPlaylistId];
  let rawTrackIds = [];
  let queueRowMeta = null;
  if (currentTab === "library") {
    rawTrackIds = Object.keys(store.tracks).filter((id) => !store.tracks[id]?.ephemeral);
    if (librarySortMode) {
      rawTrackIds = sortTrackIds(rawTrackIds, librarySortMode, store.tracks);
    }
  } else if (currentTab === "shuffle") {
    const activePl = store.playlists[store.activePlaylistId];
    const reqIds = Array.isArray(store.requests) ? store.requests : [];
    const reqDelays = Array.isArray(store.requestDelays) ? store.requestDelays : [];
    const localPlayed = new Set(appState.localPlayedTrackIds || []);
    const queueRemoved = new Set(appState.queueRemovedIds || []);
    const historyPlayed = new Set((store.history || []).map((h) => h.trackId));
    const isPlayed = (id) =>
      queueRemoved.has(id) ||
      (store.noRepeat && (historyPlayed.has(id) || (store.localOnly && localPlayed.has(id))));

    let plQueue = [];
    if (store.shuffle) {
      const order = Array.isArray(store.shuffleOrder) ? store.shuffleOrder : [];
      const start = Math.max(0, store.shuffleIndex);
      plQueue = order.slice(start);
    } else if (activePl && Array.isArray(activePl.trackIds)) {
      const start = Math.max(0, store.currentIndex);
      plQueue = activePl.trackIds.slice(start);
      if (store.loopPlaylist && start > 0) {
        plQueue = plQueue.concat(activePl.trackIds.slice(0, start));
      }
    }

    const npTid = store.nowPlaying?.trackId || "";
    const filteredPlQueue = plQueue.filter((id, idx) => {
      if (idx === 0 && npTid && id === npTid) return true;
      return !isPlayed(id);
    });

    const plTail = npTid && filteredPlQueue[0] === npTid ? filteredPlQueue.slice(1) : filteredPlQueue;
    queueRowMeta = [];
    if (npTid) {
      rawTrackIds.push(npTid);
      queueRowMeta.push({ tid: npTid, isRequest: false, reqIdx: -1 });
    }
    let plPtr = 0;
    for (let rIdx = 0; rIdx < reqIds.length; rIdx++) {
      const rTid = reqIds[rIdx];
      if (!store.tracks[rTid]) continue;
      const wait = Math.max(0, Number(reqDelays[rIdx]) || 0);
      for (let waitIndex = 0; waitIndex < wait && plPtr < plTail.length; waitIndex++) {
        const pTid = plTail[plPtr++];
        rawTrackIds.push(pTid);
        queueRowMeta.push({ tid: pTid, isRequest: false, reqIdx: -1 });
      }
      rawTrackIds.push(rTid);
      queueRowMeta.push({ tid: rTid, isRequest: true, reqIdx: rIdx });
    }
    while (plPtr < plTail.length) {
      const pTid = plTail[plPtr++];
      rawTrackIds.push(pTid);
      queueRowMeta.push({ tid: pTid, isRequest: false, reqIdx: -1 });
    }
  } else {
    rawTrackIds = selPl?.trackIds || [];
  }

  const trimmedQuery = searchQuery.trim();
  const sig = [
    currentTab,
    selectedPlaylistId,
    trimmedQuery,
    librarySortMode || "",
    rawTrackIds.join(","),
    store.nowPlaying?.trackId || "",
    store.activePlaylistId,
    store.currentIndex,
    store.shuffle ? "1" : "0",
    store.loopPlaylist ? "1" : "0",
    store.shuffleIndex,
    store.noRepeat ? "1" : "0",
    (appState.skippedTrackIds || []).join(","),
    (appState.localPlayedTrackIds || []).join(","),
    (appState.queueRemovedIds || []).join(","),
    store.requests.join(","),
    (store.requestDelays || []).join(","),
    (store.history || []).length,
    store.history?.[0]?.playedAt || 0,
    JSON.stringify(appState.bufferStates || {}),
    Object.keys(store.tracks).length,
    rawTrackIds
      .map((tid) => {
        const trackObj = store.tracks[tid];
        return trackObj
          ? `${trackObj.id}:${trackObj.title}:${trackObj.artist || ""}:${trackObj.album || ""}:${trackObj.year || ""}:${trackObj.artworkFile || ""}:${trackObj.lyricsFile || ""}`
          : tid;
      })
      .join(","),
  ].join("|");

  if (!force && sig === lastTrackListSignature && listEl.children.length > 0) {
    return;
  }
  const contextKey = `${currentTab}|${selectedPlaylistId}|${trimmedQuery}`;
  const sameContext = contextKey === lastTrackListContextKey;
  const prevScrollTop = sameContext ? listEl.scrollTop : 0;
  const prevRenderedRows = sameContext ? listEl.querySelectorAll(".track-row").length : 0;

  lastTrackListSignature = sig;
  lastTrackListContextKey = contextKey;
  if (trackListObserver) trackListObserver.disconnect();
  listEl.innerHTML = "";

  if (rawTrackIds.length === 0) {
    $("#selected-pl-stats").textContent =
      currentTab === "library"
        ? "0 total local tracks"
        : currentTab === "shuffle"
          ? "0 in queue"
          : "0 tracks";
    let emptyMsg = "No tracks here yet. Drag &amp; drop MP3s anywhere or click Add Files!";
    if (currentTab === "shuffle") {
      const activePl = store.playlists[store.activePlaylistId];
      const historySet = new Set((store.history || []).map((entry) => entry.trackId));
      const allPlayedByNoRepeat =
        store.noRepeat &&
        activePl &&
        activePl.trackIds.length > 0 &&
        activePl.trackIds.every((tid) => historySet.has(tid) || !store.tracks[tid]);
      emptyMsg = allPlayedByNoRepeat
        ? `All ${activePl.trackIds.length} track(s) in "${escapeHtml(activePl.name)}" are already in Play History (No Repeat is ON). Turn off No Repeat or Clear History to play them again.`
        : "Play Queue is empty. Load or Queue a playlist, or + Queue a song to begin.";
    }
    listEl.innerHTML = `<div class="muted" style="padding:24px;text-align:center;">${emptyMsg}</div>`;
    return;
  }

  let items = rawTrackIds.map((tid, idx) => ({ tid, idx, score: 0 })).filter((x) => Boolean(store.tracks[x.tid]));
  if (trimmedQuery) {
    items = items
      .map((x) => ({ ...x, score: rankTrackForQuery(store.tracks[x.tid], trimmedQuery) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
  }

  const visibleIds = items.map((x) => x.tid);
  const runtimeStr = fmtTotalRuntime(visibleIds, store.tracks);
  const runtimeSuffix = runtimeStr ? ` · ${runtimeStr}` : "";

  $("#selected-pl-stats").textContent = trimmedQuery
    ? `Showing ${items.length} of ${rawTrackIds.length} tracks${runtimeSuffix}`
    : currentTab === "library"
      ? `${rawTrackIds.length} total local tracks${runtimeSuffix}`
      : currentTab === "shuffle"
        ? `${rawTrackIds.length} in queue${runtimeSuffix}`
        : `${rawTrackIds.length} tracks${runtimeSuffix}`;

  if (items.length === 0) {
    listEl.innerHTML = `<div class="muted" style="padding:24px;text-align:center;">No tracks match "${escapeHtml(trimmedQuery)}".</div>`;
    return;
  }

  const canDragReorder = (currentTab === "playlist" || currentTab === "shuffle") && !trimmedQuery;
  const hasNowPlayingAtZero =
    currentTab === "shuffle" && Boolean(store.nowPlaying?.trackId) && rawTrackIds[0] === store.nowPlaying.trackId;
  currentVisibleTrackIds = items.map((x) => x.tid);
  currentQueueRowMeta = currentTab === "shuffle" && queueRowMeta
    ? items.map((x) => ({ ...(queueRowMeta[x.idx] || { tid: x.tid, isRequest: false, reqIdx: -1 }), pinned: hasNowPlayingAtZero && x.idx === 0 }))
    : [];

  const updateRowSelectionClasses = () => {
    listEl.querySelectorAll(".track-row").forEach((el) => {
      el.classList.toggle("selected-row", selectedTrackIds.has(el.dataset.tid));
    });
    updateSelectionSummary();
  };

  const historySet = new Set((store.history || []).map((h) => h.trackId));
  let renderedCount = 0;

  const buildRow = ({ tid, idx }, visibleIdx) => {
    const track = store.tracks[tid];
    if (!track) return;
    const isPlaying =
      store.nowPlaying?.trackId === tid &&
      (currentTab === "library" ||
        (currentTab === "shuffle" && idx === 0 && store.nowPlaying?.trackId === tid) ||
        (selPl?.id === store.activePlaylistId && idx === store.currentIndex));

    const artHtml = track.artworkFile
      ? `<img class="track-art" src="/artwork/${encodeURIComponent(track.artworkFile)}" alt="" loading="lazy" />`
      : `<div class="art-fallback small">♫</div>`;
    const metaParts = [];
    if (track.artist) metaParts.push(track.artist);
    if (track.album) metaParts.push(track.album);
    if (track.year) metaParts.push(String(track.year));
    if (track.genre) metaParts.push(track.genre);
    if (!track.artist && !track.album) metaParts.push(track.filename);
    if (track.duration) metaParts.push(fmtTime(track.duration));
    if (track.size) metaParts.push(fmtSize(track.size));

    const isQueueRow = currentTab === "shuffle";
    const rowMeta = isQueueRow && queueRowMeta ? queueRowMeta[idx] : null;
    const isInsertedInQueue = Boolean(rowMeta?.isRequest);
    const isPinnedNowPlaying = isQueueRow && hasNowPlayingAtZero && idx === 0;
    const rowCanDrag = canDragReorder && !isPinnedNowPlaying;

    const row = document.createElement("div");
    row.className = `track-row${isPlaying ? " playing" : ""}${selectedTrackIds.has(tid) ? " selected-row" : ""}`;
    row.dataset.tid = tid;
    row.draggable = rowCanDrag || currentTab === "library";
    row.innerHTML = `
      <span class="track-idx">${idx + 1}</span>
      ${artHtml}
      <div class="track-main">
        <div class="track-title">${escapeHtml(track.title)}</div>
        <div class="track-sub">${escapeHtml(metaParts.join(" · "))}</div>
      </div>
      <div class="track-badges">
        ${isInsertedInQueue ? `<span class="badge badge-warn" title="Inserted song">Inserted</span>` : ""}
        ${!isQueueRow && historySet.has(tid) ? `<span class="badge badge-played" title="In Play History">Played</span>` : ""}
        ${bufferBadge(tid)}
      </div>
      <div class="track-actions">
        ${
          isQueueRow
            ? isPinnedNowPlaying
              ? `<button class="btn btn-small btn-ghost" style="visibility:hidden;" disabled aria-hidden="true">✕</button>`
              : `<button class="btn btn-small btn-ghost" data-act="remove-queue" title="Remove from queue">✕</button>`
            : `<button class="btn btn-small btn-primary" data-act="play" title="${currentTab === "playlist" ? "Play from here" : "Play immediately in BC"}">▶</button>
               <button class="btn btn-small btn-secondary" data-act="req" title="Insert into Play Queue">+ Queue</button>
               ${
                 currentTab === "playlist"
                   ? `<button class="btn btn-small btn-ghost" data-act="remove" title="Remove from playlist">✕</button>`
                   : `<button class="btn btn-small btn-secondary" data-act="add-pl" title="Add to selected playlist">+ Playlist</button>
                      <button class="btn btn-small btn-danger btn-hold" data-act="del-lib" title="Hold briefly to delete from library">🗑</button>`
               }`
        }
      </div>
    `;

    row.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      if (e.shiftKey) {
        const anchor = lastSelectedVisibleIdx !== null ? lastSelectedVisibleIdx : visibleIdx;
        const start = Math.min(anchor, visibleIdx);
        const end = Math.max(anchor, visibleIdx);
        if (!e.ctrlKey && !e.metaKey) selectedTrackIds.clear();
        for (let rangeIndex = start; rangeIndex <= end; rangeIndex++) {
          selectedTrackIds.add(currentVisibleTrackIds[rangeIndex]);
        }
      } else if (e.ctrlKey || e.metaKey) {
        if (selectedTrackIds.has(tid)) selectedTrackIds.delete(tid);
        else selectedTrackIds.add(tid);
        lastSelectedVisibleIdx = visibleIdx;
      } else {
        selectedTrackIds = new Set([tid]);
        lastSelectedVisibleIdx = visibleIdx;
      }
      updateRowSelectionClasses();
      if (appState?.store && !appState.store.nowPlaying) {
        syncLyricsForNowPlaying(appState.store);
      }
    });

    const playRowTrack = async () => {
      try {
        if (currentTab === "shuffle") {
          if (isPinnedNowPlaying) return;
          await api("/api/queue/jump", {
            method: "POST",
            body: JSON.stringify({
              trackId: tid,
              isRequest: Boolean(rowMeta?.isRequest),
              reqIdx: rowMeta?.reqIdx ?? -1,
            }),
          });
        } else if (currentTab === "playlist") {
          await api("/api/playback/play", {
            method: "POST",
            body: JSON.stringify({ playlistId: selPl.id, index: idx }),
          });
        } else {
          await api("/api/playback/play", { method: "POST", body: JSON.stringify({ trackId: tid }) });
        }
      } catch (err) {
        showToast(err.message);
      }
    };

    row.ondblclick = (e) => {
      if (e.target.closest("button")) return;
      playRowTrack();
    };

    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!selectedTrackIds.has(tid)) {
        selectedTrackIds = new Set([tid]);
        lastSelectedVisibleIdx = visibleIdx;
        updateRowSelectionClasses();
      }
      openTrackContextMenu(e, { track: t, index: idx, playlist: selPl });
    });

    const playBtn = row.querySelector('[data-act="play"]');
    if (playBtn) {
      playBtn.onclick = playRowTrack;
    }

    const reqBtn = row.querySelector('[data-act="req"]');
    if (reqBtn) {
      reqBtn.onclick = async () => {
        reqBtn.classList.remove("shining");
        void reqBtn.offsetWidth; // restart shine animation
        reqBtn.classList.add("shining", "btn-flash-ok");
        setTimeout(() => reqBtn.classList.remove("shining", "btn-flash-ok"), 550);
        try {
          const res = await api("/api/requests", { method: "POST", body: JSON.stringify({ trackId: tid, position: "end" }) });
          showToast(res.bumped ? `Bumped "${track.title}" to top of Play Queue` : `Inserted "${track.title}" into Play Queue`);
        } catch (err) {
          showToast(err.message);
        }
      };
    }

    const rmQueueBtn = row.querySelector('[data-act="remove-queue"]');
    if (rmQueueBtn) {
      rmQueueBtn.onclick = async () => {
        await api("/api/queue/remove", {
          method: "POST",
          body: JSON.stringify({
            trackId: tid,
            isRequest: Boolean(rowMeta?.isRequest),
            reqIdx: rowMeta?.reqIdx ?? -1,
          }),
        });
      };
    }

    if (currentTab === "playlist" || currentTab === "library" || currentTab === "shuffle") {
      if (currentTab === "playlist") {
        row.querySelector('[data-act="remove"]').onclick = async () => {
          const nextIds = [...selPl.trackIds];
          nextIds.splice(idx, 1);
          await api(`/api/playlists/${selPl.id}`, { method: "PATCH", body: JSON.stringify({ trackIds: nextIds }) });
        };
      } else if (currentTab === "library") {
        row.querySelector('[data-act="add-pl"]').onclick = async () => {
          if (!selPl) return;
          if (selPl.trackIds.includes(tid)) {
            showToast(`"${track.title}" is already in ${selPl.name}`);
            return;
          }
          const nextIds = [...selPl.trackIds, tid];
          await api(`/api/playlists/${selPl.id}`, { method: "PATCH", body: JSON.stringify({ trackIds: nextIds }) });
          showToast(`Added "${track.title}" to ${selPl.name}`);
        };
        const delLibBtn = row.querySelector('[data-act="del-lib"]');
        if (delLibBtn) {
          delLibBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
          delLibBtn.addEventListener("click", (e) => e.stopPropagation());
          wireHoldButton(delLibBtn, {
            shortHint: `Hold 🗑 briefly to delete "${track.title}" from library.`,
            onHold: async () => {
              try {
                await api(`/api/tracks/${tid}`, { method: "DELETE" });
                showToast(`Deleted "${track.title}" from library.`);
              } catch (err) {
                showToast(err.message);
              }
            },
          });
        }
      }

      row.addEventListener("dragstart", (e) => {
        dragTrackIndex = rowCanDrag ? idx : null;
        dragTrackIds =
          selectedTrackIds.has(tid) && selectedTrackIds.size > 1
            ? currentVisibleTrackIds.filter((id) => selectedTrackIds.has(id))
            : [tid];
        row.classList.add("dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "copyMove";
          e.dataTransfer.setData("text/plain", String(idx));
        }
      });
      row.addEventListener("dragenter", (e) => {
        if (!rowCanDrag || dragTrackIndex === null) return;
        e.preventDefault();
        row.classList.add("drag-target");
      });
      row.addEventListener("dragover", (e) => {
        if (!rowCanDrag || dragTrackIndex === null) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        row.classList.add("drag-target");
      });
      row.addEventListener("dragleave", (e) => {
        if (!row.contains(e.relatedTarget)) row.classList.remove("drag-target");
      });
      row.addEventListener("drop", async (e) => {
        row.classList.remove("drag-target");
        if (!rowCanDrag) return;
        const fromIdx =
          dragTrackIndex !== null
            ? dragTrackIndex
            : Number.parseInt(e.dataTransfer?.getData("text/plain") || "", 10);
        if (!Number.isInteger(fromIdx) || fromIdx === idx) return;
        e.preventDefault();
        e.stopPropagation();
        dragTrackIndex = null;
        dragTrackIds = null;
        if (currentTab === "shuffle") {
          const offset = hasNowPlayingAtZero ? 1 : 0;
          const upcoming = (queueRowMeta || []).slice(offset).map((m) => ({
            tid: m.tid,
            isRequest: Boolean(m.isRequest),
          }));
          const fromUp = fromIdx - offset;
          const toUp = idx - offset;
          if (fromUp < 0 || toUp < 0 || fromUp >= upcoming.length || toUp >= upcoming.length) return;
          const [moved] = upcoming.splice(fromUp, 1);
          upcoming.splice(toUp, 0, moved);
          await api("/api/queue/reorder", {
            method: "POST",
            body: JSON.stringify({ items: upcoming }),
          });
        } else {
          const nextIds = [...selPl.trackIds];
          const [moved] = nextIds.splice(fromIdx, 1);
          nextIds.splice(idx, 0, moved);
          await api(`/api/playlists/${selPl.id}`, { method: "PATCH", body: JSON.stringify({ trackIds: nextIds }) });
        }
      });
      row.addEventListener("dragend", () => {
        dragTrackIndex = null;
        dragTrackIds = null;
        row.classList.remove("dragging");
        document
          .querySelectorAll(".track-row.drag-target, .pl-item.pl-drop-target")
          .forEach((el) => el.classList.remove("drag-target", "pl-drop-target"));
      });
    }

    return row;
  };

  let sentinel = null;
  const appendNextBatch = (batchSize = TRACK_PAGE_SIZE) => {
    if (sentinel) {
      sentinel.remove();
      sentinel = null;
    }
    if (trackListObserver) trackListObserver.disconnect();

    const end = Math.min(items.length, renderedCount + batchSize);
    const frag = document.createDocumentFragment();
    for (let rowIndex = renderedCount; rowIndex < end; rowIndex++) {
      const row = buildRow(items[rowIndex], rowIndex);
      if (row) frag.appendChild(row);
    }
    renderedCount = end;
    listEl.appendChild(frag);

    if (renderedCount < items.length) {
      const remaining = items.length - renderedCount;
      sentinel = document.createElement("div");
      sentinel.style.cssText = "padding:12px;text-align:center;";
      sentinel.innerHTML = `<button class="btn btn-small btn-secondary">Load more (${remaining} remaining)</button>`;
      sentinel.querySelector("button").onclick = appendNextBatch;
      listEl.appendChild(sentinel);

      if ("IntersectionObserver" in window) {
        trackListObserver = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              appendNextBatch();
            }
          },
          { rootMargin: "300px" }
        );
        trackListObserver.observe(sentinel);
      }
    }
  };

  const initialCount = Math.max(TRACK_PAGE_SIZE, prevRenderedRows);
  appendNextBatch(initialCount);
  if (sameContext && prevScrollTop > 0) {
    listEl.scrollTop = prevScrollTop;
  }
}

/** Activates, loads, or appends a playlist and notifies if No Repeat skips tracks. */
async function activatePlaylist(id, mode) {
  try {
    const res = await api(`/api/playlists/${id}/activate`, { method: "POST", body: JSON.stringify({ mode }) });
    const store = appState?.store;
    const pl = store?.playlists?.[id];
    let skippedCount = 0;
    const totalCount = Array.isArray(pl?.trackIds) ? pl.trackIds.length : 0;
    if (store?.noRepeat && totalCount > 0) {
      const historySet = new Set((store.history || []).map((entry) => entry.trackId));
      const localSet = new Set(appState?.localPlayedTrackIds || []);
      skippedCount = pl.trackIds.filter(
        (tid) => historySet.has(tid) || (store.localOnly && localSet.has(tid))
      ).length;
    }

    if (res.alreadyQueued) {
      currentTab = "shuffle";
      selectedTrackIds.clear();
      lastSelectedVisibleIdx = null;
      render();
      showToast(
        skippedCount > 0 && skippedCount === totalCount
          ? `No Repeat: all ${totalCount} track(s) in "${pl?.name || "playlist"}" are already in Play History.`
          : "Playlist is already loaded in Play Queue."
      );
    } else if (res.mode === "append") {
      currentTab = "shuffle";
      selectedTrackIds.clear();
      lastSelectedVisibleIdx = null;
      render();
      showToast(
        skippedCount > 0 && skippedCount === totalCount
          ? `No Repeat: all ${totalCount} track(s) in "${pl?.name || "playlist"}" are already in Play History.`
          : skippedCount > 0
            ? `Appended playlist to Play Queue (${skippedCount} skipped by No Repeat).`
            : "Appended playlist to Play Queue!"
      );
    } else if (res.mode === "queue") {
      currentTab = "shuffle";
      selectedTrackIds.clear();
      lastSelectedVisibleIdx = null;
      render();
      showToast(
        skippedCount > 0 && skippedCount === totalCount
          ? `No Repeat: all ${totalCount} track(s) in "${pl?.name || "playlist"}" are already in Play History.`
          : skippedCount > 0
            ? `Loaded playlist into Play Queue (${skippedCount} skipped by No Repeat).`
            : "Playlist loaded into Play Queue — arrange or shuffle, then press Play!"
      );
    } else if (res.mode === "after_current") {
      showToast("Current song will finish, then switch to this playlist!");
    } else {
      showToast("Switched playlist!");
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function uploadFiles(files) {
  const valid = [...files].filter((f) => /\.(mp3|mp4)$/i.test(f.name));
  if (valid.length === 0) {
    showToast("Please select .mp3 or .mp4 files.");
    return;
  }
  const statusEl = $("#upload-status");
  const isBulk = valid.length > 5;
  let addedCount = 0;
  let dupCount = 0;
  for (let fileIndex = 0; fileIndex < valid.length; fileIndex++) {
    const file = valid[fileIndex];
    statusEl.textContent = `Adding ${fileIndex + 1}/${valid.length}: ${file.name}…`;
    const qs = new URLSearchParams({
      filename: file.name,
      playlistId: selectedPlaylistId || "",
      ...(isBulk ? { bulk: "true" } : {}),
    });
    const res = await fetch(`/api/tracks/upload?${qs.toString()}`, {
      method: "POST",
      body: file,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || `Failed to add ${file.name}`);
    } else {
      const data = await res.json().catch(() => ({}));
      if (data.duplicate) dupCount++;
      else addedCount++;
    }
  }
  if (isBulk) {
    statusEl.textContent = "Finalizing batch…";
    await api("/api/tracks/upload-complete", { method: "POST", body: "{}" }).catch(() => {});
  }
  statusEl.textContent = "";
  if (dupCount > 0 && addedCount === 0) {
    showToast(`${dupCount} file(s) already in playlist`);
  } else if (dupCount > 0) {
    showToast(`Added ${addedCount} file(s) (${dupCount} already in playlist)`);
  } else {
    showToast(`Added ${addedCount} file(s)${isBulk ? " — click Scan Metadata to load tags/art" : ""}`);
  }
}

/** Plays the previous track via the backend playback API. */
function triggerPrevTrack() {
  return api("/api/playback/prev", { method: "POST" }).catch((e) => showToast(e.message));
}

/** Plays the next track via the backend playback API. */
function triggerNextTrack() {
  return api("/api/playback/next", { method: "POST" }).catch((e) => showToast(e.message));
}

/** Stops playback via the backend playback API. */
function triggerStopPlayback() {
  return api("/api/playback/stop", { method: "POST" }).catch((e) => showToast(e.message));
}

/** Pauses current playback if a track is active. */
async function pausePlayback() {
  if (!appState?.store?.nowPlaying) return;
  try {
    await api("/api/playback/pause", { method: "POST" });
  } catch (e) {
    showToast(e.message);
  }
}

/** Starts or resumes playback using the same selection/playlist rules as #btn-play. */
async function startOrResumePlayback() {
  const store = appState?.store;
  try {
    if (store?.nowPlaying) {
      await api("/api/playback/resume", { method: "POST" });
      return;
    }

    if (selectedTrackIds.size > 0) {
      const tid = currentVisibleTrackIds.find((id) => selectedTrackIds.has(id)) || [...selectedTrackIds][0];
      if (currentTab === "playlist" && selectedPlaylistId && store?.playlists?.[selectedPlaylistId]) {
        const idx = store.playlists[selectedPlaylistId].trackIds.indexOf(tid);
        if (idx >= 0) {
          await api("/api/playback/play", {
            method: "POST",
            body: JSON.stringify({ playlistId: selectedPlaylistId, index: idx }),
          });
          return;
        }
      }
      await api("/api/playback/play", {
        method: "POST",
        body: JSON.stringify({ trackId: tid }),
      });
      return;
    }

    if (
      currentTab === "shuffle" ||
      store?.shuffle ||
      (Array.isArray(store?.requests) && store.requests.length > 0)
    ) {
      await api("/api/playback/play", { method: "POST", body: JSON.stringify({}) });
      return;
    }

    const targetPlId =
      currentTab === "playlist" && selectedPlaylistId
        ? selectedPlaylistId
        : store?.activePlaylistId;
    const targetPl = targetPlId ? store?.playlists?.[targetPlId] : null;
    if (targetPl && targetPl.trackIds.length > 0) {
      await api("/api/playback/play", {
        method: "POST",
        body: JSON.stringify({ playlistId: targetPl.id, index: 0, skipPlayed: true }),
      });
      return;
    }

    if (currentVisibleTrackIds.length > 0) {
      await api("/api/playback/play", {
        method: "POST",
        body: JSON.stringify({ trackId: currentVisibleTrackIds[0] }),
      });
      return;
    }

    showToast("No tracks to play.");
  } catch (e) {
    showToast(e.message);
  }
}

/** Toggles between play/resume and pause depending on current playback state. */
async function togglePlayPause() {
  const store = appState?.store;
  const bcStatus = appState?.bcStatus;
  if (store?.nowPlaying && !isPlaybackPaused(store, bcStatus)) {
    return pausePlayback();
  }
  return startOrResumePlayback();
}

// Wire controls
$("#btn-prev").onclick = triggerPrevTrack;
$("#btn-next").onclick = triggerNextTrack;
$("#btn-play").onclick = togglePlayPause;
$("#btn-stop").onclick = triggerStopPlayback;

// Wire browser Media Session controls (OS/browser media popup & background media keys)
if ("mediaSession" in navigator) {
  const safeSetHandler = (action, fn) => {
    try {
      navigator.mediaSession.setActionHandler(action, fn);
    } catch {
      // Unsupported action in this browser
    }
  };
  safeSetHandler("play", startOrResumePlayback);
  safeSetHandler("pause", pausePlayback);
  safeSetHandler("previoustrack", triggerPrevTrack);
  safeSetHandler("nexttrack", triggerNextTrack);
  safeSetHandler("stop", triggerStopPlayback);
  safeSetHandler("seekto", (details) => {
    if (!appState?.store?.localOnly || !Number.isFinite(details?.seekTime)) return;
    localAudio.currentTime = Math.max(0, details.seekTime);
    syncMediaSession();
  });
}

// Wire hardware keyboard media keys whenever the SongBird tab is focused
window.addEventListener("keydown", (e) => {
  if (e.key === "MediaPlayPause") {
    e.preventDefault();
    togglePlayPause();
  } else if (e.key === "MediaTrackNext") {
    e.preventDefault();
    triggerNextTrack();
  } else if (e.key === "MediaTrackPrevious") {
    e.preventDefault();
    triggerPrevTrack();
  } else if (e.key === "MediaStop") {
    e.preventDefault();
    triggerStopPlayback();
  }
});

(() => {
  const bar = $("#np-progress-bar");
  if (!bar) return;
  const updateFromClientX = (clientX) => {
    const dur = getCurrentDurationSec();
    if (!(dur > 0)) return 0;
    const rect = bar.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    scrubTargetSec = ratio * dur;
    renderProgressBar(scrubTargetSec, dur);
    return scrubTargetSec;
  };
  bar.addEventListener("pointerdown", (e) => {
    const dur = getCurrentDurationSec();
    if (!(dur > 0) || !appState?.store?.nowPlaying) return;
    isScrubbing = true;
    bar.classList.add("scrubbing");
    bar.setPointerCapture?.(e.pointerId);
    updateFromClientX(e.clientX);
  });
  bar.addEventListener("pointermove", (e) => {
    if (!isScrubbing) return;
    updateFromClientX(e.clientX);
  });
  const finishScrub = async (e) => {
    if (!isScrubbing) return;
    const target = updateFromClientX(e.clientX);
    isScrubbing = false;
    bar.classList.remove("scrubbing");
    if (appState?.store?.localOnly) {
      localAudio.currentTime = target;
      updateActiveLyricHighlight();
    } else {
      await api("/api/playback/seek", {
        method: "POST",
        body: JSON.stringify({ timeSec: target }),
      }).catch((err) => showToast(err.message));
    }
  };
  bar.addEventListener("pointerup", finishScrub);
  bar.addEventListener("pointercancel", () => {
    isScrubbing = false;
    bar.classList.remove("scrubbing");
  });
})();
$("#btn-copy-np").onclick = async () => {
  const np = appState?.store?.nowPlaying;
  const rt = !np && !appState?.store?.localOnly ? appState?.remoteTrack : null;
  const title = np ? np.title : rt?.title || "";
  if (!title) return;
  const npTrack = np?.trackId ? appState?.store?.tracks?.[np.trackId] : null;
  const artist = np ? (np.artist || npTrack?.artist || "") : (rt?.artist || "");
  const text = artist ? `${artist} - ${title}` : title;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied "${text}"`);
  } catch {
    showToast(text);
  }
};

$("#btn-options").onclick = (e) => {
  e.stopPropagation();
  $("#room-bg-popover")?.classList.add("hidden");
  $("#options-popover").classList.toggle("hidden");
};
window.addEventListener("click", (e) => {
  if (!e.target.closest(".options-wrap")) {
    $("#options-popover")?.classList.add("hidden");
    $("#room-bg-popover")?.classList.add("hidden");
  }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("#options-popover")?.classList.add("hidden");
    $("#room-bg-popover")?.classList.add("hidden");
  }
});

$("#bc-client-select")?.addEventListener("change", async (e) => {
  const tabId = e.target.value;
  if (!tabId) return;
  try {
    await api("/api/bc/select", { method: "POST", body: JSON.stringify({ tabId }) });
    showToast("Switched active BondageClub character tab.");
  } catch (err) {
    showToast(err.message);
  }
});

$("#btn-room-bg")?.addEventListener("click", (e) => {
  e.stopPropagation();
  $("#options-popover")?.classList.add("hidden");
  $("#room-bg-popover")?.classList.toggle("hidden");
});

$("#room-bg-input")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    showToast("Uploading background to R2…");
    const resp = await fetch(`/api/room-background?filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || "Upload failed");
    showToast("Room background uploaded to R2! Click Apply to BC Room when ready.");
  } catch (err) {
    console.error("[SongBird] Room BG upload failed:", err);
    showToast(err.message);
  }
});

$("#btn-room-bg-apply")?.addEventListener("click", async () => {
  try {
    await api("/api/room-background/apply", { method: "POST" });
    showToast("Applied room background to BC!");
  } catch (err) {
    showToast(err.message);
  }
});

$("#btn-room-bg-clear")?.addEventListener("click", async () => {
  try {
    await api("/api/room-background", { method: "DELETE" });
    showToast("Cleared room background and deleted from R2.");
  } catch (err) {
    showToast(err.message);
  }
});

$("#chk-autodj").onchange = (e) => api("/api/playback/options", { method: "POST", body: JSON.stringify({ autoDj: e.target.checked }) });
$("#chk-loop").onchange = (e) => api("/api/playback/options", { method: "POST", body: JSON.stringify({ loopPlaylist: e.target.checked }) });
$("#chk-loop-track").onchange = (e) => api("/api/playback/options", { method: "POST", body: JSON.stringify({ loopTrack: e.target.checked }) });
$("#chk-norepeat").onchange = (e) => api("/api/playback/options", { method: "POST", body: JSON.stringify({ noRepeat: e.target.checked }) });
$("#chk-local-only").onchange = (e) => api("/api/playback/options", { method: "POST", body: JSON.stringify({ localOnly: e.target.checked }) });
/** Wires a hold-to-confirm interaction on a `.btn-hold` button. */
function wireHoldButton(btn, { holdMs = 600, shortHint = "Hold briefly to confirm.", onHold } = {}) {
  if (!btn) return;
  let holdTimer = null;
  let holdTriggered = false;

  const cancelHold = (notifyIfShort = false) => {
    const wasHolding = holdTimer !== null;
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    btn.classList.remove("holding");
    if (notifyIfShort && wasHolding && !holdTriggered) {
      showToast(shortHint);
    }
  };

  const startHold = () => {
    if (holdTimer !== null) return;
    holdTriggered = false;
    btn.classList.add("holding");
    holdTimer = setTimeout(async () => {
      holdTimer = null;
      holdTriggered = true;
      btn.classList.remove("holding");
      await onHold?.();
    }, holdMs);
  };

  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    startHold();
  });
  btn.addEventListener("pointerup", () => cancelHold(true));
  btn.addEventListener("pointerleave", () => cancelHold(false));
  btn.addEventListener("pointercancel", () => cancelHold(false));
  btn.addEventListener("keydown", (e) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      startHold();
    }
  });
  btn.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") {
      cancelHold(true);
    }
  });
}

wireHoldButton($("#btn-shuffle"), {
  shortHint: "Hold Shuffle briefly to shuffle the Play Queue.",
  onHold: async () => {
    try {
      const hasMultiSel = selectedTrackIds.size >= 2;
      const res = await api("/api/queue/shuffle", {
        method: "POST",
        body: JSON.stringify(hasMultiSel ? { trackIds: [...selectedTrackIds] } : {}),
      });
      showToast(
        res.shuffledCount
          ? `Shuffled ${res.shuffledCount} selected track(s) in Play Queue.`
          : "Shuffled upcoming Play Queue."
      );
    } catch (err) {
      showToast(err.message);
    }
  },
});

wireHoldButton($("#btn-reset-queue-order"), {
  shortHint: "Hold Reset Order briefly to restore playlist order.",
  onHold: async () => {
    try {
      await api("/api/queue/shuffle", { method: "POST", body: JSON.stringify({ reset: true }) });
      showToast("Restored Play Queue to playlist order.");
    } catch (err) {
      showToast(err.message);
    }
  },
});

wireHoldButton($("#btn-clear-queue"), {
  shortHint: "Hold Clear Queue briefly to clear the Play Queue.",
  onHold: async () => {
    try {
      selectedTrackIds.clear();
      await api("/api/queue/clear", { method: "POST" });
      showToast("Cleared Play Queue.");
    } catch (err) {
      showToast(err.message);
    }
  },
});

wireHoldButton($("#btn-clear-history"), {
  shortHint: "Hold Clear History briefly to clear play history.",
  onHold: async () => {
    try {
      await api("/api/history/clear", { method: "POST" });
      showToast("Cleared play history.");
    } catch (err) {
      showToast(err.message);
    }
  },
});
$("#chk-announce-public").onchange = (e) =>
  api("/api/playback/options", {
    method: "POST",
    body: JSON.stringify({ announceMode: e.target.checked ? "public" : "private" }),
  });
$("#chk-include-lyrics").onchange = (e) =>
  api("/api/playback/options", {
    method: "POST",
    body: JSON.stringify({ includeLyrics: e.target.checked }),
  });

$("#btn-scan-meta").onclick = async () => {
  const btn = $("#btn-scan-meta");
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = "Scanning…";
  try {
    const payload = {
      force: true,
      fetchOnline: true,
      playlistId: currentTab === "playlist" ? selectedPlaylistId : null,
    };
    if (selectedTrackIds.size > 0) {
      payload.trackIds = [...selectedTrackIds];
    }
    const res = await api("/api/metadata/scan", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    lastTrackListSignature = "";
    showToast(`Scanned metadata for ${res.scanned} track(s)`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
};

async function renameTrack(track) {
  const title = prompt("Rename track:", track.title);
  if (title && title.trim()) {
    lastTrackListSignature = "";
    await api(`/api/tracks/${track.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
  }
}

function closeContextMenu() {
  $("#track-context-menu")?.classList.add("hidden");
}

function showContextMenuAt(e, menu) {
  menu.classList.remove("hidden");
  const maxX = window.innerWidth - menu.offsetWidth - 8;
  const maxY = window.innerHeight - menu.offsetHeight - 8;
  menu.style.left = `${Math.max(8, Math.min(e.clientX, maxX))}px`;
  menu.style.top = `${Math.max(8, Math.min(e.clientY, maxY))}px`;
}

function openRequestListContextMenu(e, item) {
  const menu = $("#track-context-menu");
  menu.innerHTML = "";

  const addItem = (label, onClick, isDanger = false) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    if (isDanger) btn.className = "danger";
    btn.onclick = async () => {
      closeContextMenu();
      await onClick();
    };
    menu.appendChild(btn);
  };

  addItem("⏭ Move to Play Queue", async () => {
    try {
      await api("/api/requests", {
        method: "POST",
        body: JSON.stringify({ trackId: item.trackId, position: "end" }),
      });
      await api("/api/request-list/remove", {
        method: "POST",
        body: JSON.stringify({ id: item.id }),
      });
      showToast(`Moved "${item.title}" to Play Queue`);
    } catch (err) {
      showToast(err.message);
    }
  });

  addItem("✕ Remove", async () => {
    try {
      await api("/api/request-list/remove", {
        method: "POST",
        body: JSON.stringify({ id: item.id }),
      });
      showToast(`Removed "${item.title}" from Request List`);
    } catch (err) {
      showToast(err.message);
    }
  }, true);

  showContextMenuAt(e, menu);
}

function openTrackContextMenu(e, { track, index, playlist }) {
  const menu = $("#track-context-menu");
  menu.innerHTML = "";

  const targets = currentVisibleTrackIds.filter((id) => selectedTrackIds.has(id));
  if (targets.length === 0) targets.push(track.id);
  const multi = targets.length > 1;

  if (multi) {
    const hdr = document.createElement("div");
    hdr.className = "ctx-header";
    hdr.textContent = `${targets.length} tracks selected`;
    menu.appendChild(hdr);
  }

  const addItem = (label, onClick, isDanger = false) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    if (isDanger) btn.className = "danger";
    btn.onclick = async () => {
      closeContextMenu();
      await onClick();
    };
    menu.appendChild(btn);
  };

  const addSep = () => {
    const sep = document.createElement("div");
    sep.className = "ctx-sep";
    menu.appendChild(sep);
  };

  if (!multi) {
    addItem(currentTab === "playlist" ? "▶ Play from here (Now)" : "▶ Play Now", async () => {
      try {
        if (currentTab === "playlist" && playlist) {
          await api("/api/playback/play", {
            method: "POST",
            body: JSON.stringify({ playlistId: playlist.id, index }),
          });
        } else {
          await api("/api/playback/play", { method: "POST", body: JSON.stringify({ trackId: track.id }) });
        }
      } catch (err) {
        showToast(err.message);
      }
    });
    if (currentTab === "playlist" && playlist) {
      addItem("⏭ Play from here (After Current)", async () => {
        try {
          await api(`/api/playlists/${playlist.id}/activate`, {
            method: "POST",
            body: JSON.stringify({ mode: "after_current", index }),
          });
          showToast(`Will continue from "${track.title}" after current song`);
        } catch (err) {
          showToast(err.message);
        }
      });
    }
  }

  addItem(multi ? `+ Insert ${targets.length} into Queue` : "+ Insert into Queue", async () => {
    for (const tid of targets) {
      await api("/api/requests", { method: "POST", body: JSON.stringify({ trackId: tid, position: "end" }) });
    }
    showToast(multi ? `Inserted ${targets.length} tracks into Play Queue` : `Inserted "${track.title}" into Play Queue`);
  });

  if (appState?.config?.configured) {
    addItem(
      multi ? `🔗 Add ${targets.length} to Request List` : "🔗 Add to Request List",
      async () => {
        try {
          const res = await api("/api/request-list/add", {
            method: "POST",
            body: JSON.stringify(multi ? { trackIds: targets } : { trackId: track.id }),
          });
          if (!multi && res.item?.publicUrl) {
            await navigator.clipboard.writeText(res.item.publicUrl).catch(() => {});
            showToast(`Added "${track.title}" to Request List & copied URL!`);
          } else {
            showToast(
              multi
                ? `Added ${targets.length} tracks to Request List`
                : `Added "${track.title}" to Request List`,
            );
          }
        } catch (err) {
          showToast(err.message);
        }
      },
    );
  }

  if (!multi) {
    addItem("✎ Edit Metadata", () => openMetadataModal(track));
  }

  // Copy / Move to another playlist
  const store = appState?.store;
  const orderedPlIds = (
    Array.isArray(store?.playlistOrder) && store.playlistOrder.length
      ? store.playlistOrder
      : Object.keys(store?.playlists || {})
  ).filter((id) => Boolean(store?.playlists?.[id]));

  const otherPlIds =
    currentTab === "playlist" && playlist
      ? orderedPlIds.filter((id) => id !== playlist.id)
      : orderedPlIds;

  if (otherPlIds.length > 0) {
    const addPlaylistSubmenu = (label, move) => {
      addItem(label, () => {});
      // Replace click handler on last button to expand target playlists inline
      const triggerBtn = menu.lastElementChild;
      triggerBtn.onclick = (ev) => {
        ev.stopPropagation();
        menu.innerHTML = "";
        const hdr = document.createElement("div");
        hdr.className = "ctx-header";
        hdr.textContent = move
          ? `Move ${targets.length} track(s) to:`
          : `Copy ${targets.length} track(s) to:`;
        menu.appendChild(hdr);
        for (const targetId of otherPlIds) {
          const targetPl = store.playlists[targetId];
          addItem(`♫ ${targetPl.name}`, async () => {
            const res = await api("/api/playlists/transfer", {
              method: "POST",
              body: JSON.stringify({
                fromPlaylistId: currentTab === "playlist" ? playlist?.id : null,
                toPlaylistId: targetId,
                trackIds: targets,
                move,
              }),
            });
            if (move) selectedTrackIds.clear();
            const verb = move ? "Moved" : "Copied";
            showToast(
              res.skipped > 0
                ? `${verb} ${res.added} to ${targetPl.name} (${res.skipped} already there)`
                : `${verb} ${res.added} track(s) to ${targetPl.name}`
            );
          });
        }
      };
    };

    addSep();
    addPlaylistSubmenu("📋 Copy to Playlist ▸", false);
    if (currentTab === "playlist" && playlist) {
      addPlaylistSubmenu("➡ Move to Playlist ▸", true);
    }
  }

  addSep();
  if (currentTab === "playlist" && playlist) {
    addItem(
      multi ? `✕ Remove ${targets.length} from Playlist` : "✕ Remove from Playlist",
      async () => {
        const removeSet = new Set(targets);
        const nextIds = playlist.trackIds.filter((tid) => !removeSet.has(tid));
        selectedTrackIds.clear();
        await api(`/api/playlists/${playlist.id}`, {
          method: "PATCH",
          body: JSON.stringify({ trackIds: nextIds }),
        });
      },
      true
    );
  } else if (currentTab === "shuffle") {
    if (!multi && index >= 0 && index < currentQueueRowMeta.length - 1) {
      addItem("✕ Remove After", async () => {
        selectedTrackIds.clear();
        try {
          const res = await api("/api/queue/stop-here", {
            method: "POST",
            body: JSON.stringify({
              keepItems: currentQueueRowMeta.slice(0, index + 1),
              afterItems: currentQueueRowMeta.slice(index + 1),
            }),
          });
          showToast(
            res.loopTurnedOff
              ? `Removed tracks after "${track.title}" from Play Queue (Loop playlist turned off)`
              : `Removed tracks after "${track.title}" from Play Queue`
          );
        } catch (err) {
          showToast(err.message);
        }
      });
    }
    const queueTargets = currentQueueRowMeta.filter((m) => selectedTrackIds.has(m.tid) && !m.pinned);
    if (queueTargets.length > 0) {
      addItem(
        queueTargets.length > 1 ? `✕ Remove ${queueTargets.length} from Queue` : "✕ Remove from Queue",
        async () => {
          selectedTrackIds.clear();
          await api("/api/queue/remove", {
            method: "POST",
            body: JSON.stringify({
              items: queueTargets.map((m) => ({
                trackId: m.tid,
                isRequest: Boolean(m.isRequest),
                reqIdx: m.reqIdx ?? -1,
              })),
            }),
          });
          showToast(`Removed ${queueTargets.length} track(s) from Play Queue`);
        },
        true
      );
    }
  } else {
    addItem(
      multi ? `🗑 Delete ${targets.length} from Library` : "🗑 Delete from Library",
      async () => {
        const msg = multi
          ? `Delete ${targets.length} tracks from library?`
          : `Delete "${track.title}" from library?`;
        if (!confirm(msg)) return;
        selectedTrackIds.clear();
        await api("/api/tracks/batch-delete", {
          method: "POST",
          body: JSON.stringify({ trackIds: targets }),
        });
      },
      true
    );
  }

  showContextMenuAt(e, menu);
}

window.addEventListener("click", (e) => {
  if (
    !e.target.closest("#track-context-menu") &&
    !e.target.closest("#btn-export-pl") &&
    !e.target.closest("#btn-sort-pl")
  ) {
    closeContextMenu();
  }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeContextMenu();
});

function sortTrackIds(ids, mode, tracksMap) {
  const cmpStr = (a, b) =>
    String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
  const releaseKey = (t) => String(t.releaseDate || (t.year ? String(t.year) : "")).trim();

  return [...ids].sort((idA, idB) => {
    const a = tracksMap[idA] || {};
    const b = tracksMap[idB] || {};
    switch (mode) {
      case "title-asc":
        return cmpStr(a.title, b.title);
      case "title-desc":
        return cmpStr(b.title, a.title);
      case "artist-asc":
        return cmpStr(a.artist || "\uffff", b.artist || "\uffff") || cmpStr(a.album, b.album) || cmpStr(a.title, b.title);
      case "artist-desc":
        return cmpStr(b.artist || "", a.artist || "") || cmpStr(b.album, a.album) || cmpStr(b.title, a.title);
      case "album-asc":
        return cmpStr(a.album || "\uffff", b.album || "\uffff") || cmpStr(a.title, b.title);
      case "album-desc":
        return cmpStr(b.album || "", a.album || "") || cmpStr(b.title, a.title);
      case "release-desc": {
        const ra = releaseKey(a);
        const rb = releaseKey(b);
        if (!ra && !rb) return cmpStr(a.title, b.title);
        if (!ra) return 1;
        if (!rb) return -1;
        return rb.localeCompare(ra) || cmpStr(a.title, b.title);
      }
      case "release-asc": {
        const ra = releaseKey(a);
        const rb = releaseKey(b);
        if (!ra && !rb) return cmpStr(a.title, b.title);
        if (!ra) return 1;
        if (!rb) return -1;
        return ra.localeCompare(rb) || cmpStr(a.title, b.title);
      }
      case "added-asc":
        return (a.addedAt || 0) - (b.addedAt || 0);
      case "added-desc":
        return (b.addedAt || 0) - (a.addedAt || 0);
      default:
        return 0;
    }
  });
}

function updateSortButtonUI() {
  const dirBtn = $("#btn-sort-dir");
  if (!dirBtn) return;
  dirBtn.textContent = currentSortDir === "asc" ? "↑" : "↓";
  dirBtn.title = `Invert sort order (${currentSortDir === "asc" ? "Ascending" : "Descending"})`;
}

async function applySort(field, dir) {
  currentSortField = field;
  currentSortDir = dir;
  updateSortButtonUI();
  const mode = `${field}-${dir}`;
  const labels = {
    title: "Title",
    artist: "Artist",
    album: "Album",
    release: "Release Date",
    added: "Natural (Date Added)",
  };
  const arrow = dir === "asc" ? "↑" : "↓";

  if (currentTab === "library") {
    librarySortMode = mode;
    renderTrackList();
    showToast(`Sorted library: ${labels[field]} ${arrow}`);
    return;
  }
  const pl = appState?.store?.playlists?.[selectedPlaylistId];
  if (!pl) return;
  const sorted = sortTrackIds(pl.trackIds, mode, appState.store.tracks);
  await api(`/api/playlists/${pl.id}`, {
    method: "PATCH",
    body: JSON.stringify({ trackIds: sorted }),
  });
  showToast(`Sorted ${pl.name}: ${labels[field]} ${arrow}`);
}

$("#btn-sort-dir").onclick = () => {
  const nextDir = currentSortDir === "asc" ? "desc" : "asc";
  applySort(currentSortField, nextDir);
};

$("#btn-sort-pl").onclick = (e) => {
  e.stopPropagation();
  const menu = $("#track-context-menu");
  menu.innerHTML = "";
  const options = [
    ["title", "Title"],
    ["artist", "Artist"],
    ["album", "Album"],
    ["release", "Release Date"],
    ["added", "Natural (Date Added)"],
  ];

  for (const [field, label] of options) {
    const btn = document.createElement("button");
    const isCurrent = currentSortField === field;
    btn.textContent = isCurrent
      ? `${currentSortDir === "asc" ? "↑" : "↓"} ${label}`
      : `  ${label}`;
    btn.onclick = async () => {
      closeContextMenu();
      const nextDir = isCurrent
        ? currentSortDir === "asc"
          ? "desc"
          : "asc"
        : field === "release"
          ? "desc"
          : "asc";
      await applySort(field, nextDir);
    };
    menu.appendChild(btn);
  }

  menu.classList.remove("hidden");
  const rect = e.currentTarget.getBoundingClientRect();
  const maxX = window.innerWidth - menu.offsetWidth - 8;
  menu.style.left = `${Math.max(8, Math.min(rect.left, maxX))}px`;
  menu.style.top = `${rect.bottom + 4}px`;
};

function downloadTextFile(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$("#btn-export-pl").onclick = (e) => {
  e.stopPropagation();
  const pl = appState?.store?.playlists?.[selectedPlaylistId];
  if (!pl) return;
  const tracks = pl.trackIds.map((tid) => appState.store.tracks[tid]).filter(Boolean);
  const safeName = pl.name.replace(/[^a-zA-Z0-9._ -]/g, "_").trim() || "playlist";

  const formatShareName = (t) => (t.artist ? `${t.artist} - ${t.title}` : t.title);
  const mdText = `# ${pl.name}\n\n${tracks.map((t, i) => `${i + 1}. ${formatShareName(t)}`).join("\n")}\n`;
  const m3uText = `#EXTM3U\n#PLAYLIST:${pl.name}\n${tracks
    .map((t) => `#EXTINF:-1,${formatShareName(t)}\n${t.externalUrl || t.filename}`)
    .join("\n")}\n`;

  const menu = $("#track-context-menu");
  menu.innerHTML = "";
  const addOpt = (label, fn) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.onclick = () => {
      closeContextMenu();
      fn();
    };
    menu.appendChild(btn);
  };

  addOpt("📋 Copy Tracklist (Markdown)", async () => {
    await navigator.clipboard.writeText(mdText);
    showToast("Copied Markdown tracklist to clipboard!");
  });
  addOpt("⬇ Download .md (Markdown)", () => {
    downloadTextFile(`${safeName}.md`, mdText, "text/markdown;charset=utf-8");
  });
  addOpt("⬇ Download .m3u (Playlist)", () => {
    downloadTextFile(`${safeName}.m3u`, m3uText, "audio/x-mpegurl;charset=utf-8");
  });

  menu.classList.remove("hidden");
  const rect = e.currentTarget.getBoundingClientRect();
  const maxX = window.innerWidth - menu.offsetWidth - 8;
  menu.style.left = `${Math.max(8, Math.min(rect.left, maxX))}px`;
  menu.style.top = `${rect.bottom + 4}px`;
};

/** Returns true if another playlist already uses `name` (case-insensitive). */
function isPlaylistNameTaken(name, excludeId = null) {
  const normalized = String(name || "").trim().toLowerCase();
  if (!normalized) return false;
  return Object.values(appState?.store?.playlists || {}).some(
    (pl) => pl && pl.id !== excludeId && String(pl.name || "").trim().toLowerCase() === normalized
  );
}

/** Suggests a non-colliding playlist name such as "Name (2)". */
function suggestUniquePlaylistName(baseName, excludeId = null) {
  const clean = String(baseName || "Imported Playlist").trim().slice(0, 72) || "Imported Playlist";
  if (!isPlaylistNameTaken(clean, excludeId)) return clean;
  let suffixNumber = 2;
  while (isPlaylistNameTaken(`${clean} (${suffixNumber})`, excludeId)) suffixNumber++;
  return `${clean} (${suffixNumber})`;
}

/**
 * Prompts the user for a playlist name and re-prompts with a warning if the
 * chosen name is already taken by another playlist.
 */
function promptUniquePlaylistName(initialPrompt, defaultValue = "", excludeId = null) {
  let msg = initialPrompt;
  let value = defaultValue;
  while (true) {
    const raw = prompt(msg, value);
    if (raw === null) return null;
    const trimmed = raw.trim().slice(0, 80);
    if (!trimmed) return null;
    if (!isPlaylistNameTaken(trimmed, excludeId)) return trimmed;
    msg = `A playlist named "${trimmed}" already exists. Please choose a different name:`;
    value = suggestUniquePlaylistName(trimmed, excludeId);
  }
}

$("#btn-new-playlist").onclick = async () => {
  const name = promptUniquePlaylistName("New playlist name:");
  if (!name) return;
  try {
    const res = await api("/api/playlists", { method: "POST", body: JSON.stringify({ name }) });
    selectedPlaylistId = res.playlist.id;
    currentTab = "playlist";
    render();
  } catch (err) {
    showToast(err.message);
  }
};

$("#btn-import-m3u").onclick = () => {
  $("#m3u-file-input").value = "";
  $("#m3u-file-input").click();
};

$("#m3u-file-input").onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;

  try {
    const m3uContent = await file.text();
    const directiveMatch = m3uContent.match(/^#PLAYLIST:(.+)$/im);
    const fileBaseName = file.name.replace(/\.(m3u8?|txt)$/i, "").replace(/_/g, " ").trim();
    const rawDefault = (directiveMatch?.[1] || fileBaseName || "Imported Playlist").trim();

    const defaultName = suggestUniquePlaylistName(rawDefault);
    const promptMsg = isPlaylistNameTaken(rawDefault)
      ? `Playlist "${rawDefault}" already exists. Enter a name for the imported playlist:`
      : "Imported playlist name:";

    const name = promptUniquePlaylistName(promptMsg, defaultName);
    if (!name) return;

    const res = await api("/api/playlists/import-m3u", {
      method: "POST",
      body: JSON.stringify({ name, m3uContent }),
    });

    selectedPlaylistId = res.playlist.id;
    currentTab = "playlist";
    render();

    const unmatchedCount = Array.isArray(res.unmatched) ? res.unmatched.length : 0;
    showToast(
      unmatchedCount > 0
        ? `Imported "${res.playlist.name}" (${res.matchedCount} matched, ${unmatchedCount} not in library)`
        : `Imported "${res.playlist.name}" (${res.matchedCount} tracks)`
    );
  } catch (err) {
    showToast(`M3U import failed: ${err.message}`);
  }
};

$("#btn-load-pl").onclick = () => selectedPlaylistId && activatePlaylist(selectedPlaylistId, "load");
$("#btn-queue-pl").onclick = () => selectedPlaylistId && activatePlaylist(selectedPlaylistId, "append");

/** Formats a byte count cleanly in MB or GB for size warning prompts. */
function fmtUrlSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

async function submitRequestUrl(confirmLarge = false) {
  const input = $("#req-url-input");
  const btn = $("#btn-add-req-url");
  const url = input.value.trim();
  if (!url || btn.disabled) return;
  const prevLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Caching…";
  let shouldRetryConfirmed = false;
  try {
    const res = await api("/api/requests/url", {
      method: "POST",
      body: JSON.stringify({ url, confirmLarge }),
    });
    if (res.needsConfirm) {
      const sizeStr = fmtUrlSize(res.sizeBytes || 0);
      if (confirm(`This audio file is ${sizeStr} (over 200 MB).\n\nDownload and cache it to Cloudflare R2 anyway?`)) {
        shouldRetryConfirmed = true;
      }
      return;
    }
    input.value = "";
    showToast(
      res.movedFromRequestList
        ? res.bumped
          ? `Moved "${res.track?.title || "song"}" from Request List to top of queue`
          : `Moved "${res.track?.title || "song"}" from Request List into Inserted Songs`
        : res.bufferedToR2
          ? `Cached to R2 & queued "${res.track?.title || "URL"}"`
          : `Inserted "${res.track?.title || "URL"}" into Play Queue`
    );
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
  if (shouldRetryConfirmed) {
    await submitRequestUrl(true);
  }
}

$("#btn-add-req-url").onclick = () => submitRequestUrl(false);
$("#req-url-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    submitRequestUrl();
  }
});

$("#file-input").onchange = (e) => {
  if (e.target.files?.length) uploadFiles(e.target.files);
  e.target.value = "";
};

const fileDropOverlay = $("#file-drop-overlay");

function isInternalDrag() {
  return (
    dragTrackIndex !== null ||
    dragTrackIds !== null ||
    dragPlaylistIndex !== null ||
    dragReqIndex !== null
  );
}

function showFileOverlay() {
  fileDropOverlay?.classList.remove("hidden");
}

function hideFileOverlay() {
  fileDropOverlay?.classList.add("hidden");
}

$("#track-search").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  $("#btn-clear-search").classList.toggle("hidden", !searchQuery);
  renderTrackList();
});

$("#track-search").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && searchQuery) {
    searchQuery = "";
    e.target.value = "";
    $("#btn-clear-search").classList.add("hidden");
    renderTrackList();
  }
});

$("#btn-clear-search").onclick = () => {
  searchQuery = "";
  $("#track-search").value = "";
  $("#btn-clear-search").classList.add("hidden");
  renderTrackList();
};

function isFileDrag(e) {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  const arr = Array.from(types);
  return arr.includes("Files") || arr.includes("text/uri-list");
}

// Capture-phase window listeners guarantee external file drops never navigate/play in browser
window.addEventListener(
  "dragenter",
  (e) => {
    if (isInternalDrag()) return;
    if (isFileDrag(e)) {
      e.preventDefault();
      showFileOverlay();
    }
  },
  true
);

let dragClientX = null;
let dragClientY = null;
let dragScrollRaf = null;

/** Scrolls `container` smoothly when the dragged pointer nears its top or bottom edge. */
function scrollContainerNearEdge(container, { pointerX, pointerY, edgePx, maxStepPx, minStepPx = 0, maxRatio = 1.5 }) {
  if (!container) return;
  const rect = container.getBoundingClientRect();
  const inX = pointerX === null || (pointerX >= rect.left && pointerX <= rect.right);
  if (!inX) return;
  const resolvedEdge = typeof edgePx === "function" ? edgePx(rect) : edgePx;
  if (pointerY < rect.top + resolvedEdge) {
    const ratio = Math.min(maxRatio, Math.max(0.25, (rect.top + resolvedEdge - pointerY) / resolvedEdge));
    container.scrollTop -= Math.max(minStepPx, Math.round(maxStepPx * ratio));
  } else if (pointerY > rect.bottom - resolvedEdge) {
    const ratio = Math.min(maxRatio, Math.max(0.25, (pointerY - (rect.bottom - resolvedEdge)) / resolvedEdge));
    container.scrollTop += Math.max(minStepPx, Math.round(maxStepPx * ratio));
  }
}

/** Auto-scrolls the active list container and window while dragging near an edge. */
function stepDragAutoScroll() {
  dragScrollRaf = null;
  if (!isInternalDrag()) return;
  if (dragClientY !== null) {
    const pointerX = dragClientX;
    const pointerY = dragClientY;

    if (dragPlaylistIndex !== null) {
      scrollContainerNearEdge($("#playlists-list"), {
        pointerX,
        pointerY,
        edgePx: 75,
        maxStepPx: 14,
      });
    } else if (dragReqIndex !== null) {
      scrollContainerNearEdge($("#requests-list"), {
        pointerX,
        pointerY,
        edgePx: 65,
        maxStepPx: 12,
      });
    } else if (dragTrackIndex !== null || dragTrackIds !== null) {
      scrollContainerNearEdge($("#track-list"), {
        pointerX,
        pointerY,
        edgePx: (rect) => Math.max(150, Math.min(220, Math.round(rect.height * 0.22))),
        maxStepPx: 22,
        minStepPx: 4,
        maxRatio: 2.0,
      });
    }

    const winEdge = 90;
    if (pointerY < winEdge) {
      window.scrollBy(0, -16);
    } else if (pointerY > window.innerHeight - winEdge) {
      window.scrollBy(0, 16);
    }
  }

  dragScrollRaf = requestAnimationFrame(stepDragAutoScroll);
}

function stopDragAutoScroll() {
  dragClientX = null;
  dragClientY = null;
  if (dragScrollRaf) {
    cancelAnimationFrame(dragScrollRaf);
    dragScrollRaf = null;
  }
}

window.addEventListener("dragend", stopDragAutoScroll, true);
window.addEventListener("drop", stopDragAutoScroll, true);
window.addEventListener(
  "drag",
  (e) => {
    if (isInternalDrag() && (e.clientX > 0 || e.clientY > 0)) {
      dragClientX = e.clientX;
      dragClientY = e.clientY;
      if (!dragScrollRaf) {
        dragScrollRaf = requestAnimationFrame(stepDragAutoScroll);
      }
    }
  },
  true
);

window.addEventListener(
  "dragover",
  (e) => {
    if (isInternalDrag()) {
      e.preventDefault();
      dragClientX = e.clientX;
      dragClientY = e.clientY;
      if (!dragScrollRaf) {
        dragScrollRaf = requestAnimationFrame(stepDragAutoScroll);
      }
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    if (isFileDrag(e)) showFileOverlay();
  },
  true
);

fileDropOverlay?.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
});

fileDropOverlay?.addEventListener("dragleave", (e) => {
  if (e.target === fileDropOverlay && e.relatedTarget === null) {
    hideFileOverlay();
  }
});

window.addEventListener(
  "drop",
  (e) => {
    if (isInternalDrag()) return;
    e.preventDefault();
    e.stopPropagation();
    hideFileOverlay();
    if (e.dataTransfer?.files?.length) {
      uploadFiles(e.dataTransfer.files);
    }
  },
  true
);

window.addEventListener("blur", hideFileOverlay);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideFileOverlay();
});

$("#tab-playlist").onclick = () => { currentTab = "playlist"; selectedTrackIds.clear(); lastSelectedVisibleIdx = null; render(); };
$("#tab-library").onclick = () => { currentTab = "library"; selectedTrackIds.clear(); lastSelectedVisibleIdx = null; render(); };
$("#tab-shuffle").onclick = () => { currentTab = "shuffle"; selectedTrackIds.clear(); lastSelectedVisibleIdx = null; render(); };
$("#tab-history").onclick = () => { currentTab = "history"; selectedTrackIds.clear(); lastSelectedVisibleIdx = null; render(); };
$("#tab-requests").onclick = () => { currentTab = "requests"; selectedTrackIds.clear(); lastSelectedVisibleIdx = null; render(); };
$("#btn-clear-selection").onclick = () => {
  selectedTrackIds.clear();
  lastSelectedVisibleIdx = null;
  document.querySelectorAll("#track-list .track-row.selected-row").forEach((el) => el.classList.remove("selected-row"));
  updateSelectionSummary();
};

// Settings modal
$("#btn-settings").onclick = () => {
  const cfg = appState?.config || {};
  const form = $("#settings-form");
  form.r2AccountId.value = cfg.r2AccountId || "";
  form.r2AccessKeyId.value = cfg.r2AccessKeyId || "";
  form.r2SecretAccessKey.value = cfg.hasSecretKey ? "••••••••" : "";
  form.r2Bucket.value = cfg.r2Bucket || "";
  form.r2PublicUrl.value = cfg.r2PublicUrl || "";
  form.cfAnalyticsToken.value = cfg.hasAnalyticsToken ? "••••••••" : "";
  form.bufferSize.value = cfg.bufferSize || 7;
  form.graceSeconds.value = cfg.graceSeconds || 45;
  $("#settings-feedback").classList.add("hidden");
  $("#settings-modal").classList.remove("hidden");
};
$("#btn-close-settings").onclick = () => $("#settings-modal").classList.add("hidden");
$("#btn-about").onclick = () => $("#about-modal")?.classList.remove("hidden");
$("#btn-close-about").onclick = () => $("#about-modal")?.classList.add("hidden");
$("#about-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "about-modal") $("#about-modal").classList.add("hidden");
});

let editingMetaTrackId = "";
function updateMetadataArtPreview(artworkFile) {
  const img = $("#meta-art-preview");
  const fb = $("#meta-art-fallback");
  const rm = $("#btn-remove-meta-art");
  if (artworkFile) {
    img.src = `/artwork/${encodeURIComponent(artworkFile)}?t=${Date.now()}`;
    img.classList.remove("hidden");
    fb.classList.add("hidden");
    rm.classList.remove("hidden");
  } else {
    img.classList.add("hidden");
    fb.classList.remove("hidden");
    rm.classList.add("hidden");
  }
}

function openMetadataModal(track) {
  if (!track) return;
  editingMetaTrackId = track.id;
  const form = $("#metadata-form");
  form.title.value = track.title || "";
  form.artist.value = track.artist || "";
  form.album.value = track.album || "";
  form.genre.value = track.genre || "";
  form.year.value = track.year || "";
  form.releaseDate.value = track.releaseDate || "";
  const infoParts = [];
  if (track.filename) infoParts.push(track.filename);
  if (track.duration) infoParts.push(fmtTime(track.duration));
  if (track.size) infoParts.push(fmtSize(track.size));
  $("#meta-file-info").textContent = infoParts.join(" · ");
  updateMetadataArtPreview(track.artworkFile || "");
  $("#metadata-modal").classList.remove("hidden");
  form.title.focus();
}

$("#meta-art-input")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file || !editingMetaTrackId) return;
  try {
    const resp = await fetch(
      `/api/tracks/${encodeURIComponent(editingMetaTrackId)}/artwork?filename=${encodeURIComponent(file.name)}`,
      {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      }
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || "Artwork upload failed");
    lastTrackListSignature = "";
    updateMetadataArtPreview(data.artworkFile);
    showToast("Artwork updated!");
  } catch (err) {
    showToast(err.message);
  }
});

$("#btn-remove-meta-art")?.addEventListener("click", async () => {
  if (!editingMetaTrackId) return;
  try {
    await api(`/api/tracks/${encodeURIComponent(editingMetaTrackId)}/artwork`, { method: "DELETE" });
    lastTrackListSignature = "";
    updateMetadataArtPreview("");
    showToast("Artwork removed. Click Fetch Online to re-fetch.");
  } catch (err) {
    showToast(err.message);
  }
});

$("#btn-close-metadata").onclick = () => $("#metadata-modal").classList.add("hidden");
$("#metadata-modal").onclick = (e) => {
  if (e.target.id === "metadata-modal") $("#metadata-modal").classList.add("hidden");
};

$("#btn-fetch-meta").onclick = async () => {
  if (!editingMetaTrackId) return;
  const form = $("#metadata-form");
  const btn = $("#btn-fetch-meta");
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "Fetching…";
  try {
    const res = await api(`/api/tracks/${encodeURIComponent(editingMetaTrackId)}/fetch-metadata`, {
      method: "POST",
      body: JSON.stringify({
        title: form.title.value.trim(),
        artist: form.artist.value.trim(),
      }),
    });
    if (!res.found || !res.meta) {
      showToast("No online metadata found for this track.");
      return;
    }
    if (!form.artist.value.trim() && res.meta.artist) form.artist.value = res.meta.artist;
    if (res.meta.album) form.album.value = res.meta.album;
    if (res.meta.genre) form.genre.value = res.meta.genre;
    if (res.meta.year) form.year.value = res.meta.year;
    if (res.meta.releaseDate) form.releaseDate.value = res.meta.releaseDate;
    if (res.meta.artworkFile) updateMetadataArtPreview(res.meta.artworkFile);
    lastTrackListSignature = "";
    showToast("Fetched metadata & artwork! Click Save Metadata to keep.");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
};

$("#metadata-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!editingMetaTrackId) return;
  const form = e.target;
  const title = form.title.value.trim();
  if (!title) {
    showToast("Title cannot be empty.");
    return;
  }
  try {
    await api(`/api/tracks/${encodeURIComponent(editingMetaTrackId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        title,
        artist: form.artist.value.trim(),
        album: form.album.value.trim(),
        genre: form.genre.value.trim(),
        year: form.year.value.trim(),
        releaseDate: form.releaseDate.value.trim(),
      }),
    });
    $("#metadata-modal").classList.add("hidden");
    showToast("Metadata saved!");
  } catch (err) {
    showToast(err.message);
  }
};

$("#settings-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const payload = {
    r2AccountId: form.r2AccountId.value.trim(),
    r2AccessKeyId: form.r2AccessKeyId.value.trim(),
    r2SecretAccessKey: form.r2SecretAccessKey.value.trim(),
    r2Bucket: form.r2Bucket.value.trim(),
    r2PublicUrl: form.r2PublicUrl.value.trim(),
    cfAnalyticsToken: form.cfAnalyticsToken.value.trim(),
    bufferSize: Number(form.bufferSize.value),
    graceSeconds: Number(form.graceSeconds.value),
  };
  await api("/api/config", { method: "POST", body: JSON.stringify(payload) });
  showToast("Settings saved!");
  $("#settings-modal").classList.add("hidden");
  refreshR2Stats();
};

$("#btn-test-r2").onclick = async () => {
  const fb = $("#settings-feedback");
  fb.className = "feedback";
  fb.textContent = "Testing R2 connection…";
  fb.classList.remove("hidden");
  try {
    const res = await api("/api/config/test", { method: "POST" });
    fb.className = "feedback ok";
    fb.textContent = res.message;
  } catch (err) {
    fb.className = "feedback err";
    fb.textContent = err.message;
  }
};

$("#btn-purge-r2").onclick = async () => {
  if (!confirm("Delete all SongBird & Request List files from R2 and clear the Request List?\n\nQueued songs will re-cache automatically when played.")) return;
  try {
    const res = await api("/api/buffer/purge", { method: "POST" });
    showToast(`Purged ${res.deleted} file(s) from R2 and cleared the Request List.`);
  } catch (err) {
    showToast(err.message);
  }
};

// Collapsible Lyrics Panel & Synced Lyrics
let lyricsOpen = localStorage.getItem("sb_lyrics_open") !== "false";
let loadedLyricsTrackId = "";
let loadedLyricsRaw = "";
let parsedLyrics = { synced: false, lines: [] };
let lastActiveLyricIdx = -1;
let bcStatusReceivedAt = Date.now();

function applyLyricsPanelState() {
  const ws = $(".workspace");
  ws?.classList.toggle("lyrics-collapsed", !lyricsOpen);
  const tab = $("#btn-lyrics-tab");
  if (tab) {
    tab.textContent = lyricsOpen ? "› Lyrics" : "‹ Lyrics";
    tab.title = lyricsOpen ? "Collapse Lyrics panel" : "Expand Lyrics panel";
  }
}

function parseLrcText(raw) {
  const text = String(raw || "").trim();
  if (!text) return { synced: false, lines: [] };
  const rawLines = text.split(/\r?\n/);
  const timed = [];
  const lrcRe = /^\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
  for (const line of rawLines) {
    const m = lrcRe.exec(line.trim());
    if (m) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, "0").slice(0, 3), 10) / 1000 : 0;
      const timeSec = min * 60 + sec + frac;
      const content = m[4].trim();
      if (content) timed.push({ timeSec, text: content });
    }
  }
  if (timed.length >= 2) {
    timed.sort((a, b) => a.timeSec - b.timeSec);
    return { synced: true, lines: timed };
  }
  return {
    synced: false,
    lines: rawLines.map((l) => ({ timeSec: null, text: l })),
  };
}

function isLyricsEditorOpen() {
  const ed = $("#lyrics-editor");
  return tapSyncActive || Boolean(ed && !ed.classList.contains("hidden"));
}

function setAutoAdvanceHold(hold) {
  api("/api/playback/hold", {
    method: "POST",
    body: JSON.stringify({ hold: Boolean(hold) }),
  }).catch(() => {});
}

function getLyricsTargetTrack(store) {
  if (!store) return null;
  if (store.nowPlaying?.trackId) {
    return {
      trackId: store.nowPlaying.trackId,
      title: store.nowPlaying.title,
      artist: store.nowPlaying.artist || "",
      lyricsFile: store.nowPlaying.lyricsFile || "",
      isNowPlaying: true,
    };
  }
  if (selectedTrackIds.size > 0) {
    const tid = currentVisibleTrackIds.find((id) => selectedTrackIds.has(id)) || [...selectedTrackIds][0];
    const selectedTrack = tid ? store.tracks?.[tid] : null;
    if (selectedTrack) {
      return {
        trackId: selectedTrack.id,
        title: selectedTrack.title,
        artist: selectedTrack.artist || "",
        lyricsFile: selectedTrack.lyricsFile || "",
        isNowPlaying: false,
      };
    }
  }
  if (!store.localOnly && appState?.remoteTrack?.url) {
    const rt = appState.remoteTrack;
    return {
      trackId: "__remote__",
      isRemote: true,
      title: rt.title || "Remote Audio",
      artist: rt.artist || "",
      lyricsFile: rt.lyrics ? String(rt.lyrics.length) : "",
      isNowPlaying: true,
    };
  }
  return null;
}

function getLivePlaybackSec() {
  const store = appState?.store;
  if (!store?.nowPlaying && (store?.localOnly || !appState?.remoteTrack?.url)) return 0;
  if (store?.localOnly) {
    return Number.isFinite(localAudio.currentTime) ? localAudio.currentTime : 0;
  }
  const bc = appState.bcStatus || {};
  let cur = bc.currentTime || 0;
  if (!bc.paused && bcStatusReceivedAt) {
    cur += Math.max(0, (Date.now() - bcStatusReceivedAt) / 1000);
  }
  return cur;
}

function fmtLrcTimestamp(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(cs).padStart(2, "0")}]`;
}

function renderLyricsBody() {
  const bodyEl = $("#lyrics-body");
  const badgeEl = $("#lyrics-type-badge");
  if (!bodyEl) return;
  bodyEl.innerHTML = "";
  lastActiveLyricIdx = -1;

  const target = getLyricsTargetTrack(appState?.store);
  if (!target) {
    badgeEl.className = "badge hidden";
    $("#lyrics-track-meta").textContent = "No track playing";
    bodyEl.innerHTML = `<div class="muted" style="padding:18px 0;text-align:center;">Play or select a song to view its lyrics.</div>`;
    return;
  }

  const label = target.artist ? `${target.title} — ${target.artist}` : target.title;
  $("#lyrics-track-meta").textContent = target.isNowPlaying ? label : `${label} (Selected)`;

  if (!loadedLyricsRaw) {
    badgeEl.className = "badge hidden";
    bodyEl.innerHTML = `<div class="muted" style="padding:18px 0;text-align:center;">No lyrics for this track. Click Edit to paste lyrics.</div>`;
    return;
  }

  badgeEl.textContent = parsedLyrics.synced ? "SYNCED" : "PLAIN";
  badgeEl.className = `badge ${parsedLyrics.synced ? "badge-ok" : ""}`;

  parsedLyrics.lines.forEach((line, idx) => {
    const div = document.createElement("div");
    div.className = `lyric-line${parsedLyrics.synced ? " synced" : ""}`;
    div.dataset.idx = String(idx);
    div.textContent = line.text || " ";
    if (parsedLyrics.synced) {
      div.title = `${fmtTime(line.timeSec)}${appState?.store?.localOnly ? " (Click to seek)" : ""}`;
      div.onclick = () => {
        if (appState?.store?.localOnly && Number.isFinite(line.timeSec)) {
          localAudio.currentTime = line.timeSec;
          localAudio.play().catch(() => {});
        }
      };
    }
    bodyEl.appendChild(div);
  });
}

async function syncLyricsForNowPlaying(store) {
  if (isLyricsEditorOpen()) return;
  const target = getLyricsTargetTrack(store);
  const tid = target?.trackId || "";
  const lfile = target?.lyricsFile || "";
  const key = tid ? `${tid}:${lfile}` : "";
  if (key === loadedLyricsTrackId) {
    if (target) {
      const label = target.artist ? `${target.title} — ${target.artist}` : target.title;
      $("#lyrics-track-meta").textContent = target.isNowPlaying ? label : `${label} (Selected)`;
    }
    return;
  }
  loadedLyricsTrackId = key;
  loadedLyricsRaw = "";
  parsedLyrics = { synced: false, lines: [] };
  $("#lyrics-editor")?.classList.add("hidden");
  $("#lyrics-body")?.classList.remove("hidden");

  $("#btn-edit-lyrics")?.classList.toggle("hidden", Boolean(target?.isRemote));
  $("#btn-fetch-lyrics")?.classList.toggle("hidden", Boolean(target?.isRemote));

  if (!tid) {
    renderLyricsBody();
    return;
  }
  if (target?.isRemote) {
    loadedLyricsRaw = appState?.remoteTrack?.lyrics || "";
    parsedLyrics = parseLrcText(loadedLyricsRaw);
    renderLyricsBody();
    return;
  }
  try {
    const res = await api(`/api/tracks/${encodeURIComponent(tid)}/lyrics`);
    if (loadedLyricsTrackId !== key || isLyricsEditorOpen()) return;
    loadedLyricsRaw = res.lyrics || "";
    parsedLyrics = parseLrcText(loadedLyricsRaw);
    renderLyricsBody();
  } catch {
    renderLyricsBody();
  }
}

function updateActiveLyricHighlight() {
  if (tapSyncActive) {
    const clockEl = $("#tap-sync-clock");
    if (clockEl) {
      const playbackSec = getLivePlaybackSec();
      const mins = Math.floor(playbackSec / 60);
      const secs = Math.floor(playbackSec % 60);
      const cs = Math.floor((playbackSec - Math.floor(playbackSec)) * 100);
      clockEl.textContent = `${mins}:${String(secs).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
    }
  }
  if (!lyricsOpen || !parsedLyrics.synced || (!appState?.store?.nowPlaying && !appState?.remoteTrack?.url)) return;
  const cur = getLivePlaybackSec();

  let activeIdx = -1;
  for (let lyricIndex = 0; lyricIndex < parsedLyrics.lines.length; lyricIndex++) {
    if (parsedLyrics.lines[lyricIndex].timeSec <= cur + 0.15) {
      activeIdx = lyricIndex;
    } else {
      break;
    }
  }
  if (activeIdx === lastActiveLyricIdx) return;
  lastActiveLyricIdx = activeIdx;

  const bodyEl = $("#lyrics-body");
  if (!bodyEl) return;
  bodyEl.querySelectorAll(".lyric-line").forEach((el, idx) => {
    const isAct = idx === activeIdx;
    el.classList.toggle("active", isAct);
    if (isAct) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  });
}

let tapSyncActive = false;
let tapSyncLines = [];
let tapSyncTimes = [];
let tapSyncOrigTags = [];
let tapSyncIdx = 0;

function renderTapSyncView() {
  const listEl = $("#tap-sync-lines");
  const progEl = $("#tap-sync-progress");
  if (!listEl) return;
  listEl.innerHTML = "";
  const stampedCount = tapSyncLines.filter((_, idx) => tapSyncTimes[idx] !== null || Boolean(tapSyncOrigTags[idx])).length;
  if (progEl) progEl.textContent = `${stampedCount} / ${tapSyncLines.length} stamped`;

  tapSyncLines.forEach((line, idx) => {
    const div = document.createElement("div");
    const hasStamp = tapSyncTimes[idx] !== null || Boolean(tapSyncOrigTags[idx]);
    const isCurrent = idx === tapSyncIdx;
    div.className = `tap-sync-line${hasStamp && !isCurrent ? " done" : ""}${isCurrent ? " current" : ""}`;
    const tag = tapSyncTimes[idx] !== null
      ? fmtLrcTimestamp(tapSyncTimes[idx])
      : tapSyncOrigTags[idx] || "";
    div.textContent = tag ? `${tag} ${line}` : line;
    div.title = "Click to jump to this line";
    div.onclick = () => {
      tapSyncIdx = idx;
      renderTapSyncView();
    };
    listEl.appendChild(div);
    if (isCurrent) {
      div.scrollIntoView({ block: "center" });
    }
  });
}

function exitTapSync(applyToTextarea = false) {
  if (!tapSyncActive) return;
  tapSyncActive = false;
  if (applyToTextarea) {
    const out = tapSyncLines.map((line, idx) => {
      const tag = tapSyncTimes[idx] !== null
        ? fmtLrcTimestamp(tapSyncTimes[idx])
        : tapSyncOrigTags[idx] || "";
      return tag ? `${tag} ${line}` : line;
    });
    $("#lyrics-textarea").value = out.join("\n");
  }
  $("#tap-sync-view")?.classList.add("hidden");
  $("#lyrics-textarea")?.classList.remove("hidden");
  $("#lyrics-editor-actions")?.classList.remove("hidden");
}

function stampCurrentTapLine() {
  if (!tapSyncActive || tapSyncIdx >= tapSyncLines.length) return;
  tapSyncTimes[tapSyncIdx] = getLivePlaybackSec();
  tapSyncOrigTags[tapSyncIdx] = "";
  tapSyncIdx++;
  renderTapSyncView();
  if (tapSyncIdx >= tapSyncLines.length) {
    exitTapSync(true);
    showToast("All lines stamped! Click Save Lyrics to save.");
  }
}

$("#btn-tap-sync").onclick = () => {
  const raw = $("#lyrics-textarea").value || "";
  const rawLines = raw.split(/\r?\n/);
  const lines = [];
  const origTags = [];
  const tagRe = /^(\[\d{1,3}:\d{2}(?:\.\d{1,3})?\])\s*(.*)$/;
  for (const r of rawLines) {
    const trimmed = r.trim();
    if (!trimmed) continue;
    const m = tagRe.exec(trimmed);
    if (m) {
      const content = m[2].trim();
      if (!content) continue;
      origTags.push(m[1]);
      lines.push(content);
    } else {
      origTags.push("");
      lines.push(trimmed);
    }
  }
  if (lines.length === 0) {
    showToast("Paste or type some lyrics lines first.");
    return;
  }
  if (!appState?.store?.nowPlaying) {
    showToast("Play the track while using Tap Sync so timestamps match.");
  }
  tapSyncLines = lines;
  tapSyncOrigTags = origTags;
  tapSyncTimes = new Array(lines.length).fill(null);
  const firstUnstamped = origTags.findIndex((t) => !t);
  tapSyncIdx = firstUnstamped !== -1 ? firstUnstamped : 0;
  tapSyncActive = true;
  setAutoAdvanceHold(true);
  $("#lyrics-textarea")?.classList.add("hidden");
  $("#lyrics-editor-actions")?.classList.add("hidden");
  $("#tap-sync-view")?.classList.remove("hidden");
  renderTapSyncView();
};

$("#btn-tap-stamp").onclick = stampCurrentTapLine;
$("#btn-tap-undo").onclick = () => {
  if (!tapSyncActive || tapSyncIdx <= 0) return;
  tapSyncIdx--;
  tapSyncTimes[tapSyncIdx] = null;
  renderTapSyncView();
};
$("#btn-tap-done").onclick = () => exitTapSync(true);

window.addEventListener("keydown", (e) => {
  if (!tapSyncActive) return;
  if (e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    stampCurrentTapLine();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (tapSyncIdx > 0) {
      tapSyncIdx--;
      renderTapSyncView();
    }
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    if (tapSyncIdx < tapSyncLines.length - 1) {
      tapSyncIdx++;
      renderTapSyncView();
    }
  }
});

$("#btn-lyrics-tab").onclick = () => {
  lyricsOpen = !lyricsOpen;
  localStorage.setItem("sb_lyrics_open", String(lyricsOpen));
  applyLyricsPanelState();
};

$("#btn-fetch-lyrics").onclick = async () => {
  const target = getLyricsTargetTrack(appState?.store);
  const tid = target?.trackId;
  if (!tid) {
    showToast("Play or select a track first to fetch its lyrics.");
    return;
  }
  const btn = $("#btn-fetch-lyrics");
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "…";
  try {
    const res = await api(`/api/tracks/${encodeURIComponent(tid)}/fetch-lyrics`, {
      method: "POST",
    });
    if (res.found) {
      loadedLyricsTrackId = `${tid}:${res.lyricsFile || ""}`;
      loadedLyricsRaw = res.lyrics || "";
      parsedLyrics = parseLrcText(loadedLyricsRaw);
      $("#lyrics-editor").classList.add("hidden");
      $("#lyrics-body").classList.remove("hidden");
      renderLyricsBody();
      showToast(res.synced ? "Found synced lyrics!" : "Found plain lyrics.");
    } else {
      showToast("No online lyrics found for this track.");
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
};

$("#btn-edit-lyrics").onclick = () => {
  const target = getLyricsTargetTrack(appState?.store);
  if (!target?.trackId) {
    showToast("Play or select a track first to edit its lyrics.");
    return;
  }
  $("#lyrics-textarea").value = loadedLyricsRaw;
  $("#lyrics-body").classList.add("hidden");
  $("#lyrics-editor").classList.remove("hidden");
  setAutoAdvanceHold(true);
};
$("#btn-cancel-lyrics").onclick = () => {
  exitTapSync(false);
  $("#lyrics-editor").classList.add("hidden");
  $("#lyrics-body").classList.remove("hidden");
  setAutoAdvanceHold(false);
};
$("#btn-save-lyrics").onclick = async () => {
  exitTapSync(true);
  const target = getLyricsTargetTrack(appState?.store);
  const tid = target?.trackId;
  if (!tid) return;
  const text = $("#lyrics-textarea").value;
  await api(`/api/tracks/${encodeURIComponent(tid)}/lyrics`, {
    method: "PUT",
    body: JSON.stringify({ lyrics: text }),
  });
  loadedLyricsRaw = text.trim();
  parsedLyrics = parseLrcText(loadedLyricsRaw);
  $("#lyrics-editor").classList.add("hidden");
  $("#lyrics-body").classList.remove("hidden");
  setAutoAdvanceHold(false);
  renderLyricsBody();
  showToast("Lyrics saved!");
};

applyLyricsPanelState();
setInterval(updateActiveLyricHighlight, 200);

// WebSocket live updates
function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws?client=ui`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state") {
      appState = msg.data;
      bcStatusReceivedAt = Date.now();
      if (dragPlaylistIndex === null && dragTrackIndex === null && dragTrackIds === null && dragReqIndex === null) {
        render();
      }
    } else if (msg.type === "toast" && msg.message) {
      showToast(msg.message);
    }
  };
  ws.onclose = () => setTimeout(connectWs, 1500);
}

function renderR2Stats(stats) {
  const el = $("#r2-stats-body");
  if (!el) return;
  if (!appState?.config?.configured) {
    el.innerHTML = `<div class="muted">Configure R2 in Settings to view usage.</div>`;
    return;
  }
  const storageMB = stats.storageBytes / (1024 * 1024);
  const storageGB = stats.storageBytes / (1024 * 1024 * 1024);
  const storagePct = Math.min(100, (storageGB / 10) * 100);
  const classAPct = Math.min(100, (stats.classA / 1_000_000) * 100);
  const classBPct = Math.min(100, (stats.classB / 10_000_000) * 100);
  const barCls = (pct) => (pct >= 85 ? "danger" : pct >= 60 ? "warn" : "");

  const storageText =
    storageGB >= 1 ? `${storageGB.toFixed(2)} GB / 10 GB` : `${storageMB.toFixed(1)} MB / 10 GB`;
  const sourceLabel =
    stats.source === "cloudflare"
      ? "Synced with Cloudflare Analytics (every 15m)"
      : stats.analyticsError
        ? `Local Fallback (${stats.analyticsError})`
        : stats.source === "cached+local"
          ? "Local tracking + 24h CF baseline"
          : "Local tracking";
  const shortSource =
    stats.source === "cloudflare" || stats.source === "cached+local" ? "CF 15m + Local" : "Local";

  el.innerHTML = `
    <div class="stat-row">
      <div class="stat-top"><span>Storage (${stats.objectCount} files)</span><span>${storageText}</span></div>
      <div class="stat-bar"><div class="stat-fill ${barCls(storagePct)}" style="width:${storagePct.toFixed(1)}%"></div></div>
    </div>
    <div class="stat-row">
      <div class="stat-top"><span>Class A Ops (mo)</span><span>${stats.classA.toLocaleString()} / 1M</span></div>
      <div class="stat-bar"><div class="stat-fill ${barCls(classAPct)}" style="width:${classAPct.toFixed(1)}%"></div></div>
    </div>
    <div class="stat-row">
      <div class="stat-top"><span>Class B Ops (mo)</span><span>${stats.classB.toLocaleString()} / 10M</span></div>
      <div class="stat-bar"><div class="stat-fill ${barCls(classBPct)}" style="width:${classBPct.toFixed(1)}%"></div></div>
    </div>
    <div class="muted" title="${escapeHtml(sourceLabel)}">Plays this mo: ${stats.localUsage?.plays ?? 0} · ${shortSource}</div>
  `;
}

async function refreshR2Stats(force = false) {
  try {
    const stats = await api(`/api/r2/stats${force ? "?force=true" : ""}`);
    renderR2Stats(stats);
  } catch {
    // Ignore transient errors
  }
}

$("#btn-refresh-stats").onclick = () => refreshR2Stats(true);

api("/api/state").then((s) => {
  appState = s;
  render();
  connectWs();
});
