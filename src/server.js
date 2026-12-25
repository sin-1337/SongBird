/**
 * @fileoverview HTTP + WebSocket server, BondageClub DJ bridge, playback engine,
 * R2 buffer orchestration, and library/playlist/request APIs for SongBird.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";

const execFileAsync = promisify(execFile);
import {
  ARTWORK_DIR,
  DATA_DIR,
  LIBRARY_DIR,
  LYRICS_DIR,
  ROOT_DIR,
  ensureDataDirs,
  isR2Configured,
  loadConfig,
  sanitizePublicConfig,
  saveConfig,
} from "./config.js";
import {
  extractMetadataFromBuffer,
  extractTrackMetadata,
  fetchOnlineLyrics,
  fetchOnlineMetadata,
  lookupOnlineLyrics,
  parseTitleFromFilename,
} from "./metadata.js";
import { R2BufferManager } from "./r2Buffer.js";
import { Store } from "./store.js";

const URL_CACHE_DIR = path.join(DATA_DIR, "url-cache");
const WARN_URL_AUDIO_BYTES = 200 * 1024 * 1024;
const MAX_URL_AUDIO_BYTES = 5 * 1024 * 1024 * 1024;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const USERSCRIPT_PATH = path.join(ROOT_DIR, "userscript", "songbird.user.js");
let expectedUserscriptVersion = "1.1.0";
try {
  const usSrc = fs.readFileSync(USERSCRIPT_PATH, "utf8");
  const vm = /@version\s+([^\s]+)/.exec(usSrc);
  if (vm) expectedUserscriptVersion = vm[1].trim();
} catch {
  // Fallback to default version string
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const store = new Store();
let config = loadConfig();

const bcClients = new Set();
const uiClients = new Set();

let bcStatus = {
  connected: false,
  inRoom: false,
  isAdmin: false,
  roomName: "",
  musicUrl: "",
  currentTime: 0,
  duration: 0,
  paused: true,
  lastUpdated: 0,
};

let lastAutoAdvanceAt = 0;
let holdAutoAdvance = false;
let hasYouTubeSupport = false;

const REQUEST_LIST_MAX_ITEMS = 50;
const REQUEST_LIST_MAX_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB
const REQUEST_LIST_PRELOAD_COUNT = 3;
let requestPreloadRunning = false;
let requestPreloadQueued = false;
let activeRequestPlayUrl = "";

/** Safely decodes a URI component, returning `""` on malformed `%` sequences. */
function safeDecodeUri(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return "";
  }
}

/** Reads a cached artwork file as a base64 data URL for live BC UI sync. */
async function readArtworkDataUrl(artworkFile) {
  if (!artworkFile) return "";
  try {
    const artPath = path.join(ARTWORK_DIR, path.basename(artworkFile));
    if (!fs.existsSync(artPath)) return "";
    const ext = path.extname(artPath).toLowerCase();
    const mime =
      ext === ".png" ? "image/png"
      : ext === ".webp" ? "image/webp"
      : ext === ".gif" ? "image/gif"
      : "image/jpeg";
    const buf = await fsp.readFile(artPath);
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return "";
  }
}

/** Pushes updated track metadata & artwork to R2 (if needed) and the active BC tab. */
async function syncUpdatedTrackMetadata(track, { includeLyricsHtml = false } = {}) {
  if (!track || store.data.nowPlaying?.trackId !== track.id) return;
  store.data.nowPlaying.title = track.title || "";
  store.data.nowPlaying.artist = track.artist || "";
  store.data.nowPlaying.album = track.album || "";
  store.data.nowPlaying.artworkFile = track.artworkFile || "";
  if (includeLyricsHtml && store.data.includeLyrics && track.lyricsFile) {
    const lyricsUrl = await r2Buffer.ensureLyricsBuffered(track, { force: true });
    if (lyricsUrl) store.data.nowPlaying.lyricsUrl = lyricsUrl;
  }
  const artworkUrl = await readArtworkDataUrl(track.artworkFile);
  sendToBc({
    type: "metadata_updated",
    url: store.data.nowPlaying.publicUrl || "",
    title: track.title || "",
    artist: track.artist || "",
    album: track.album || "",
    artworkUrl,
    lyricsUrl: store.data.nowPlaying.lyricsUrl || "",
  });
}

/** Builds a `play_url` WebSocket message for the active BondageClub tab. */
function buildPlayUrlPayload(np, { silent = false } = {}) {
  return {
    type: "play_url",
    url: np.publicUrl,
    title: np.title,
    artist: np.artist || "",
    lyricsUrl: np.lyricsUrl || "",
    trackId: np.trackId,
    sync: true,
    silent,
    announceMode: store.data.announceMode === "public" ? "public" : "private",
  };
}

let usageSaveTimer = null;
/** Debounces persisting R2 usage counters to `store.json`. */
function scheduleUsageSave() {
  if (usageSaveTimer) return;
  usageSaveTimer = setTimeout(() => {
    usageSaveTimer = null;
    store.save().catch(() => {});
  }, 1500);
}

const r2Buffer = new R2BufferManager(
  () => config,
  () => broadcastState(),
  (kind, amount) => {
    store.recordUsage(kind, amount);
    scheduleUsageSave();
  }
);

const skippedTrackIds = new Set();
const localPlayedTrackIds = new Set();
const queueRemovedIds = new Set();
let lastBcRecoveryAt = 0;
let activeBcWs = null;
const bcClientMeta = new Map();

/** Returns public metadata for all connected BondageClub tabs. */
function getBcClientsList() {
  const list = [];
  for (const ws of bcClients) {
    const meta = bcClientMeta.get(ws) || {};
    list.push({
      tabId: meta.tabId || "",
      playerName: meta.playerName || "",
      playerId: meta.playerId ?? null,
      inRoom: Boolean(meta.inRoom),
      isAdmin: Boolean(meta.isAdmin),
      roomName: meta.roomName || "",
      active: ws === activeBcWs,
    });
  }
  return list;
}

/** Sets the active BondageClub tab and notifies all connected BC tabs. */
function setActiveBcClient(ws) {
  activeBcWs = ws && bcClients.has(ws) ? ws : null;
  for (const client of bcClients) {
    if (client.readyState === 1) {
      client.send(JSON.stringify({ type: "bc_active_state", active: client === activeBcWs }));
    }
  }
  if (activeBcWs) {
    if (activeBcWs.readyState === 1) {
      activeBcWs.send(
        JSON.stringify({
          type: "set_auto_dj",
          enabled: store.data.autoDj,
          managedUrl: store.data.nowPlaying?.localOnly ? "" : (store.data.nowPlaying?.publicUrl || ""),
        })
      );
    }
    const meta = bcClientMeta.get(activeBcWs);
    if (meta?.statusData) {
      bcStatus = {
        ...bcStatus,
        ...meta.statusData,
        connected: true,
        lastUpdated: Date.now(),
      };
    } else {
      bcStatus.connected = true;
    }
  } else {
    bcStatus = {
      ...bcStatus,
      connected: bcClients.size > 0,
      inRoom: false,
      isAdmin: false,
      roomName: "",
      musicUrl: "",
      paused: true,
    };
  }
}

/** Returns true if a track was already played in BC history or local playback. */
function isAlreadyPlayed(tid) {
  return store.isTrackRecentlyPlayed(tid) || (store.data.localOnly && localPlayedTrackIds.has(tid));
}

/** Builds the complete state snapshot sent to Web UI clients. */
function getFullState() {
  return {
    store: store.data,
    config: sanitizePublicConfig(config),
    hasYouTubeSupport,
    bufferStates: r2Buffer.getAllStates(),
    skippedTrackIds: [...skippedTrackIds],
    localPlayedTrackIds: [...localPlayedTrackIds],
    queueRemovedIds: [...queueRemovedIds],
    r2Stats: r2Buffer.getCachedStats(store),
    bcClients: getBcClientsList(),
    activeBcTabId: bcClientMeta.get(activeBcWs)?.tabId || "",
    activeRequestPlayUrl,
    remoteTrack: getPublicRemoteTrackInfo(),
    bcStatus: {
      ...bcStatus,
      connected: Boolean(activeBcWs && activeBcWs.readyState === 1),
      expectedUserscriptVersion,
      userscriptOutdated: Boolean(
        activeBcWs &&
          activeBcWs.readyState === 1 &&
          (bcClientMeta.get(activeBcWs)?.userscriptVersion || "") !== expectedUserscriptVersion
      ),
    },
  };
}

/** Broadcasts a toast notification to all connected Web UI clients. */
function broadcastToast(message) {
  const payload = JSON.stringify({ type: "toast", message });
  for (const ws of uiClients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

/** Broadcasts the current server state snapshot to all connected Web UI clients. */
function broadcastState() {
  const payload = JSON.stringify({ type: "state", data: getFullState() });
  for (const ws of uiClients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

/** Sends a command to the active BC tab; no-ops while Local Player mode is enabled. */
function sendToBc(msg) {
  if (store.data.localOnly) return;
  if (!activeBcWs || activeBcWs.readyState !== 1) return;
  activeBcWs.send(JSON.stringify(msg));
}

/** Returns the ordered list of track IDs that should currently be buffered in R2. */
function getDesiredBufferIds() {
  if (store.data.localOnly) return [];
  const upcoming = store.getUpcomingTrackIds(config.bufferSize, queueRemovedIds);
  const currentId = store.data.nowPlaying?.trackId;
  return currentId ? [currentId, ...upcoming] : upcoming;
}

/** Recomputes upcoming tracks and triggers R2 rolling-buffer synchronization. */
function triggerBufferSync() {
  if (store.data.localOnly) return;
  r2Buffer.syncBuffer(store.data.tracks, getDesiredBufferIds());
}

const playNavStack = [];

/** Records `trackId` onto the back-navigation stack unless navigating backward. */
function pushPlayNavHistory(trackId) {
  if (!trackId) return;
  if (playNavStack[playNavStack.length - 1] !== trackId) {
    playNavStack.push(trackId);
    if (playNavStack.length > 200) {
      playNavStack.shift();
    }
  }
}

/** Starts playing a track either locally or via R2 + the active BC tab. */
async function playTrack(trackId, { isBackNav = false, fromRequest = false } = {}) {
  const track = store.data.tracks[trackId];
  if (!track) throw new Error("Track not found");
  if (!isBackNav) {
    pushPlayNavHistory(track.id);
  }

  if (store.data.localOnly) {
    localPlayedTrackIds.add(track.id);
    const streamUrl = track.externalUrl || `/api/tracks/${encodeURIComponent(track.id)}/stream`;
    store.data.nowPlaying = {
      trackId: track.id,
      title: track.title,
      artist: track.artist || "",
      album: track.album || "",
      duration: track.duration || 0,
      artworkFile: track.artworkFile || "",
      lyricsFile: track.lyricsFile || "",
      r2Key: "",
      publicUrl: streamUrl,
      localOnly: true,
      fromRequest: Boolean(fromRequest),
      paused: false,
      startedAt: Date.now(),
    };
    store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
    await store.save();
    broadcastState();
    maybeAutoFetchTrackData(track);
    return store.data.nowPlaying;
  }

  const { key, publicUrl } = await r2Buffer.ensureTrackBuffered(track);
  const lyricsUrl = store.data.includeLyrics ? await r2Buffer.ensureLyricsBuffered(track) : "";
  store.recordUsage("play", 1);
  store.recordHistory(track, store.getActivePlaylist()?.name || "");
  store.data.nowPlaying = {
    trackId: track.id,
    title: track.title,
    artist: track.artist || "",
    album: track.album || "",
    duration: track.duration || 0,
    artworkFile: track.artworkFile || "",
    lyricsFile: track.lyricsFile || "",
    r2Key: key,
    publicUrl,
    lyricsUrl,
    localOnly: false,
    fromRequest: Boolean(fromRequest),
    paused: false,
    startedAt: Date.now(),
  };
  store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
  await store.save();

  sendToBc(buildPlayUrlPayload(store.data.nowPlaying));

  const canDjToRoom =
    !store.data.localOnly &&
    Boolean(activeBcWs && activeBcWs.readyState === 1) &&
    Boolean(bcStatus.connected && bcStatus.inRoom && bcStatus.isAdmin);
  if (canDjToRoom && Array.isArray(store.data.requestList) && store.data.requestList.length > 0) {
    await clearRequestList({ broadcast: false });
  }

  triggerBufferSync();
  syncRemoteTrackInfo();
  broadcastState();
  maybeAutoFetchTrackData(track);
  return store.data.nowPlaying;
}

/** Ensures only the first `REQUEST_LIST_PRELOAD_COUNT` items are uploaded to R2; others stay on standby. */
async function syncRequestListPreload() {
  if (requestPreloadRunning) {
    requestPreloadQueued = true;
    return;
  }
  requestPreloadRunning = true;
  try {
    do {
      requestPreloadQueued = false;
      const list = Array.isArray(store.data.requestList) ? store.data.requestList : [];
      let changed = false;

      for (let itemIndex = 0; itemIndex < list.length; itemIndex++) {
        const item = list[itemIndex];
        const track = store.data.tracks[item.trackId];
        if (!track) continue;

        if (track.externalUrl) {
          if (item.publicUrl !== track.externalUrl || item.status !== "ready") {
            item.key = "";
            item.publicUrl = track.externalUrl;
            item.status = "ready";
            changed = true;
          }
          continue;
        }

        if (itemIndex < REQUEST_LIST_PRELOAD_COUNT) {
          if (item.status === "ready" && item.publicUrl) continue;
          item.status = "uploading";
          broadcastState();
          try {
            const { key, publicUrl } = await r2Buffer.ensureRequestUploaded(track);
            item.key = key;
            item.publicUrl = publicUrl;
            item.status = "ready";
            changed = true;
          } catch (err) {
            item.status = "error";
            item.error = err.message;
            changed = true;
          }
        } else if (item.status !== "standby" && !item.publicUrl) {
          item.status = "standby";
          changed = true;
        }
      }

      if (changed) {
        await store.save();
        broadcastState();
      }
    } while (requestPreloadQueued);
  } finally {
    requestPreloadRunning = false;
  }
}

/** Deletes a request list item's R2 key if no other item in the list still references it. */
async function deleteUnusedRequestKey(key) {
  if (!key) return;
  const stillUsed = (store.data.requestList || []).some((it) => it.key === key);
  if (!stillUsed) {
    await r2Buffer.deleteObjectKey(key).catch(() => {});
  }
}

/** Adds one track to the Request List, enforcing FIFO 50-item / 8 GB limits. */
async function addTrackToRequestList(trackId) {
  const track = store.data.tracks[trackId];
  if (!track) throw new Error("Track not found.");

  if (!Array.isArray(store.data.requestList)) {
    store.data.requestList = [];
  }

  const existing = store.data.requestList.find((it) => it.trackId === trackId);
  if (existing) {
    return existing;
  }

  let fileSize = 0;
  if (!track.externalUrl) {
    if (!fs.existsSync(track.localPath)) {
      throw new Error(`Local file missing: ${track.localPath}`);
    }
    fileSize = fs.statSync(track.localPath).size;
  }
  if (fileSize > REQUEST_LIST_MAX_BYTES) {
    throw new Error("Track exceeds the 8 GB Request List limit.");
  }

  const totalBytes = () =>
    store.data.requestList.reduce((sum, it) => sum + (Number(it.fileSize) || 0), 0);

  while (
    store.data.requestList.length > 0 &&
    (store.data.requestList.length >= REQUEST_LIST_MAX_ITEMS ||
      totalBytes() + fileSize > REQUEST_LIST_MAX_BYTES)
  ) {
    const evicted = store.data.requestList.shift();
    if (evicted?.key) {
      await deleteUnusedRequestKey(evicted.key);
    }
  }

  const idx = store.data.requestList.length;
  const item = {
    id: `req_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    trackId: track.id,
    title: track.title,
    artist: track.artist || "",
    duration: track.duration || 0,
    artworkFile: track.artworkFile || "",
    fileSize,
    key: "",
    publicUrl: track.externalUrl || "",
    status: track.externalUrl
      ? "ready"
      : idx < REQUEST_LIST_PRELOAD_COUNT
        ? "uploading"
        : "standby",
    addedAt: Date.now(),
  };

  store.data.requestList.push(item);
  await store.save();
  broadcastState();

  if (!track.externalUrl && idx < REQUEST_LIST_PRELOAD_COUNT) {
    await syncRequestListPreload();
  } else {
    syncRequestListPreload().catch(() => {});
  }

  return item;
}

/** Removes a request list item by ID or publicUrl and prunes its R2 object if unused. */
async function removeRequestListItem(idOrUrl, { broadcast = true } = {}) {
  const list = Array.isArray(store.data.requestList) ? store.data.requestList : [];
  const idx = list.findIndex((it) => it.id === idOrUrl || it.publicUrl === idOrUrl);
  if (idx === -1) return null;

  const [removed] = list.splice(idx, 1);
  if (removed?.key) {
    await deleteUnusedRequestKey(removed.key);
  }
  await store.save();
  if (broadcast) broadcastState();
  syncRequestListPreload().catch(() => {});
  return removed;
}

/** Clears the entire Request List and purges all `req/` R2 objects. */
async function clearRequestList({ broadcast = true } = {}) {
  store.data.requestList = [];
  activeRequestPlayUrl = "";
  const result = await r2Buffer.purgeRequestUrls().catch(() => ({ deleted: 0 }));
  await store.save();
  if (broadcast) broadcastState();
  return result;
}

/**
 * Fills only missing metadata fields on a track from an online lookup result
 * and mirrors live changes to nowPlaying if that track is currently playing.
 * @returns {boolean} True if at least one field was updated.
 */
function applyMissingOnlineMetadata(track, onlineMeta) {
  if (!track || !onlineMeta) return false;
  let changed = false;
  if (!track.artist && onlineMeta.artist) { track.artist = onlineMeta.artist; changed = true; }
  if (!track.album && onlineMeta.album) { track.album = onlineMeta.album; changed = true; }
  if (!track.genre && onlineMeta.genre) { track.genre = onlineMeta.genre; changed = true; }
  if (!track.year && onlineMeta.year) { track.year = onlineMeta.year; changed = true; }
  if (!track.releaseDate && onlineMeta.releaseDate) { track.releaseDate = onlineMeta.releaseDate; changed = true; }
  if (!track.artworkFile && onlineMeta.artworkFile) { track.artworkFile = onlineMeta.artworkFile; changed = true; }
  if (changed && store.data.nowPlaying?.trackId === track.id) {
    store.data.nowPlaying.artist = track.artist || "";
    store.data.nowPlaying.album = track.album || "";
    store.data.nowPlaying.artworkFile = track.artworkFile || "";
  }
  return changed;
}

/**
 * Background-fetches missing online metadata/artwork and lyrics once when a
 * track starts playing. Runs metadata first so any discovered artist/album
 * improves the subsequent lyrics search, without blocking playback startup.
 */
async function maybeAutoFetchTrackData(track) {
  if (!track || track.externalUrl) return;
  let dirty = false;

  const needsMeta =
    !track.metaChecked &&
    (!track.artist || !track.album || !track.genre || !track.year || !track.artworkFile);
  if (needsMeta) {
    track.metaChecked = true;
    dirty = true;
    try {
      const onlineMeta = await fetchOnlineMetadata(track);
      if (applyMissingOnlineMetadata(track, onlineMeta)) {
        await store.save();
        broadcastState();
        dirty = false;
      }
    } catch {
      // Non-fatal background lookup
    }
  }

  if (!track.lyricsFile && !track.lyricsChecked) {
    track.lyricsChecked = true;
    dirty = true;
    try {
      const res = await fetchOnlineLyrics(track);
      if (res?.lyricsFile) {
        track.lyricsFile = res.lyricsFile;
        if (store.data.nowPlaying?.trackId === track.id) {
          store.data.nowPlaying.lyricsFile = res.lyricsFile;
        }
      }
    } catch {
      // Non-fatal background lookup
    }
  }

  if (dirty) {
    await store.save();
    broadcastState();
  }
}

/** Replays the currently playing track from 0:00 without advancing the queue or re-announcing. */
async function replayCurrentTrack() {
  const np = store.data.nowPlaying;
  if (!np?.trackId) return null;
  const track = store.data.tracks[np.trackId];
  if (!track) return null;

  if (!store.data.localOnly && !np.localOnly) {
    const { publicUrl } = await r2Buffer.ensureTrackBuffered(track);
    if (publicUrl) np.publicUrl = publicUrl;
    sendToBc(buildPlayUrlPayload(np, { silent: true }));
  }
  np.paused = false;
  np.startedAt = Date.now();
  await store.save();
  broadcastState();
  return np;
}

/** Advances playback to the next inserted request or playlist/shuffled track. */
async function playNext({ fromEnded = false } = {}) {
  if (fromEnded && store.data.loopTrack && store.data.nowPlaying?.trackId) {
    const replayed = await replayCurrentTrack();
    if (replayed) return replayed;
  }

  // 1. Check inserted songs queue (respecting per-request playlist delays)
  store.ensureRequestDelays();
  while (store.data.requests.length > 0 && !store.data.tracks[store.data.requests[0]]) {
    store.data.requests.shift();
    store.data.requestDelays.shift();
  }
  if (store.data.requests.length > 0) {
    if ((store.data.requestDelays[0] || 0) > 0) {
      store.data.requestDelays[0] -= 1;
      await store.save();
    } else {
      const nextReqId = store.data.requests.shift();
      store.data.requestDelays.shift();
      await store.save();
      return playTrack(nextReqId, { fromRequest: true });
    }
  }

  // 2. Check if a playlist swap (or "play from here after current") was queued
  let swapped = false;
  let swappedStartIdx = 0;
  if (store.data.pendingPlaylistId && store.data.playlists[store.data.pendingPlaylistId]) {
    queueRemovedIds.clear();
    store.data.activePlaylistId = store.data.pendingPlaylistId;
    swappedStartIdx = Math.max(0, store.data.pendingStartIndex || 0);
    store.data.pendingPlaylistId = null;
    store.data.pendingStartIndex = 0;
    store.data.currentIndex = swappedStartIdx - 1;
    swapped = true;
  }

  const pl = store.getActivePlaylist();
  if (!pl || pl.trackIds.length === 0) {
    await stopPlayback();
    return null;
  }

  if (store.data.shuffle) {
    if (swapped) {
      const startTid = pl.trackIds[swappedStartIdx] || null;
      store.buildShuffleOrder(pl, startTid);
      store.data.shuffleIndex = -1;
    } else if (!store.data.shuffleOrder?.length) {
      store.buildShuffleOrder(pl);
    } else {
      store.syncShuffleOrder();
    }

    const total = store.data.shuffleOrder.length;
    for (let tries = 0; tries < total; tries++) {
      let nextShuffleIdx = store.data.shuffleIndex + 1;
      if (nextShuffleIdx >= store.data.shuffleOrder.length) {
        if (store.data.loopPlaylist) {
          const lastTid = store.data.shuffleOrder[store.data.shuffleOrder.length - 1];
          store.buildShuffleOrder(pl);
          if (store.data.shuffleOrder.length > 1 && store.data.shuffleOrder[0] === lastTid) {
            const swapWith = store.data.shuffleOrder.length - 1;
            [store.data.shuffleOrder[0], store.data.shuffleOrder[swapWith]] = [
              store.data.shuffleOrder[swapWith],
              store.data.shuffleOrder[0],
            ];
          }
          nextShuffleIdx = 0;
        } else {
          await stopPlayback();
          return null;
        }
      }

      store.data.shuffleIndex = nextShuffleIdx;
      const tid = store.data.shuffleOrder[nextShuffleIdx];
      if (queueRemovedIds.has(tid)) {
        continue;
      }
      if (store.data.noRepeat && isAlreadyPlayed(tid)) {
        skippedTrackIds.add(tid);
        const skippedTrack = store.data.tracks[tid];
        if (skippedTrack) broadcastToast(`Skipping repeat song: "${skippedTrack.title}"`);
        continue;
      }

      store.data.currentIndex = pl.trackIds.indexOf(tid);
      await store.save();
      return playTrack(tid);
    }

    if (store.data.noRepeat) {
      broadcastToast("No Repeat: all songs in playlist have already been played.");
    }
    await stopPlayback();
    return null;
  }

  const total = pl.trackIds.length;
  for (let tries = 0; tries < total; tries++) {
    let nextIdx = store.data.currentIndex + 1;
    if (nextIdx >= pl.trackIds.length) {
      if (store.data.loopPlaylist) {
        nextIdx = 0;
      } else {
        await stopPlayback();
        return null;
      }
    }

    store.data.currentIndex = nextIdx;
    const tid = pl.trackIds[nextIdx];
    if (queueRemovedIds.has(tid)) {
      continue;
    }
    if (store.data.noRepeat && isAlreadyPlayed(tid)) {
      skippedTrackIds.add(tid);
      const skippedTrack = store.data.tracks[tid];
      if (skippedTrack) broadcastToast(`Skipping repeat song: "${skippedTrack.title}"`);
      continue;
    }

    await store.save();
    return playTrack(tid);
  }

  if (store.data.noRepeat) {
    broadcastToast("No Repeat: all songs in playlist have already been played.");
  }
  await stopPlayback();
  return null;
}

/** Steps playback back to the previous track in Play History. */
async function playPrev() {
  const currentTid = store.data.nowPlaying?.trackId || "";
  if (playNavStack.length === 0 && Array.isArray(store.data.history) && store.data.history.length > 0) {
    for (let histIdx = store.data.history.length - 1; histIdx >= 0; histIdx--) {
      const tid = store.data.history[histIdx]?.trackId;
      if (tid && store.data.tracks[tid]) pushPlayNavHistory(tid);
    }
  }

  while (
    playNavStack.length > 0 &&
    (playNavStack[playNavStack.length - 1] === currentTid || !store.data.tracks[playNavStack[playNavStack.length - 1]])
  ) {
    playNavStack.pop();
  }

  const prevTid = playNavStack[playNavStack.length - 1] || "";
  if (!prevTid) {
    broadcastToast("No earlier tracks in Play History.");
    return null;
  }

  // Keep the track we stepped back from in the queue so pressing Next replays it
  if (currentTid && store.data.tracks[currentTid]) {
    const activePl = store.getActivePlaylist();
    if (store.data.nowPlaying?.fromRequest) {
      store.insertRequest(currentTid, { position: "top" });
    } else if (store.data.shuffle && store.data.shuffleIndex >= 0 && store.data.shuffleOrder[store.data.shuffleIndex] === currentTid) {
      store.data.shuffleIndex -= 1;
    } else if (activePl && store.data.currentIndex >= 0 && activePl.trackIds[store.data.currentIndex] === currentTid) {
      store.data.currentIndex -= 1;
    }
    localPlayedTrackIds.delete(currentTid);
    if (Array.isArray(store.data.history) && store.data.history[0]?.trackId === currentTid) {
      store.data.history.shift();
    }
  }

  await store.save();
  return playTrack(prevTid, { isBackNav: true });
}

/**
 * Clears `nowPlaying` and stops BC room music when not in Local Player mode.
 * When `manual` is true, keeps the stopped song at the top of the Play Queue
 * so it isn't lost until it finishes playing through or is skipped.
 */
async function stopPlayback({ manual = false } = {}) {
  const np = store.data.nowPlaying;
  if (manual && np?.trackId) {
    const activePl = store.getActivePlaylist();
    if (np.fromRequest) {
      store.insertRequest(np.trackId, { position: "top" });
    } else if (
      store.data.shuffle &&
      store.data.shuffleIndex >= 0 &&
      store.data.shuffleOrder[store.data.shuffleIndex] === np.trackId
    ) {
      store.data.shuffleIndex -= 1;
    } else if (
      activePl &&
      store.data.currentIndex >= 0 &&
      activePl.trackIds[store.data.currentIndex] === np.trackId
    ) {
      store.data.currentIndex -= 1;
    }
    localPlayedTrackIds.delete(np.trackId);
    if (Array.isArray(store.data.history) && store.data.history[0]?.trackId === np.trackId) {
      store.data.history.shift();
    }
    if (playNavStack[playNavStack.length - 1] === np.trackId) {
      playNavStack.pop();
    }
  }
  store.data.nowPlaying = null;
  store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
  await store.save();
  sendToBc({ type: "stop_music" });
  triggerBufferSync();
  syncRemoteTrackInfo();
  broadcastState();
}

const REMOTE_INSPECT_MAX_BYTES = 2 * 1024 * 1024;
let remoteTrackInfo = null;
let remoteInspectAbort = null;

/** Returns the active remote BC music URL when SongBird itself is not playing. */
function getRemoteAudioUrl() {
  if (store.data.nowPlaying || store.data.localOnly) return "";
  if (!activeBcWs || activeBcWs.readyState !== 1 || !bcStatus.connected || !bcStatus.inRoom) return "";
  return String(bcStatus.roomMusicUrl || bcStatus.musicUrl || "").trim();
}

/** Returns a sanitized snapshot of `remoteTrackInfo` (omitting raw artwork bytes). */
function getPublicRemoteTrackInfo() {
  if (!remoteTrackInfo || remoteTrackInfo.url !== getRemoteAudioUrl()) return null;
  return {
    url: remoteTrackInfo.url,
    status: remoteTrackInfo.status,
    title: remoteTrackInfo.title,
    artist: remoteTrackInfo.artist,
    album: remoteTrackInfo.album,
    genre: remoteTrackInfo.genre,
    year: remoteTrackInfo.year,
    duration: remoteTrackInfo.duration,
    lyrics: remoteTrackInfo.lyrics,
    lyricsSynced: remoteTrackInfo.lyricsSynced,
    hasArtwork: Boolean(remoteTrackInfo.artworkBuf),
    fileExt: remoteTrackInfo.fileExt,
  };
}

/** Derives a safe audio extension from a Content-Type header or URL path. */
function extFromContentTypeOrUrl(contentType = "", rawUrl = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("audio/mp4") || ct.includes("video/mp4") || ct.includes("m4a")) return ".m4a";
  if (ct.includes("audio/mpeg") || ct.includes("mp3")) return ".mp3";
  if (ct.includes("audio/ogg") || ct.includes("ogg")) return ".ogg";
  if (ct.includes("audio/wav")) return ".wav";
  try {
    const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
    if ([".mp3", ".mp4", ".m4a", ".ogg", ".wav", ".aac", ".flac"].includes(ext)) return ext;
  } catch {
    // Ignore invalid URL
  }
  return ".mp3";
}

/** Reads at most `maxBytes` from a Web ReadableStream so ID3 inspection stays fast. */
async function readStreamPrefix(body, maxBytes) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const needed = maxBytes - total;
      if (value.byteLength > needed) {
        chunks.push(Buffer.from(value.subarray(0, needed)));
        total += needed;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } catch {
    // Ignore stream cancellation / read errors
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Inspects a remote BC audio URL (from local request/library match, embedded ID3/MP4
 * tags, filename parsing, and online metadata/lyrics APIs) without touching disk.
 */
async function inspectRemoteTrack(targetUrl, signal) {
  let fallbackArtist = "";
  let fallbackTitle = "";
  try {
    const parsedUrl = new URL(targetUrl);
    const baseName = decodeURIComponent(parsedUrl.pathname.split("/").pop() || "");
    const parsed = parseTitleFromFilename(baseName);
    fallbackArtist = parsed.artist;
    fallbackTitle = parsed.title || parsedUrl.hostname;
  } catch {
    fallbackTitle = "Remote Audio";
  }

  // Fast path: match against local Request List or library external URLs
  const reqMatch = (store.data.requestList || []).find((it) => it.publicUrl === targetUrl);
  const libMatch = reqMatch
    ? store.data.tracks[reqMatch.trackId]
    : Object.values(store.data.tracks).find((t) => t.externalUrl === targetUrl);

  if (libMatch) {
    let artworkBuf = null;
    let artworkMime = "";
    if (libMatch.artworkFile) {
      try {
        artworkBuf = await fsp.readFile(path.join(ARTWORK_DIR, libMatch.artworkFile));
        artworkMime = libMatch.artworkFile.endsWith(".png") ? "image/png" : "image/jpeg";
      } catch {
        // Ignore missing artwork file
      }
    }
    let lyrics = "";
    let lyricsSynced = false;
    if (libMatch.lyricsFile) {
      try {
        lyrics = await fsp.readFile(path.join(LYRICS_DIR, libMatch.lyricsFile), "utf8");
        lyricsSynced = /^\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/m.test(lyrics);
      } catch {
        // Ignore missing lyrics file
      }
    }
    if (signal.aborted || getRemoteAudioUrl() !== targetUrl) return;
    remoteTrackInfo = {
      url: targetUrl,
      status: "ready",
      title: libMatch.title || fallbackTitle,
      artist: libMatch.artist || fallbackArtist,
      album: libMatch.album || "",
      genre: libMatch.genre || "",
      year: libMatch.year || 0,
      duration: libMatch.duration || Number(bcStatus.duration) || 0,
      lyrics,
      lyricsSynced,
      artworkBuf,
      artworkMime,
      fileExt: path.extname(libMatch.localPath || "") || ".mp3",
    };
    broadcastState();
    return;
  }

  remoteTrackInfo = {
    url: targetUrl,
    status: "loading",
    title: fallbackTitle || "Remote Audio",
    artist: fallbackArtist,
    album: "",
    genre: "",
    year: 0,
    duration: Number(bcStatus.duration) || 0,
    lyrics: "",
    lyricsSynced: false,
    artworkBuf: null,
    artworkMime: "",
    fileExt: extFromContentTypeOrUrl("", targetUrl),
  };
  broadcastState();

  try {
    const fetchSig = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const resp = await fetch(targetUrl, {
      headers: { "User-Agent": "SongBird/1.0" },
      signal: fetchSig,
    });
    if (!resp.ok || signal.aborted || getRemoteAudioUrl() !== targetUrl) {
      if (remoteTrackInfo?.url === targetUrl) {
        remoteTrackInfo.status = "ready";
        broadcastState();
      }
      return;
    }

    const contentType = resp.headers.get("content-type") || "";
    const contentLen = Number(resp.headers.get("content-length")) || 0;
    const fileExt = extFromContentTypeOrUrl(contentType, targetUrl);
    const prefixBuf = await readStreamPrefix(resp.body, REMOTE_INSPECT_MAX_BYTES);
    if (signal.aborted || getRemoteAudioUrl() !== targetUrl) return;

    const meta = await extractMetadataFromBuffer(prefixBuf, {
      mimeType: contentType.split(";")[0].trim() || undefined,
      size: contentLen > 0 ? contentLen : undefined,
    });

    let title = meta.tagTitle || fallbackTitle || "Remote Audio";
    let artist = meta.artist || fallbackArtist;
    let album = meta.album || "";
    let genre = meta.genre || "";
    let year = meta.year || 0;
    const duration = meta.duration || Number(bcStatus.duration) || 0;
    let artworkBuf = meta.artworkBuf || null;
    let artworkMime = meta.artworkMime || "";
    let lyrics = meta.lyricsText || "";
    let lyricsSynced = lyrics ? /^\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/m.test(lyrics) : false;

    if ((!artworkBuf || !artist || !album) && title) {
      const online = await fetchOnlineMetadata({ title, artist }, { saveArtwork: false });
      if (online && !signal.aborted && getRemoteAudioUrl() === targetUrl) {
        if (!artist && online.artist) artist = online.artist;
        if (!album && online.album) album = online.album;
        if (!genre && online.genre) genre = online.genre;
        if (!year && online.year) year = online.year;
        if (!artworkBuf && online.artworkBuf) {
          artworkBuf = online.artworkBuf;
          artworkMime = online.artworkMime || "image/jpeg";
        }
      }
    }

    if (!lyrics && title && !signal.aborted && getRemoteAudioUrl() === targetUrl) {
      const lyr = await lookupOnlineLyrics({ title, artist, album, duration });
      if (lyr?.lyrics) {
        lyrics = lyr.lyrics;
        lyricsSynced = Boolean(lyr.synced);
      }
    }

    if (signal.aborted || getRemoteAudioUrl() !== targetUrl) return;
    remoteTrackInfo = {
      url: targetUrl,
      status: "ready",
      title,
      artist,
      album,
      genre,
      year,
      duration,
      lyrics,
      lyricsSynced,
      artworkBuf,
      artworkMime,
      fileExt,
    };
    broadcastState();
  } catch {
    if (!signal.aborted && remoteTrackInfo?.url === targetUrl) {
      remoteTrackInfo.status = "ready";
      broadcastState();
    }
  }
}

/** Keeps `remoteTrackInfo` synchronized with the active BC room audio URL. */
function syncRemoteTrackInfo() {
  const url = getRemoteAudioUrl();
  if (!url) {
    if (remoteInspectAbort) {
      remoteInspectAbort.abort();
      remoteInspectAbort = null;
    }
    remoteTrackInfo = null;
    return;
  }
  if (remoteTrackInfo?.url === url) return;
  if (remoteInspectAbort) {
    remoteInspectAbort.abort();
  }
  remoteInspectAbort = new AbortController();
  inspectRemoteTrack(url, remoteInspectAbort.signal).catch(() => {});
}

/**
 * Downloads an external audio URL into the local URL cache, validates that it
 * is audio (not an HTML error page) within size limits, and extracts metadata.
 */
/** Returns true if a remote Content-Type header is compatible with MP3/MP4 audio. */
function isAllowedUrlContentType(contentType) {
  const base = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!base) return true;
  return (
    base === "audio/mpeg" ||
    base === "audio/mp3" ||
    base === "audio/mp4" ||
    base === "audio/x-m4a" ||
    base === "video/mp4" ||
    base === "application/octet-stream" ||
    base === "binary/octet-stream"
  );
}

/**
 * Inspects the opening bytes of a downloaded stream and returns ".mp3" or ".mp4"
 * if it matches an MP3 (ID3v2 / MPEG frame sync) or MP4 (ISO ftyp box) header.
 */
function detectAudioMagicExt(buf) {
  if (!buf || buf.length < 3) return null;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return ".mp3";
  if (
    buf[0] === 0xff &&
    (buf[1] & 0xe0) === 0xe0 &&
    (buf[1] & 0x18) !== 0x08 &&
    (buf[1] & 0x06) !== 0x00
  ) {
    return ".mp3";
  }
  if (
    buf.length >= 12 &&
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70
  ) {
    return ".mp4";
  }
  return null;
}

/** Formats a byte size cleanly in MB or GB for user-facing error/warning text. */
function fmtSizeHuman(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** Returns true if `rawUrl` points to a supported YouTube host. */
function isYouTubeUrl(rawUrl) {
  try {
    const parsedUrl = new URL(rawUrl);
    const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, "");
    return (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtu.be"
    );
  } catch {
    return false;
  }
}

/** Resolves a CLI binary path from env override, local app dirs, or system PATH. */
function resolveBinary(name, envVar, unixFallbacks = []) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const candidates = [
    process.env[envVar],
    path.join(ROOT_DIR, exe),
    path.join(ROOT_DIR, "bin", exe),
    path.join(ROOT_DIR, name),
    path.join(ROOT_DIR, "bin", name),
    ...unixFallbacks,
    name,
  ].filter(Boolean);

  for (const candidatePath of candidates) {
    if (candidatePath === name) return candidatePath;
    try {
      if (fs.existsSync(candidatePath)) return candidatePath;
    } catch {
      // ignore
    }
  }
  return name;
}

/** Resolves the `yt-dlp` binary path. */
function resolveYtDlpBin() {
  return resolveBinary("yt-dlp", "YTDLP_PATH", [
    path.join(os.homedir(), ".local", "bin", "yt-dlp"),
    "/opt/homebrew/bin/yt-dlp",
    "/usr/local/bin/yt-dlp",
    "/usr/bin/yt-dlp",
  ]);
}

function resolveFfmpegBin() {
  return resolveBinary("ffmpeg", "FFMPEG_PATH", [
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
  ]);
}

async function checkYouTubeSupport() {
  try {
    const ytdlp = resolveYtDlpBin();
    const ffmpeg = resolveFfmpegBin();
    await execFileAsync(ytdlp, ["--version"], { timeout: 5000 });
    await execFileAsync(ffmpeg, ["-version"], { timeout: 5000 });
    hasYouTubeSupport = true;
  } catch {
    hasYouTubeSupport = false;
  }
}

async function downloadYouTubeTrack(rawUrl, fallbackTitle = "") {
  if (!hasYouTubeSupport) {
    throw new Error("YouTube URLs require yt-dlp and ffmpeg to be installed.");
  }
  await fsp.mkdir(URL_CACHE_DIR, { recursive: true });
  const workDir = path.join(URL_CACHE_DIR, `.yt_${crypto.randomBytes(6).toString("hex")}`);
  await fsp.mkdir(workDir, { recursive: true });

  const cleanupWork = async () => {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const ytdlp = resolveYtDlpBin();
    const ffmpeg = resolveFfmpegBin();
    const outTemplate = path.join(workDir, "%(id)s.%(ext)s");
    const args = [
      "--no-playlist",
      "--js-runtimes",
      `node:${process.execPath}`,
      "--remote-components",
      "ejs:github",
      ...(ffmpeg !== "ffmpeg" ? ["--ffmpeg-location", path.dirname(ffmpeg)] : []),
      "--extract-audio",
      "--audio-format",
      "mp3",
      "--audio-quality",
      "0",
      "--embed-metadata",
      "--embed-thumbnail",
      "--no-progress",
      "--output",
      outTemplate,
      "--print",
      "after_move:filepath",
      "--print",
      "%(title)s",
      "--",
      rawUrl,
    ];

    let stdout = "";
    try {
      ({ stdout } = await execFileAsync(ytdlp, args, {
        timeout: 300000,
        maxBuffer: 10 * 1024 * 1024,
      }));
    } catch (err) {
      const detail = String(err?.stderr || err?.message || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-2)
        .join(" ");
      throw new Error(detail || err.message);
    }

    const lines = String(stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let downloadedPath = lines.find((l) => fs.existsSync(l));
    if (!downloadedPath) {
      const files = await fsp.readdir(workDir);
      const mp3 = files.find((f) => f.toLowerCase().endsWith(".mp3"));
      if (mp3) downloadedPath = path.join(workDir, mp3);
    }
    if (!downloadedPath || !fs.existsSync(downloadedPath)) {
      throw new Error("yt-dlp did not produce an MP3 file.");
    }

    const stat = await fsp.stat(downloadedPath);
    if (stat.size > MAX_URL_AUDIO_BYTES) {
      throw new Error(`Downloaded audio (${fmtSizeHuman(stat.size)}) exceeds the 5 GB limit.`);
    }

    const hash = await new Promise((resolve, reject) => {
      const hasher = crypto.createHash("sha256");
      const rs = fs.createReadStream(downloadedPath);
      rs.on("data", (chunk) => hasher.update(chunk));
      rs.on("end", () => resolve(hasher.digest("hex")));
      rs.on("error", reject);
    });

    const filename = `${hash.slice(0, 12)}.mp3`;
    const localPath = path.join(URL_CACHE_DIR, filename);
    await fsp.rename(downloadedPath, localPath);

    const ytTitleLine = lines.find((l) => l !== downloadedPath && !l.startsWith("/")) || "";
    const defaultTitle =
      String(fallbackTitle || "").trim() || ytTitleLine || "YouTube Track";
    const meta = await extractTrackMetadata(localPath, defaultTitle);
    const title = meta.tagTitle || defaultTitle;
    await cleanupWork();
    return { localPath, filename, ext: ".mp3", size: stat.size, hash, title, meta };
  } catch (err) {
    await cleanupWork();
    throw err;
  }
}

/**
 * Downloads an external MP3/MP4 URL straight to disk in URL_CACHE_DIR, verifies
 * Content-Type + magic bytes on the opening chunk, enforces a 200 MB confirmation
 * threshold and 5 GB hard cap, and extracts audio metadata.
 */
async function downloadUrlTrack(rawUrl, fallbackTitle = "", { confirmLarge = false } = {}) {
  if (isYouTubeUrl(rawUrl)) {
    return downloadYouTubeTrack(rawUrl, fallbackTitle);
  }
  // Lightweight HEAD probe first so oversized or non-media links fail before downloading
  try {
    const headResp = await fetch(rawUrl, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "SongBird/1.0" },
    });
    if (headResp.ok) {
      const headCt = headResp.headers.get("content-type") || "";
      if (!isAllowedUrlContentType(headCt)) {
        throw new Error(`Unsupported file type (${headCt.split(";")[0].trim()}). Only MP3 and MP4 are supported.`);
      }
      const headLen = Number(headResp.headers.get("content-length") || 0);
      if (headLen > MAX_URL_AUDIO_BYTES) {
        throw new Error(`Remote file (${fmtSizeHuman(headLen)}) exceeds the 5 GB maximum limit.`);
      }
      if (!confirmLarge && headLen > WARN_URL_AUDIO_BYTES) {
        return { needsConfirm: true, sizeBytes: headLen };
      }
    }
  } catch (err) {
    if (err.message?.startsWith("Unsupported file type") || err.message?.includes("exceeds the 5 GB")) {
      throw err;
    }
    // Ignore HEAD failures (e.g. 405 Method Not Allowed) and fall through to GET
  }

  const resp = await fetch(rawUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(300000),
    headers: { "User-Agent": "SongBird/1.0" },
  });
  if (!resp.ok) {
    throw new Error(`Remote server returned HTTP ${resp.status}`);
  }
  const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
  if (!isAllowedUrlContentType(contentType)) {
    throw new Error(`Unsupported file type (${contentType.split(";")[0].trim()}). Only MP3 and MP4 are supported.`);
  }
  const contentLen = Number(resp.headers.get("content-length") || 0);
  if (contentLen > MAX_URL_AUDIO_BYTES) {
    resp.body?.cancel().catch(() => {});
    throw new Error(`Remote file (${fmtSizeHuman(contentLen)}) exceeds the 5 GB maximum limit.`);
  }
  if (!confirmLarge && contentLen > WARN_URL_AUDIO_BYTES) {
    resp.body?.cancel().catch(() => {});
    return { needsConfirm: true, sizeBytes: contentLen };
  }

  await fsp.mkdir(URL_CACHE_DIR, { recursive: true });
  const tempPath = path.join(URL_CACHE_DIR, `.tmp_${crypto.randomBytes(8).toString("hex")}`);
  const outStream = fs.createWriteStream(tempPath);
  let streamError = null;
  outStream.once("error", (err) => {
    streamError = err;
  });
  const hasher = crypto.createHash("sha256");
  let total = 0;
  let detectedExt = null;
  let headBytes = Buffer.alloc(0);

  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      if (streamError) return reject(streamError);
      if (outStream.write(buf)) return resolve();
      const onDrain = () => {
        outStream.off("error", onError);
        resolve();
      };
      const onError = (err) => {
        outStream.off("drain", onDrain);
        reject(err);
      };
      outStream.once("drain", onDrain);
      outStream.once("error", onError);
    });

  const cleanupTemp = async () => {
    outStream.destroy();
    await fsp.unlink(tempPath).catch(() => {});
  };

  try {
    const reader = resp.body?.getReader();
    if (!reader) {
      throw new Error("Remote response did not provide a readable body");
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;

      if (total > MAX_URL_AUDIO_BYTES) {
        reader.cancel().catch(() => {});
        await cleanupTemp();
        throw new Error("Remote file exceeds the 5 GB maximum limit.");
      }
      if (!confirmLarge && total > WARN_URL_AUDIO_BYTES) {
        reader.cancel().catch(() => {});
        await cleanupTemp();
        return { needsConfirm: true, sizeBytes: total };
      }

      if (!detectedExt) {
        headBytes = Buffer.concat([headBytes, chunk.subarray(0, Math.max(0, 16 - headBytes.length))]);
        if (headBytes.length >= 12) {
          detectedExt = detectAudioMagicExt(headBytes);
          if (!detectedExt) {
            reader.cancel().catch(() => {});
            await cleanupTemp();
            throw new Error("URL does not appear to be a valid MP3 or MP4 audio file.");
          }
        }
      }

      hasher.update(chunk);
      await writeChunk(chunk);
    }

    if (!detectedExt) {
      detectedExt = detectAudioMagicExt(headBytes);
    }
    if (!detectedExt || total < 1024) {
      await cleanupTemp();
      throw new Error("URL did not return a valid MP3 or MP4 audio file.");
    }

    await new Promise((resolve, reject) => {
      outStream.end((err) => (err ? reject(err) : resolve()));
    });

    const hash = hasher.digest("hex");
    const filename = `${hash.slice(0, 12)}${detectedExt}`;
    const localPath = path.join(URL_CACHE_DIR, filename);
    await fsp.rename(tempPath, localPath);

    const parsed = new URL(rawUrl);
    const urlBase = path.basename(parsed.pathname) || "URL Track";
    const defaultTitle =
      String(fallbackTitle || "").trim() ||
      path.basename(urlBase, path.extname(urlBase)).replace(/[_-]+/g, " ").trim() ||
      parsed.hostname;

    const meta = await extractTrackMetadata(localPath, defaultTitle);
    const title = meta.tagTitle || defaultTitle;
    return { localPath, filename, ext: detectedExt, size: total, hash, title, meta };
  } catch (err) {
    await cleanupTemp();
    throw err;
  }
}

/** Deletes any files in URL_CACHE_DIR that are no longer referenced in store.tracks. */
async function pruneOrphanedUrlCacheFiles() {
  try {
    await fsp.mkdir(URL_CACHE_DIR, { recursive: true });
    const activePaths = new Set(
      Object.values(store.data.tracks || {})
        .map((t) => t?.localPath)
        .filter(Boolean)
    );
    const entries = await fsp.readdir(URL_CACHE_DIR);
    for (const name of entries) {
      const fullPath = path.join(URL_CACHE_DIR, name);
      if (!activePaths.has(fullPath)) {
        await fsp.unlink(fullPath).catch(() => {});
      }
    }
  } catch {
    // Non-fatal cache sweep
  }
}

/** Reads and parses a JSON request body up to `maxBytes`. */
function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/** Sends a JSON response with `Cache-Control: no-store`. */
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/** Derives a human-readable track title from an audio filename. */
function cleanTitleFromFilename(filename) {
  return path.basename(filename, path.extname(filename)).replace(/[_]+/g, " ").trim() || filename;
}

/** Streams an uploaded `.mp3`/`.mp4` file to disk, deduplicates by SHA-256, and registers it. */
async function handleUploadStream(req, url) {
  const rawName = url.searchParams.get("filename") || "track.mp3";
  const safeBase = path.basename(rawName).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "track.mp3";
  const ext = path.extname(safeBase).toLowerCase();
  if (ext !== ".mp3" && ext !== ".mp4") {
    throw new Error("Only .mp3 and .mp4 files are supported by BondageClub.");
  }

  await ensureDataDirs();
  const tmpName = `upload_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`;
  const tmpPath = path.join(LIBRARY_DIR, tmpName);

  const hash = crypto.createHash("sha256");
  let size = 0;

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    req.on("data", (chunk) => {
      size += chunk.length;
      hash.update(chunk);
      out.write(chunk);
    });
    req.on("end", () => out.end(resolve));
    req.on("error", (e) => {
      out.destroy();
      reject(e);
    });
  });

  const digest = hash.digest("hex");
  const finalPath = path.join(LIBRARY_DIR, `${digest.slice(0, 16)}${ext}`);
  if (fs.existsSync(finalPath)) {
    await fsp.unlink(tmpPath);
  } else {
    await fsp.rename(tmpPath, finalPath);
  }

  const isBulk = url.searchParams.get("bulk") === "true";
  const meta = isBulk ? null : await extractTrackMetadata(finalPath, digest);
  const track = store.addTrack({
    title: meta?.tagTitle || cleanTitleFromFilename(safeBase),
    filename: safeBase,
    ext,
    localPath: finalPath,
    size,
    hash: digest,
    managed: true,
    artist: meta?.artist || "",
    album: meta?.album || "",
    genre: meta?.genre || "",
    year: meta?.year || 0,
    releaseDate: meta?.releaseDate || "",
    duration: meta?.duration || 0,
    artworkFile: meta?.artworkFile || "",
    lyricsFile: meta?.lyricsFile || "",
    metaLoaded: Boolean(meta),
  });

  const playlistId = url.searchParams.get("playlistId") || store.data.activePlaylistId;
  const insertNext = url.searchParams.get("insertNext") === "true";
  let duplicate = false;

  if (insertNext) {
    store.data.requests.unshift(track.id);
  } else if (store.data.playlists[playlistId]) {
    const pl = store.data.playlists[playlistId];
    if (pl.trackIds.includes(track.id)) {
      duplicate = true;
    } else {
      pl.trackIds.push(track.id);
    }
  }

  if (!isBulk) {
    await store.save();
    triggerBufferSync();
    broadcastState();
  }
  return { track, duplicate };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;

    // API routes
    if (pathname === "/api/state" && req.method === "GET") {
      return sendJson(res, 200, getFullState());
    }

    if (pathname === "/api/remote/artwork" && req.method === "GET") {
      if (!remoteTrackInfo?.artworkBuf || remoteTrackInfo.url !== getRemoteAudioUrl()) {
        res.writeHead(404);
        return res.end("No artwork");
      }
      res.writeHead(200, {
        "Content-Type": remoteTrackInfo.artworkMime || "image/jpeg",
        "Cache-Control": "no-store",
      });
      return res.end(remoteTrackInfo.artworkBuf);
    }

    if (pathname === "/api/config" && req.method === "POST") {
      const body = await readJsonBody(req);
      const patch = {
        r2AccountId: body.r2AccountId ?? config.r2AccountId,
        r2AccessKeyId: body.r2AccessKeyId ?? config.r2AccessKeyId,
        r2Bucket: body.r2Bucket ?? config.r2Bucket,
        r2PublicUrl: body.r2PublicUrl ?? config.r2PublicUrl,
        bufferSize: body.bufferSize ?? config.bufferSize,
        graceSeconds: body.graceSeconds ?? config.graceSeconds,
      };
      if (body.r2SecretAccessKey && body.r2SecretAccessKey !== "••••••••") {
        patch.r2SecretAccessKey = body.r2SecretAccessKey;
      }
      if (body.cfAnalyticsToken !== undefined && body.cfAnalyticsToken !== "••••••••") {
        patch.cfAnalyticsToken = body.cfAnalyticsToken;
      }
      config = await saveConfig(patch);
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, config: sanitizePublicConfig(config) });
    }

    if (pathname === "/api/config/test" && req.method === "POST") {
      const result = await r2Buffer.testConnection();
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/buffer/purge" && req.method === "POST") {
      if (!isR2Configured(config)) {
        return sendJson(res, 400, { error: "Cloudflare R2 is not configured." });
      }
      const bufRes = await r2Buffer.purgeAllBuffered();
      const reqRes = await clearRequestList({ broadcast: false });
      broadcastState();
      return sendJson(res, 200, {
        ok: true,
        deleted: (bufRes.deleted || 0) + (reqRes.deleted || 0),
        bufferedDeleted: bufRes.deleted || 0,
        requestDeleted: reqRes.deleted || 0,
      });
    }

    if (pathname === "/api/request-list/add" && req.method === "POST") {
      if (!isR2Configured(config)) {
        return sendJson(res, 400, { error: "Cloudflare R2 is not configured. Open Settings to configure R2 first." });
      }
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.trackIds)
        ? body.trackIds.map((x) => String(x || "").trim()).filter(Boolean)
        : body.trackId
          ? [String(body.trackId).trim()]
          : [];
      if (ids.length === 0) {
        return sendJson(res, 400, { error: "No trackId provided." });
      }
      const items = [];
      for (const tid of ids) {
        items.push(await addTrackToRequestList(tid));
      }
      return sendJson(res, 200, { ok: true, items, item: items[0] });
    }

    if (pathname === "/api/request-list/ensure" && req.method === "POST") {
      if (!isR2Configured(config)) {
        return sendJson(res, 400, { error: "Cloudflare R2 is not configured. Open Settings to configure R2 first." });
      }
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const item = (store.data.requestList || []).find((it) => it.id === id);
      if (!item) return sendJson(res, 404, { error: "Request item not found." });
      if (item.status === "ready" && item.publicUrl) {
        return sendJson(res, 200, { ok: true, publicUrl: item.publicUrl, item });
      }
      const track = store.data.tracks[item.trackId];
      if (!track) return sendJson(res, 404, { error: "Track not found." });
      item.status = "uploading";
      broadcastState();
      try {
        const { key, publicUrl } = await r2Buffer.ensureRequestUploaded(track);
        item.key = key;
        item.publicUrl = publicUrl;
        item.status = "ready";
        await store.save();
        broadcastState();
        return sendJson(res, 200, { ok: true, publicUrl, item });
      } catch (err) {
        item.status = "error";
        item.error = err.message;
        await store.save();
        broadcastState();
        return sendJson(res, 502, { error: err.message });
      }
    }

    if (pathname === "/api/request-list/remove" && req.method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const removed = await removeRequestListItem(id);
      return sendJson(res, 200, { ok: Boolean(removed), removed });
    }

    if (pathname === "/api/request-list/clear" && req.method === "POST") {
      const result = await clearRequestList();
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === "/api/r2/stats" && req.method === "GET") {
      const force = url.searchParams.get("force") === "true";
      const stats = await r2Buffer.getStats(store, { force });
      await store.save();
      return sendJson(res, 200, stats);
    }

    if (pathname === "/api/tracks/upload" && req.method === "POST") {
      const { track, duplicate } = await handleUploadStream(req, url);
      return sendJson(res, 200, { ok: true, track, duplicate });
    }

    if (pathname.startsWith("/api/tracks/") && req.method === "PATCH") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      const body = await readJsonBody(req);
      if (typeof body.title === "string" && body.title.trim()) {
        track.title = body.title.trim().slice(0, 140);
      }
      if (typeof body.artist === "string") {
        track.artist = body.artist.trim().slice(0, 140);
      }
      if (typeof body.album === "string") {
        track.album = body.album.trim().slice(0, 140);
      }
      if (typeof body.genre === "string") {
        track.genre = body.genre.trim().slice(0, 80);
      }
      if (body.year !== undefined) {
        const yr = body.year === null || body.year === "" ? null : Number.parseInt(body.year, 10);
        track.year = Number.isInteger(yr) && yr > 0 && yr <= 9999 ? yr : null;
      }
      if (typeof body.releaseDate === "string") {
        track.releaseDate = body.releaseDate.trim().slice(0, 32);
      }
      track.metaLoaded = true;
      await syncUpdatedTrackMetadata(track, { includeLyricsHtml: true });
      await store.save();
      broadcastState();
      return sendJson(res, 200, { ok: true, track });
    }

    if (pathname.startsWith("/api/tracks/") && req.method === "DELETE") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      delete store.data.tracks[id];
      for (const pl of Object.values(store.data.playlists)) {
        pl.trackIds = pl.trackIds.filter((tid) => tid !== id);
      }
      store.data.requests = store.data.requests.filter((tid) => tid !== id);
      if (track.managed && fs.existsSync(track.localPath)) {
        await fsp.unlink(track.localPath).catch(() => {});
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/playlists" && req.method === "POST") {
      const body = await readJsonBody(req);
      const trimmedName = String(body.name || "").trim().slice(0, 80);
      if (!trimmedName) return sendJson(res, 400, { error: "Playlist name is required" });
      if (store.hasPlaylistName(trimmedName)) {
        return sendJson(res, 409, { error: `A playlist named "${trimmedName}" already exists.` });
      }
      const pl = store.createPlaylist(trimmedName);
      await store.save();
      broadcastState();
      return sendJson(res, 200, { ok: true, playlist: pl });
    }

    if (pathname === "/api/playlists/import-m3u" && req.method === "POST") {
      const body = await readJsonBody(req);
      const trimmedName = String(body.name || "").trim().slice(0, 80);
      const m3uContent = typeof body.m3uContent === "string" ? body.m3uContent : "";
      if (!trimmedName) return sendJson(res, 400, { error: "Playlist name is required" });
      if (store.hasPlaylistName(trimmedName)) {
        return sendJson(res, 409, { error: `A playlist named "${trimmedName}" already exists.` });
      }
      if (!m3uContent.trim()) {
        return sendJson(res, 400, { error: "M3U file is empty." });
      }

      const { matchedIds, unmatched } = matchM3uTracks(m3uContent, store.data.tracks);
      if (matchedIds.length === 0) {
        return sendJson(res, 400, {
          error: "No matching tracks from this .m3u file were found in your library.",
        });
      }

      const pl = store.createPlaylist(trimmedName);
      pl.trackIds = matchedIds;
      await store.save();
      broadcastState();
      return sendJson(res, 200, {
        ok: true,
        playlist: pl,
        matchedCount: matchedIds.length,
        unmatched,
      });
    }

    if (pathname.startsWith("/api/playlists/") && pathname.endsWith("/activate") && req.method === "POST") {
      const id = decodeURIComponent(
        pathname.slice("/api/playlists/".length, -"/activate".length)
      );
      const pl = store.data.playlists[id];
      if (!pl) return sendJson(res, 404, { error: "Playlist not found" });
      const body = await readJsonBody(req);
      const mode =
        body.mode === "after_current"
          ? "after_current"
          : body.mode === "append"
            ? "append"
            : body.mode === "queue"
              ? "queue"
              : body.mode === "load"
                ? "load"
                : "now";

      if (mode === "append") {
        const activePl = store.getActivePlaylist();
        const npTid = store.data.nowPlaying?.trackId || "";
        const hasUpcomingPlaylistTracks = store.data.shuffle
          ? (store.data.shuffleOrder || [])
              .slice(Math.max(0, store.data.shuffleIndex + (npTid ? 1 : 0)))
              .some((tid) => store.data.tracks[tid] && !queueRemovedIds.has(tid))
          : Boolean(
              activePl &&
                activePl.trackIds
                  .slice(Math.max(0, store.data.currentIndex + (npTid ? 1 : 0)))
                  .some((tid) => store.data.tracks[tid] && !queueRemovedIds.has(tid))
            );
        const queueIsEmpty =
          !npTid &&
          (!Array.isArray(store.data.requests) || store.data.requests.length === 0) &&
          !hasUpcomingPlaylistTracks;

        const untouchedSamePlaylist =
          activePl &&
          activePl.id === id &&
          !npTid &&
          !store.data.shuffle &&
          store.data.currentIndex < 0 &&
          queueRemovedIds.size === 0;
        if (untouchedSamePlaylist) {
          await store.save();
          triggerBufferSync();
          broadcastState();
          return sendJson(res, 200, { ok: true, mode: "queue", activePlaylistId: id, alreadyQueued: true });
        }
        if (queueIsEmpty || !activePl || activePl.trackIds.length === 0) {
          queueRemovedIds.clear();
          store.data.activePlaylistId = id;
          store.data.pendingPlaylistId = null;
          store.data.pendingStartIndex = 0;
          store.data.shuffle = false;
          store.data.queueAppended = false;
          store.data.shuffleOrder = [];
          store.data.shuffleIndex = -1;
          store.data.currentIndex = -1;
        } else {
          for (const tid of pl.trackIds) {
            queueRemovedIds.delete(tid);
          }
          if (!store.data.shuffle) {
            store.data.shuffle = true;
            store.data.shuffleOrder = [...activePl.trackIds];
            store.data.shuffleIndex =
              npTid && activePl.trackIds[store.data.currentIndex] === npTid
                ? store.data.currentIndex
                : Math.max(-1, store.data.currentIndex);
          } else {
            store.syncShuffleOrder();
          }
          store.data.queueAppended = true;
          const startIdx =
            npTid && store.data.shuffleOrder[store.data.shuffleIndex] === npTid
              ? store.data.shuffleIndex + 1
              : Math.max(0, store.data.shuffleIndex + 1);
          const existingUpcoming = new Set(store.data.shuffleOrder.slice(startIdx));
          const toAppend = pl.trackIds.filter((tid) => !existingUpcoming.has(tid));
          store.data.shuffleOrder.push(...toAppend);
          await store.save();
          triggerBufferSync();
          broadcastState();
          return sendJson(res, 200, { ok: true, mode: "append", added: toAppend.length });
        }
        await store.save();
        triggerBufferSync();
        broadcastState();
        return sendJson(res, 200, { ok: true, mode: "append", added: pl.trackIds.length });
      }

      if ((mode === "after_current" || mode === "load") && store.data.nowPlaying) {
        const startIdx =
          typeof body.index === "number" && body.index >= 0 && body.index < pl.trackIds.length
            ? body.index
            : 0;
        store.data.pendingPlaylistId = id;
        store.data.pendingStartIndex = startIdx;
        await store.save();
        triggerBufferSync();
        broadcastState();
        return sendJson(res, 200, { ok: true, mode: "after_current", pendingPlaylistId: id, startIdx });
      }

      queueRemovedIds.clear();
      store.data.activePlaylistId = id;
      store.data.pendingPlaylistId = null;
      store.data.pendingStartIndex = 0;
      store.data.shuffle = false;
      store.data.queueAppended = false;
      store.data.shuffleOrder = [];
      store.data.shuffleIndex = -1;

      if (mode === "queue" || mode === "load") {
        if (store.data.nowPlaying) {
          store.data.nowPlaying = null;
          sendToBc({ type: "stop_music" });
        }
        store.data.currentIndex = -1;
        store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
        await store.save();
        triggerBufferSync();
        broadcastState();
        return sendJson(res, 200, { ok: true, mode: "queue", activePlaylistId: id });
      }

      if (pl.trackIds.length > 0) {
        if (store.data.noRepeat) {
          store.data.currentIndex = -1;
          await store.save();
          await playNext();
        } else {
          store.data.currentIndex = 0;
          await store.save();
          await playTrack(pl.trackIds[0]);
        }
      } else {
        store.data.currentIndex = -1;
        await store.save();
        triggerBufferSync();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, mode: "now", activePlaylistId: id });
    }

    if (pathname.startsWith("/api/playlists/") && req.method === "PATCH") {
      const id = safeDecodeUri(pathname.slice("/api/playlists/".length));
      const pl = store.data.playlists[id];
      if (!pl) return sendJson(res, 404, { error: "Playlist not found" });
      const body = await readJsonBody(req);
      if (typeof body.name === "string" && body.name.trim()) {
        const nextName = body.name.trim().slice(0, 80);
        if (store.hasPlaylistName(nextName, id)) {
          return sendJson(res, 409, { error: `A playlist named "${nextName}" already exists.` });
        }
        pl.name = nextName;
      }
      if (Array.isArray(body.trackIds)) {
        const currentTrackId =
          id === store.data.activePlaylistId && store.data.currentIndex >= 0
            ? pl.trackIds[store.data.currentIndex]
            : null;
        const seen = new Set();
        pl.trackIds = body.trackIds.filter((tid) => {
          if (!store.data.tracks[tid] || seen.has(tid)) return false;
          seen.add(tid);
          return true;
        });
        if (currentTrackId) {
          const newIdx = pl.trackIds.indexOf(currentTrackId);
          store.data.currentIndex = newIdx;
        }
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, playlist: pl });
    }

    if (pathname === "/api/playlists/transfer" && req.method === "POST") {
      const body = await readJsonBody(req);
      const toPl = store.data.playlists[body.toPlaylistId];
      if (!toPl) return sendJson(res, 404, { error: "Target playlist not found" });
      const fromPl = body.fromPlaylistId ? store.data.playlists[body.fromPlaylistId] : null;
      const move = Boolean(body.move);
      const incoming = Array.isArray(body.trackIds)
        ? body.trackIds.filter((tid) => Boolean(store.data.tracks[tid]))
        : [];

      const existingSet = new Set(toPl.trackIds);
      let added = 0;
      let skipped = 0;
      for (const tid of incoming) {
        if (existingSet.has(tid)) {
          skipped++;
        } else {
          existingSet.add(tid);
          toPl.trackIds.push(tid);
          added++;
        }
      }

      if (move && fromPl && fromPl.id !== toPl.id) {
        const moveSet = new Set(incoming);
        const curTid =
          fromPl.id === store.data.activePlaylistId && store.data.currentIndex >= 0
            ? fromPl.trackIds[store.data.currentIndex]
            : null;
        fromPl.trackIds = fromPl.trackIds.filter((tid) => !moveSet.has(tid));
        if (curTid) {
          store.data.currentIndex = fromPl.trackIds.indexOf(curTid);
        }
        if (fromPl.id === store.data.activePlaylistId && store.data.shuffle) {
          store.syncShuffleOrder();
        }
      }

      if (toPl.id === store.data.activePlaylistId && store.data.shuffle) {
        store.syncShuffleOrder();
      }

      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, added, skipped });
    }

    if (pathname === "/api/tracks/batch-delete" && req.method === "POST") {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.trackIds) ? body.trackIds : [];
      const delSet = new Set(ids);
      let deleted = 0;
      for (const id of delSet) {
        const track = store.data.tracks[id];
        if (!track) continue;
        delete store.data.tracks[id];
        if (track.managed && fs.existsSync(track.localPath)) {
          await fsp.unlink(track.localPath).catch(() => {});
        }
        deleted++;
      }
      for (const pl of Object.values(store.data.playlists)) {
        pl.trackIds = pl.trackIds.filter((tid) => !delSet.has(tid));
      }
      store.data.requests = store.data.requests.filter((tid) => !delSet.has(tid));
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, deleted });
    }

    if (pathname === "/api/playlists/reorder" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (Array.isArray(body.playlistOrder)) {
        const existingIds = Object.keys(store.data.playlists);
        const nextOrder = body.playlistOrder.filter((id) => Boolean(store.data.playlists[id]));
        for (const id of existingIds) {
          if (!nextOrder.includes(id)) nextOrder.push(id);
        }
        store.data.playlistOrder = nextOrder;
        await store.save();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, playlistOrder: store.data.playlistOrder });
    }

    if (pathname.startsWith("/api/playlists/") && req.method === "DELETE") {
      const id = safeDecodeUri(pathname.slice("/api/playlists/".length));
      if (Object.keys(store.data.playlists).length <= 1) {
        return sendJson(res, 400, { error: "Cannot delete the last playlist." });
      }
      delete store.data.playlists[id];
      store.data.playlistOrder = (store.data.playlistOrder || []).filter((pid) => pid !== id);
      if (store.data.activePlaylistId === id) {
        store.data.activePlaylistId = store.data.playlistOrder[0] || Object.keys(store.data.playlists)[0];
        store.data.currentIndex = -1;
      }
      if (store.data.pendingPlaylistId === id) {
        store.data.pendingPlaylistId = null;
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/requests" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!store.data.tracks[body.trackId]) {
        return sendJson(res, 404, { error: "Track not found" });
      }
      const { bumped } = store.insertRequest(body.trackId, { position: body.position });
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, bumped, requests: store.data.requests });
    }

    if (pathname === "/api/requests/url" && req.method === "POST") {
      const body = await readJsonBody(req);
      const rawUrl = String(body.url || "").trim();
      if (!rawUrl) {
        return sendJson(res, 400, { error: "Please enter a URL." });
      }
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return sendJson(res, 400, { error: "Invalid URL." });
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return sendJson(res, 400, { error: "URL must start with http:// or https://." });
      }
      if (!store.data.localOnly && !isR2Configured(config)) {
        return sendJson(res, 400, {
          error: "Cloudflare R2 is not configured. Open Settings to add R2 credentials, or switch to Local Player mode.",
        });
      }

      // If the pasted URL is one of our own Request List URLs, move that track into Inserted Songs directly
      const r2Base = config.r2PublicUrl ? config.r2PublicUrl.replace(/\/+$/, "") : "";
      const matchedReqItem = (store.data.requestList || []).find(
        (it) =>
          (it.publicUrl && it.publicUrl === rawUrl) ||
          (it.key && r2Base && `${r2Base}/${it.key}` === rawUrl)
      );
      if (matchedReqItem) {
        const reqTrack = store.data.tracks[matchedReqItem.trackId];
        if (reqTrack) {
          const { bumped } = store.insertRequest(reqTrack.id, { position: body.position });
          await removeRequestListItem(matchedReqItem.id, { broadcast: false });
          triggerBufferSync();
          broadcastState();
          return sendJson(res, 200, {
            ok: true,
            bumped,
            movedFromRequestList: true,
            bufferedToR2: !store.data.localOnly,
            track: reqTrack,
            requests: store.data.requests,
          });
        }
      }

      let downloaded;
      try {
        downloaded = await downloadUrlTrack(rawUrl, body.title, {
          confirmLarge: Boolean(body.confirmLarge),
        });
      } catch (err) {
        return sendJson(res, 502, { error: `Failed to download URL: ${err.message}` });
      }

      if (downloaded.needsConfirm) {
        return sendJson(res, 200, {
          ok: false,
          needsConfirm: true,
          sizeBytes: downloaded.sizeBytes,
        });
      }

      const track = store.addCachedUrlTrack({ url: rawUrl, ...downloaded });
      if (!store.data.localOnly) {
        try {
          await r2Buffer.ensureTrackBuffered(track);
        } catch (err) {
          store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
          await store.save();
          return sendJson(res, 502, { error: `Failed to upload to Cloudflare R2: ${err.message}` });
        }
      }

      const { bumped } = store.insertRequest(track.id, { position: body.position });
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, {
        ok: true,
        bumped,
        bufferedToR2: !store.data.localOnly,
        track,
        requests: store.data.requests,
      });
    }

    if (pathname === "/api/requests/reorder" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (Array.isArray(body.requests)) {
        store.data.requests = body.requests.filter((tid) => Boolean(store.data.tracks[tid]));
        store.ensureRequestDelays();
        store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
        await store.save();
        triggerBufferSync();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, requests: store.data.requests });
    }

    if (pathname.startsWith("/api/requests/") && req.method === "DELETE") {
      const idx = Number(pathname.slice("/api/requests/".length));
      if (!store.removeRequestAt(idx)) {
        return sendJson(res, 404, { error: "Invalid request index" });
      }
      store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, requests: store.data.requests });
    }

    if (pathname === "/api/history/clear" && req.method === "POST") {
      store.data.history = [];
      skippedTrackIds.clear();
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/bc/select" && req.method === "POST") {
      const body = await readJsonBody(req);
      const targetTabId = String(body.tabId || "");
      let found = null;
      for (const ws of bcClients) {
        if (bcClientMeta.get(ws)?.tabId === targetTabId) {
          found = ws;
          break;
        }
      }
      if (!found) {
        return sendJson(res, 404, { error: "Selected BC tab is no longer connected." });
      }
      found._needsSyncOnConnect = false;
      setActiveBcClient(found);
      broadcastState();
      return sendJson(res, 200, { ok: true, activeBcTabId: targetTabId });
    }

    if (pathname === "/api/room-background" && req.method === "POST") {
      if (!isR2Configured(config)) {
        return sendJson(res, 400, { error: "Configure Cloudflare R2 in Settings first." });
      }
      const maxBytes = 10 * 1024 * 1024;
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
          return sendJson(res, 413, { error: "Background image must be under 10 MB." });
        }
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) {
        return sendJson(res, 400, { error: "Empty image upload." });
      }
      const filename = url.searchParams.get("filename") || "background.jpg";
      const ext = path.extname(filename).replace(".", "").toLowerCase() || "jpg";
      const allowedExts = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
      const safeExt = allowedExts.has(ext) ? ext : "jpg";
      const mimeMap = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        gif: "image/gif",
      };
      const prevKey = store.data.roomBackgroundKey || "";
      const nextKey = r2Buffer.getRoomBackgroundKey(buf, safeExt);
      let key = prevKey;
      let publicUrl = store.data.roomBackgroundUrl || "";

      if (prevKey !== nextKey || !publicUrl) {
        const uploaded = await r2Buffer.uploadRoomBackground(buf, mimeMap[safeExt], safeExt, nextKey);
        key = uploaded.key;
        publicUrl = uploaded.publicUrl;
        if (prevKey && prevKey !== key) {
          await r2Buffer.deleteObjectKey(prevKey);
        }
        store.data.roomBackgroundKey = key;
        store.data.roomBackgroundUrl = publicUrl;
        await store.save();
      }
      broadcastState();
      return sendJson(res, 200, { ok: true, key, publicUrl });
    }

    if (pathname === "/api/room-background/apply" && req.method === "POST") {
      if (!store.data.roomBackgroundUrl) {
        return sendJson(res, 400, { error: "No room background uploaded yet." });
      }
      if (!store.data.localOnly) {
        sendToBc({ type: "set_room_bg", url: store.data.roomBackgroundUrl });
      }
      return sendJson(res, 200, { ok: true, publicUrl: store.data.roomBackgroundUrl });
    }

    if (pathname === "/api/room-background" && req.method === "DELETE") {
      const prevKey = store.data.roomBackgroundKey || "";
      if (prevKey) {
        await r2Buffer.deleteObjectKey(prevKey);
      }
      store.data.roomBackgroundKey = "";
      store.data.roomBackgroundUrl = "";
      await store.save();
      if (!store.data.localOnly) {
        sendToBc({ type: "set_room_bg", url: "" });
      }
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname.startsWith("/api/history/") && req.method === "DELETE") {
      const idx = Number(pathname.slice("/api/history/".length));
      if (!Number.isInteger(idx) || idx < 0 || idx >= (store.data.history?.length || 0)) {
        return sendJson(res, 404, { error: "Invalid history index" });
      }
      const [removed] = store.data.history.splice(idx, 1);
      if (removed?.trackId && !store.isTrackRecentlyPlayed(removed.trackId)) {
        skippedTrackIds.delete(removed.trackId);
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/stream") && req.method === "GET") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/stream".length));
      const track = store.data.tracks[id];
      if (!track || !track.localPath || !fs.existsSync(track.localPath)) {
        res.writeHead(404);
        return res.end("Track not found");
      }
      const stat = fs.statSync(track.localPath);
      const total = stat.size;
      const contentType = track.ext === ".mp4" ? "audio/mp4" : "audio/mpeg";
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d*)-(\d*)/.exec(range);
        const start = match?.[1] ? parseInt(match[1], 10) : 0;
        const end = match?.[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": contentType,
        });
        return fs.createReadStream(track.localPath, { start, end }).pipe(res);
      }
      res.writeHead(200, {
        "Content-Length": total,
        "Accept-Ranges": "bytes",
        "Content-Type": contentType,
      });
      return fs.createReadStream(track.localPath).pipe(res);
    }

    if (pathname === "/api/playback/play" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body.playlistId && store.data.playlists[body.playlistId]) {
        store.data.activePlaylistId = body.playlistId;
        store.data.pendingPlaylistId = null;
      }
      const pl = store.getActivePlaylist();
      if (typeof body.index === "number" && pl && pl.trackIds[body.index]) {
        const chosenTid = pl.trackIds[body.index];
        if (body.skipPlayed && store.data.noRepeat) {
          if (store.data.shuffle) {
            store.buildShuffleOrder(pl);
            store.data.shuffleIndex = -1;
          } else {
            store.data.currentIndex = body.index - 1;
          }
          await store.save();
          const np = await playNext();
          return sendJson(res, 200, { ok: true, nowPlaying: np });
        }
        store.data.currentIndex = body.index;
        if (store.data.shuffle) {
          store.buildShuffleOrder(pl, chosenTid);
        }
        const np = await playTrack(chosenTid);
        return sendJson(res, 200, { ok: true, nowPlaying: np });
      }
      if (body.trackId && store.data.tracks[body.trackId]) {
        const np = await playTrack(body.trackId);
        return sendJson(res, 200, { ok: true, nowPlaying: np });
      }
      const np = await playNext();
      return sendJson(res, 200, { ok: true, nowPlaying: np });
    }

    if (pathname === "/api/playback/next" && req.method === "POST") {
      const body = await readJsonBody(req);
      const np = await playNext({ fromEnded: Boolean(body.fromEnded) });
      return sendJson(res, 200, { ok: true, nowPlaying: np });
    }

    if (pathname === "/api/playback/replay" && req.method === "POST") {
      const np = await replayCurrentTrack();
      return sendJson(res, 200, { ok: true, nowPlaying: np });
    }

    if (pathname === "/api/playback/prev" && req.method === "POST") {
      const np = await playPrev();
      return sendJson(res, 200, { ok: true, nowPlaying: np });
    }

    if (pathname === "/api/playback/stop" && req.method === "POST") {
      await stopPlayback({ manual: true });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/queue/shuffle" && req.method === "POST") {
      const body = await readJsonBody(req);
      const pl = store.getActivePlaylist();
      queueRemovedIds.clear();
      if (body.reset) {
        store.data.shuffle = false;
        store.data.queueAppended = false;
        store.data.shuffleOrder = [];
        store.data.shuffleIndex = -1;
        const npTid = store.data.nowPlaying?.trackId || "";
        if (pl && npTid) {
          const idx = pl.trackIds.indexOf(npTid);
          if (idx !== -1) store.data.currentIndex = idx;
        }
      } else {
        const npTid = store.data.nowPlaying?.trackId || "";
        const selectedIds = Array.isArray(body.trackIds)
          ? new Set(body.trackIds.map((x) => String(x || "").trim()).filter(Boolean))
          : null;

        if (selectedIds && selectedIds.size >= 2) {
          if (!store.data.shuffle) {
            if (!pl || pl.trackIds.length === 0) {
              return sendJson(res, 400, { error: "Active playlist is empty." });
            }
            store.data.shuffle = true;
            store.data.shuffleOrder = [...pl.trackIds];
            store.data.shuffleIndex =
              npTid && pl.trackIds[store.data.currentIndex] === npTid
                ? store.data.currentIndex
                : Math.max(-1, store.data.currentIndex);
          } else {
            store.syncShuffleOrder();
          }

          const order = store.data.shuffleOrder;
          const startIdx =
            npTid && order[store.data.shuffleIndex] === npTid
              ? store.data.shuffleIndex + 1
              : Math.max(0, store.data.shuffleIndex + 1);
          const positions = [];
          const seenSelected = new Set();
          for (let orderIndex = startIdx; orderIndex < order.length; orderIndex++) {
            const tid = order[orderIndex];
            if (selectedIds.has(tid) && !seenSelected.has(tid)) {
              seenSelected.add(tid);
              positions.push(orderIndex);
            }
          }
          if (positions.length < 2) {
            return sendJson(res, 400, {
              error: "Select at least 2 upcoming tracks in the Play Queue to shuffle.",
            });
          }
          const picked = positions.map((pos) => order[pos]);
          const orig = [...picked];
          for (let pickIndex = picked.length - 1; pickIndex > 0; pickIndex--) {
            const swapIndex = Math.floor(Math.random() * (pickIndex + 1));
            [picked[pickIndex], picked[swapIndex]] = [picked[swapIndex], picked[pickIndex]];
          }
          if (picked.every((id, idx) => id === orig[idx])) {
            [picked[0], picked[1]] = [picked[1], picked[0]];
          }
          positions.forEach((pos, idx) => {
            order[pos] = picked[idx];
          });

          await store.save();
          triggerBufferSync();
          broadcastState();
          return sendJson(res, 200, {
            ok: true,
            shuffled: true,
            shuffledCount: positions.length,
          });
        }

        if (store.data.queueAppended && store.data.shuffleOrder.length > 0) {
          const startIdx =
            npTid && store.data.shuffleOrder[store.data.shuffleIndex] === npTid
              ? store.data.shuffleIndex + 1
              : Math.max(0, store.data.shuffleIndex + 1);
          const upcomingIds = store.data.shuffleOrder.slice(startIdx);
          if (upcomingIds.length === 0) {
            return sendJson(res, 400, { error: "Play Queue is empty." });
          }
          store.data.shuffle = true;
          store.buildShuffleOrder(pl, npTid || null, npTid ? [npTid, ...upcomingIds] : upcomingIds);
        } else {
          if (!pl || pl.trackIds.length === 0) {
            return sendJson(res, 400, { error: "Active playlist is empty." });
          }
          store.data.shuffle = true;
          store.buildShuffleOrder(pl, npTid || null);
        }
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, shuffled: store.data.shuffle });
    }

    if (pathname === "/api/queue/clear" && req.method === "POST") {
      const activePl = store.getActivePlaylist();
      if (activePl && Array.isArray(activePl.trackIds)) {
        for (const tid of activePl.trackIds) queueRemovedIds.add(tid);
      }
      if (Array.isArray(store.data.shuffleOrder)) {
        for (const tid of store.data.shuffleOrder) queueRemovedIds.add(tid);
      }
      store.data.requests = [];
      store.data.requestDelays = [];
      store.data.pendingPlaylistId = null;
      store.data.pendingStartIndex = 0;
      store.data.shuffle = false;
      store.data.queueAppended = false;
      store.data.shuffleOrder = [];
      store.data.shuffleIndex = -1;
      store.data.currentIndex = -1;
      if (store.data.nowPlaying) {
        store.data.nowPlaying = null;
        sendToBc({ type: "stop_music" });
      }
      store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
      await store.save();
      triggerBufferSync();
      syncRemoteTrackInfo();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/queue/stop-here" && req.method === "POST") {
      const body = await readJsonBody(req);
      const keepItems = Array.isArray(body.keepItems) ? body.keepItems : [];
      const afterItems = Array.isArray(body.afterItems) ? body.afterItems : [];

      // Remove any inserted requests after the stop point (descending index order)
      const reqIndices = afterItems
        .filter((it) => it?.isRequest && Number.isInteger(it.reqIdx) && it.reqIdx >= 0)
        .map((it) => it.reqIdx)
        .sort((a, b) => b - a);
      for (const rIdx of reqIndices) {
        store.removeRequestAt(rIdx);
      }

      // Hide any playlist tracks after the stop point unless they also appear at/before it
      const keptPlIds = new Set(
        keepItems.filter((it) => it && !it.isRequest && it.tid).map((it) => it.tid)
      );
      for (const it of afterItems) {
        if (it && !it.isRequest && it.tid && !keptPlIds.has(it.tid)) {
          queueRemovedIds.add(it.tid);
        }
      }

      const wasLooping = Boolean(store.data.loopPlaylist);
      if (wasLooping) {
        store.data.loopPlaylist = false;
      }

      store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR);
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true, loopTurnedOff: wasLooping });
    }

    if (pathname === "/api/queue/reorder" && req.method === "POST") {
      const body = await readJsonBody(req);
      const npTid = store.data.nowPlaying?.trackId || "";
      let plPart = [];

      if (Array.isArray(body.items)) {
        const newRequests = [];
        const newDelays = [];
        let gap = 0;
        for (const item of body.items) {
          const tid = String(item?.tid || "");
          if (!store.data.tracks[tid]) continue;
          if (item.isRequest) {
            newRequests.push(tid);
            newDelays.push(gap);
            gap = 0;
          } else {
            plPart.push(tid);
            gap++;
          }
        }
        store.data.requests = newRequests;
        store.data.requestDelays = newDelays;
      } else {
        const trackIds = Array.isArray(body.trackIds)
          ? body.trackIds.filter((id) => Boolean(store.data.tracks[id]))
          : [];
        const reqLen = store.data.requests.length;
        plPart = reqLen > 0 ? trackIds.slice(reqLen) : trackIds;
        if (reqLen > 0) {
          store.data.requests = trackIds.slice(0, reqLen);
          store.ensureRequestDelays();
        }
      }

      if (!store.data.shuffle) {
        const pl = store.getActivePlaylist();
        if (pl) {
          const startIdx =
            npTid && pl.trackIds[store.data.currentIndex] === npTid
              ? store.data.currentIndex + 1
              : Math.max(0, store.data.currentIndex);
          store.data.shuffle = true;
          store.data.shuffleOrder = [...pl.trackIds];
          store.data.shuffleIndex = npTid && pl.trackIds[store.data.currentIndex] === npTid
            ? store.data.currentIndex
            : Math.max(-1, startIdx - 1);
        }
      }
      if (store.data.shuffle) {
        store.syncShuffleOrder();
        const order = store.data.shuffleOrder;
        const startIdx =
          npTid && order[store.data.shuffleIndex] === npTid
            ? store.data.shuffleIndex + 1
            : Math.max(0, store.data.shuffleIndex);
        const prefix = order.slice(0, startIdx);
        const remaining = order.slice(startIdx);
        const remSet = new Set(remaining);
        const reordered = plPart.filter((id) => remSet.has(id));
        const reorderedSet = new Set(reordered);
        const hidden = remaining.filter((id) => !reorderedSet.has(id));
        store.data.shuffleOrder = [...prefix, ...reordered, ...hidden];
      }

      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/queue/jump" && req.method === "POST") {
      const body = await readJsonBody(req);
      const targetTid = String(body.trackId || "");
      if (!store.data.tracks[targetTid]) {
        return sendJson(res, 404, { error: "Track not found" });
      }

      if (body.isRequest) {
        const reqIdx = Number(body.reqIdx);
        if (!store.removeRequestAt(reqIdx)) {
          const fallbackIdx = store.data.requests.indexOf(targetTid);
          if (fallbackIdx !== -1) store.removeRequestAt(fallbackIdx);
        }
      } else if (store.data.shuffle) {
        store.syncShuffleOrder();
        const order = store.data.shuffleOrder;
        const npTid = store.data.nowPlaying?.trackId || "";
        const insertAt =
          npTid && order[store.data.shuffleIndex] === npTid
            ? store.data.shuffleIndex + 1
            : Math.max(0, store.data.shuffleIndex);
        let rmIdx = order.indexOf(targetTid, insertAt);
        if (rmIdx === -1) rmIdx = order.indexOf(targetTid);
        if (rmIdx !== -1) {
          order.splice(rmIdx, 1);
          const adjInsert = rmIdx < insertAt ? Math.max(0, insertAt - 1) : insertAt;
          order.splice(adjInsert, 0, targetTid);
          store.data.shuffleIndex = adjInsert;
          const pl = store.getActivePlaylist();
          if (pl) store.data.currentIndex = pl.trackIds.indexOf(targetTid);
        }
      } else {
        // Sequential mode: leave currentIndex so preceding tracks stay next, and skip old slot
        queueRemovedIds.add(targetTid);
      }

      await store.save();
      const np = await playTrack(targetTid);
      return sendJson(res, 200, { ok: true, nowPlaying: np });
    }

    if (pathname === "/api/queue/remove" && req.method === "POST") {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items)
        ? body.items
        : body.trackId
          ? [{ trackId: body.trackId, isRequest: Boolean(body.isRequest), reqIdx: Number(body.reqIdx) }]
          : [];

      // Remove inserted requests in descending index order so splices don't shift remaining indices
      const reqIndices = items
        .filter((it) => it.isRequest && Number.isInteger(Number(it.reqIdx)) && Number(it.reqIdx) >= 0)
        .map((it) => Number(it.reqIdx))
        .sort((a, b) => b - a);
      for (const rIdx of reqIndices) {
        store.removeRequestAt(rIdx);
      }

      const nonReqIds = items
        .filter((it) => !it.isRequest && it.trackId)
        .map((it) => String(it.trackId));
      if (nonReqIds.length > 0) {
        for (const tid of nonReqIds) {
          queueRemovedIds.add(tid);
        }
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/playback/pause" && req.method === "POST") {
      if (store.data.nowPlaying) {
        store.data.nowPlaying.paused = true;
        if (!store.data.localOnly) {
          sendToBc({ type: "pause_music" });
        }
        await store.save();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, nowPlaying: store.data.nowPlaying });
    }

    if (pathname === "/api/playback/resume" && req.method === "POST") {
      if (store.data.nowPlaying) {
        const np = store.data.nowPlaying;
        if (!store.data.localOnly && np.trackId) {
          const track = store.data.tracks[np.trackId];
          if (track && r2Buffer.trackStates.get(np.trackId)?.status !== "buffered") {
            const { publicUrl } = await r2Buffer.ensureTrackBuffered(track);
            if (publicUrl) np.publicUrl = publicUrl;
          }
        }
        np.paused = false;
        np.startedAt = Date.now();
        if (!store.data.localOnly) {
          sendToBc({ type: "resume_music", url: np.publicUrl || "" });
        }
        await store.save();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, nowPlaying: store.data.nowPlaying });
    }

    if (pathname === "/api/playback/seek" && req.method === "POST") {
      const body = await readJsonBody(req);
      const timeSec = Math.max(0, Number(body.timeSec) || 0);
      if (store.data.nowPlaying && !store.data.localOnly) {
        sendToBc({
          type: "seek_music",
          timeSec,
          url: store.data.nowPlaying.publicUrl || "",
        });
      }
      return sendJson(res, 200, { ok: true, timeSec });
    }

    if (pathname === "/api/playback/hold" && req.method === "POST") {
      const body = await readJsonBody(req);
      holdAutoAdvance = Boolean(body.hold);
      return sendJson(res, 200, { ok: true, hold: holdAutoAdvance });
    }

    if (pathname === "/api/playback/options" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (typeof body.autoDj === "boolean") {
        store.data.autoDj = body.autoDj;
        sendToBc({ type: "set_auto_dj", enabled: store.data.autoDj });
      }
      if (typeof body.loopPlaylist === "boolean") {
        store.data.loopPlaylist = body.loopPlaylist;
        if (body.loopPlaylist && store.data.noRepeat) {
          store.data.noRepeat = false;
          skippedTrackIds.clear();
          localPlayedTrackIds.clear();
          broadcastToast("Loop playlist enabled (No Repeat turned off).");
        }
      }
      if (typeof body.loopTrack === "boolean") {
        store.data.loopTrack = body.loopTrack;
      }
      if (typeof body.noRepeat === "boolean") {
        store.data.noRepeat = body.noRepeat;
        if (body.noRepeat && store.data.loopPlaylist) {
          store.data.loopPlaylist = false;
          broadcastToast("No Repeat enabled (Loop playlist turned off).");
        }
        if (!body.noRepeat) {
          skippedTrackIds.clear();
          localPlayedTrackIds.clear();
        }
      }
      if (typeof body.localOnly === "boolean") {
        store.data.localOnly = body.localOnly;
        if (body.localOnly && store.data.nowPlaying && !store.data.nowPlaying.localOnly) {
          store.data.nowPlaying = null;
        } else if (!body.localOnly && store.data.nowPlaying?.localOnly) {
          store.data.nowPlaying = null;
        }
      }
      if (typeof body.shuffle === "boolean") {
        store.data.shuffle = body.shuffle;
        if (body.shuffle) {
          store.buildShuffleOrder(store.getActivePlaylist(), store.data.nowPlaying?.trackId || null);
        } else {
          store.data.shuffleOrder = [];
          store.data.shuffleIndex = -1;
        }
      }
      if (body.announceMode === "public" || body.announceMode === "private") {
        store.data.announceMode = body.announceMode;
      }
      if (typeof body.includeLyrics === "boolean") {
        if (body.includeLyrics && !isR2Configured(config)) {
          return sendJson(res, 400, { error: "Cloudflare R2 is not configured. Open Settings to configure R2 first." });
        }
        store.data.includeLyrics = body.includeLyrics;
      }
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    // Userscript download route (Tampermonkey auto-detects .user.js!)
    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/lyrics") && req.method === "GET") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/lyrics".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      if (!track.lyricsFile) return sendJson(res, 200, { ok: true, lyrics: "" });
      const lpath = path.join(LYRICS_DIR, path.basename(track.lyricsFile));
      const lyrics = fs.existsSync(lpath) ? await fsp.readFile(lpath, "utf8") : "";
      return sendJson(res, 200, { ok: true, lyrics });
    }

    const syncUpdatedLyrics = async (track, lyricsText) => {
      const isNowPlaying = store.data.nowPlaying?.trackId === track.id;
      if (isNowPlaying) {
        store.data.nowPlaying.lyricsFile = track.lyricsFile || "";
      }
      let lyricsUrl = "";
      if (store.data.includeLyrics && track.lyricsFile) {
        lyricsUrl = await r2Buffer.ensureLyricsBuffered(track, { force: true });
      }
      if (isNowPlaying) {
        store.data.nowPlaying.lyricsUrl = lyricsUrl;
        sendToBc({
          type: "lyrics_updated",
          url: store.data.nowPlaying.publicUrl || "",
          lyricsUrl,
          lyrics: lyricsText || "",
        });
      }
    };

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/lyrics") && req.method === "PUT") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/lyrics".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      const body = await readJsonBody(req, 512 * 1024);
      const lyrics = String(body.lyrics || "").trim();
      await ensureDataDirs();
      const keyBase = (track.hash || track.id).slice(0, 16);
      const fname = `${keyBase}.txt`;
      const lpath = path.join(LYRICS_DIR, fname);
      if (lyrics) {
        await fsp.writeFile(lpath, lyrics, "utf8");
        track.lyricsFile = fname;
      } else {
        if (fs.existsSync(lpath)) await fsp.unlink(lpath).catch(() => {});
        track.lyricsFile = "";
      }
      await syncUpdatedLyrics(track, lyrics);
      await store.save();
      broadcastState();
      return sendJson(res, 200, { ok: true, lyricsFile: track.lyricsFile });
    }

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/fetch-lyrics") && req.method === "POST") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/fetch-lyrics".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      track.lyricsChecked = true;
      const fetched = await fetchOnlineLyrics(track);
      if (fetched.lyricsFile) {
        track.lyricsFile = fetched.lyricsFile;
        await syncUpdatedLyrics(track, fetched.lyrics || "");
      }
      await store.save();
      broadcastState();
      return sendJson(res, 200, {
        ok: true,
        found: Boolean(fetched.lyrics),
        synced: Boolean(fetched.synced),
        lyrics: fetched.lyrics || "",
        lyricsFile: track.lyricsFile || "",
      });
    }

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/fetch-metadata") && req.method === "POST") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/fetch-metadata".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      const body = await readJsonBody(req);
      const queryTrack = {
        ...track,
        title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : track.title,
        artist: typeof body.artist === "string" ? body.artist.trim() : track.artist,
      };
      const meta = await fetchOnlineMetadata(queryTrack);
      if (meta?.artworkFile && !track.artworkFile) {
        track.artworkFile = meta.artworkFile;
        await syncUpdatedTrackMetadata(track);
        await store.save();
        broadcastState();
      }
      return sendJson(res, 200, { ok: true, found: Boolean(meta), meta });
    }

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/artwork") && req.method === "POST") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/artwork".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      const maxBytes = 5 * 1024 * 1024;
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) return sendJson(res, 413, { error: "Artwork image must be under 5 MB." });
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) return sendJson(res, 400, { error: "Empty image upload." });
      await ensureDataDirs();
      const rawName = url.searchParams.get("filename") || "art.jpg";
      const ext = path.extname(rawName).replace(".", "").toLowerCase();
      const safeExt = new Set(["png", "jpg", "jpeg", "webp", "gif"]).has(ext) ? (ext === "jpeg" ? "jpg" : ext) : "jpg";
      const fname = `${String(track.hash || track.id).slice(0, 16)}.${safeExt}`;
      await fsp.writeFile(path.join(ARTWORK_DIR, fname), buf);
      track.artworkFile = fname;
      await syncUpdatedTrackMetadata(track);
      await store.save();
      broadcastState();
      return sendJson(res, 200, { ok: true, artworkFile: fname });
    }

    if (pathname.startsWith("/api/tracks/") && pathname.endsWith("/artwork") && req.method === "DELETE") {
      const id = safeDecodeUri(pathname.slice("/api/tracks/".length, -"/artwork".length));
      const track = store.data.tracks[id];
      if (!track) return sendJson(res, 404, { error: "Track not found" });
      const prevArt = track.artworkFile || "";
      track.artworkFile = "";
      await syncUpdatedTrackMetadata(track);
      if (prevArt) {
        const stillUsed = Object.values(store.data.tracks).some((t) => t.id !== id && t.artworkFile === prevArt);
        if (!stillUsed) {
          await fsp.unlink(path.join(ARTWORK_DIR, path.basename(prevArt))).catch(() => {});
        }
      }
      await store.save();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/tracks/upload-complete" && req.method === "POST") {
      await store.save();
      triggerBufferSync();
      broadcastState();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/metadata/scan" && req.method === "POST") {
      const body = await readJsonBody(req);
      const pl = body.playlistId ? store.data.playlists[body.playlistId] : null;
      const targetIds = Array.isArray(body.trackIds) && body.trackIds.length > 0
        ? body.trackIds
        : pl
          ? pl.trackIds
          : null;
      const result = await backfillMetadata({
        force: Boolean(body.force),
        trackIds: targetIds,
        fetchOnline: body.fetchOnline !== false,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === "/songbird.user.js" && req.method === "GET") {
      const content = await fsp.readFile(USERSCRIPT_PATH, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.end(content);
    }

    // Artwork route
    if (pathname.startsWith("/artwork/") && req.method === "GET") {
      const file = path.basename(safeDecodeUri(pathname.slice("/artwork/".length)));
      const artPath = path.normalize(path.join(ARTWORK_DIR, file));
      if (!artPath.startsWith(ARTWORK_DIR + path.sep) || !fs.existsSync(artPath)) {
        res.writeHead(404);
        return res.end("Not found");
      }
      const ext = path.extname(artPath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "image/jpeg",
        "Cache-Control": "no-cache",
      });
      return fs.createReadStream(artPath).pipe(res);
    }

    // Static UI files
    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
    if (!safePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      return fs.createReadStream(safePath).pipe(res);
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    console.error("HTTP error:", req.method, req.url, err);
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url || "/ws", "http://127.0.0.1");
  const clientType = url.searchParams.get("client") || "ui";

  if (clientType === "bc") {
    const tabId = url.searchParams.get("tabId") || crypto.randomBytes(6).toString("hex");
    const usVer = url.searchParams.get("v") || "";
    ws._needsSyncOnConnect = true;
    bcClients.add(ws);
    bcClientMeta.set(ws, {
      tabId,
      userscriptVersion: usVer,
      playerName: "",
      playerId: null,
      inRoom: false,
      isAdmin: false,
      roomName: "",
      statusData: null,
      connectedAt: Date.now(),
      lastStatusAt: Date.now(),
    });
    if (!activeBcWs || activeBcWs.readyState !== 1) {
      setActiveBcClient(ws);
    } else {
      ws.send(JSON.stringify({ type: "bc_active_state", active: false }));
      broadcastToast("Multiple BC tabs connected — choose which character to control in the top bar.");
    }
    if (usVer !== expectedUserscriptVersion) {
      broadcastToast("BondageClub userscript is outdated — click Userscript in the top bar to update.");
    }
    broadcastState();
  } else {
    uiClients.add(ws);
    ws.send(JSON.stringify({ type: "state", data: getFullState() }));
  }

  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type === "bc_status") {
        const meta = bcClientMeta.get(ws) || {};
        const metaChanged =
          meta.playerName !== (msg.data?.playerName || "") ||
          meta.roomName !== (msg.data?.roomName || "") ||
          meta.inRoom !== Boolean(msg.data?.inRoom) ||
          meta.isAdmin !== Boolean(msg.data?.isAdmin);
        bcClientMeta.set(ws, {
          ...meta,
          tabId: msg.data?.tabId || meta.tabId || "",
          userscriptVersion: msg.data?.userscriptVersion || meta.userscriptVersion || "",
          playerName: msg.data?.playerName || "",
          playerId: msg.data?.playerId ?? null,
          inRoom: Boolean(msg.data?.inRoom),
          isAdmin: Boolean(msg.data?.isAdmin),
          roomName: msg.data?.roomName || "",
          statusData: msg.data || null,
          lastStatusAt: Date.now(),
        });

        if (ws !== activeBcWs) {
          if (metaChanged) broadcastState();
          return;
        }

        bcStatus = {
          ...bcStatus,
          ...msg.data,
          connected: true,
          lastUpdated: Date.now(),
        };
        syncRemoteTrackInfo();
        broadcastState();

        const np = store.data.nowPlaying;
        const remoteUrl = String(msg.data?.roomMusicUrl || msg.data?.musicUrl || "").trim();

        // Detect when a song in the Request List plays and finishes in the room
        if (msg.data?.inRoom && Array.isArray(store.data.requestList) && store.data.requestList.length > 0) {
          const matchedReq = remoteUrl
            ? store.data.requestList.find((it) => it.publicUrl && it.publicUrl === remoteUrl)
            : null;
          if (matchedReq) {
            if (!msg.data.paused && msg.data.currentTime > 0.5 && activeRequestPlayUrl !== remoteUrl) {
              activeRequestPlayUrl = remoteUrl;
              broadcastState();
            }
            if (
              msg.data.musicUrl === remoteUrl &&
              msg.data.duration > 2 &&
              msg.data.paused &&
              msg.data.currentTime >= msg.data.duration - 1.5
            ) {
              activeRequestPlayUrl = "";
              await removeRequestListItem(matchedReq.id);
              broadcastToast(`Removed finished request "${matchedReq.title}" from Request List.`);
            }
          } else if (activeRequestPlayUrl && remoteUrl !== activeRequestPlayUrl) {
            const prevUrl = activeRequestPlayUrl;
            activeRequestPlayUrl = "";
            const prevItem = await removeRequestListItem(prevUrl);
            if (prevItem) {
              broadcastToast(`Removed finished request "${prevItem.title}" from Request List.`);
            }
          }
        }

        if (np && !store.data.localOnly && msg.data?.inRoom) {
          const now = Date.now();
          if (
            !np.localOnly &&
            np.publicUrl &&
            remoteUrl &&
            remoteUrl !== np.publicUrl &&
            now - (np.startedAt || 0) > 4000
          ) {
            store.data.nowPlaying = null;
            ws._needsSyncOnConnect = false;
            await store.save();
            triggerBufferSync();
            syncRemoteTrackInfo();
            broadcastState();
            broadcastToast("Room music changed remotely — SongBird yielded.");
            return;
          }
          if (!np.paused) {
            if (
              !holdAutoAdvance &&
              store.data.autoDj &&
              msg.data.musicUrl === np.publicUrl &&
              msg.data.duration > 2 &&
              msg.data.paused &&
              msg.data.currentTime >= msg.data.duration - 1.0 &&
              now - lastAutoAdvanceAt > 2500
            ) {
              lastAutoAdvanceAt = now;
              await playNext({ fromEnded: true }).catch((e) => console.error("Auto-DJ recovery next failed:", e));
            } else if (ws._needsSyncOnConnect && msg.data?.inRoom) {
              const elapsedSec = (now - (np.startedAt || now)) / 1000;
              if (!holdAutoAdvance && store.data.autoDj && np.duration > 5 && elapsedSec > np.duration + 4) {
                ws._needsSyncOnConnect = false;
                lastAutoAdvanceAt = now;
                await playNext({ fromEnded: true }).catch((e) => console.error("Auto-DJ reconnect next failed:", e));
              } else if (
                msg.data?.isAdmin &&
                (!remoteUrl || (remoteUrl === np.publicUrl && !msg.data.musicUrl && msg.data.paused)) &&
                np.publicUrl
              ) {
                if (now - lastBcRecoveryAt > 5000) {
                  ws._needsSyncOnConnect = false;
                  lastBcRecoveryAt = now;
                  ws.send(JSON.stringify(buildPlayUrlPayload(np, { silent: true })));
                }
              } else if (remoteUrl === np.publicUrl && !msg.data.paused) {
                ws._needsSyncOnConnect = false;
              }
            }
          }
        }
      } else if (msg.type === "bc_track_ended") {
        if (ws !== activeBcWs || store.data.localOnly || holdAutoAdvance) return;
        const now = Date.now();
        if (store.data.autoDj && now - lastAutoAdvanceAt > 2500) {
          lastAutoAdvanceAt = now;
          await playNext({ fromEnded: true }).catch((e) => console.error("Auto-DJ next failed:", e));
        }
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.on("close", () => {
    bcClients.delete(ws);
    bcClientMeta.delete(ws);
    uiClients.delete(ws);
    if (clientType === "bc") {
      if (ws === activeBcWs) {
        const nextActive = bcClients.size === 1 ? [...bcClients][0] : null;
        setActiveBcClient(nextActive);
      }
      broadcastState();
    }
  });
});

// Sweep stale/crashed BC tab sockets and advance Auto-DJ if a song ended while disconnected
setInterval(() => {
  const now = Date.now();
  for (const clientWs of [...bcClients]) {
    const meta = bcClientMeta.get(clientWs);
    const lastSeen = meta?.lastStatusAt || meta?.connectedAt || 0;
    if (lastSeen && now - lastSeen > 12000) {
      bcClients.delete(clientWs);
      bcClientMeta.delete(clientWs);
      try {
        clientWs.terminate();
      } catch {
        // Ignore termination errors
      }
      if (clientWs === activeBcWs) {
        const nextActive = bcClients.size === 1 ? [...bcClients][0] : null;
        setActiveBcClient(nextActive);
        broadcastState();
      }
    }
  }

  const np = store.data.nowPlaying;
  if (!store.data.autoDj || holdAutoAdvance || !np || store.data.localOnly || np.paused) return;
  if (!np.duration || np.duration <= 5) return;
  const elapsedSec = (now - (np.startedAt || now)) / 1000;
  if (elapsedSec <= np.duration + 12) return;
  const remoteUrl = bcStatus.roomMusicUrl || bcStatus.musicUrl || "";
  if (bcStatus.connected && bcStatus.inRoom && remoteUrl && remoteUrl !== np.publicUrl) return;
  const bcStillPlayingSame =
    bcStatus.connected &&
    bcStatus.inRoom &&
    bcStatus.musicUrl === np.publicUrl &&
    !bcStatus.paused &&
    bcStatus.currentTime < np.duration - 1;
  if (bcStillPlayingSame) return;
  if (now - lastAutoAdvanceAt > 5000) {
    lastAutoAdvanceAt = now;
    playNext({ fromEnded: true }).catch((e) => console.error("Auto-DJ watchdog failed:", e));
  }
}, 5000).unref();

/**
 * Parses an M3U/M3U8 playlist string and matches entries against tracks in the
 * library by external URL, filename (exact or case-insensitive basename), local
 * path, or #EXTINF display title.
 */
function matchM3uTracks(m3uContent, tracksMap) {
  const allTracks = Object.values(tracksMap || {});
  const byUrl = new Map();
  const byFilenameExact = new Map();
  const byFilenameLower = new Map();
  const byLocalPath = new Map();
  const byDisplayLower = new Map();
  const byTitleLower = new Map();

  for (const track of allTracks) {
    if (!track) continue;
    if (track.externalUrl && !byUrl.has(track.externalUrl)) byUrl.set(track.externalUrl, track.id);
    if (track.filename) {
      if (!byFilenameExact.has(track.filename)) byFilenameExact.set(track.filename, track.id);
      const lowerFile = track.filename.toLowerCase();
      if (!byFilenameLower.has(lowerFile)) byFilenameLower.set(lowerFile, track.id);
    }
    if (track.localPath && !byLocalPath.has(track.localPath)) byLocalPath.set(track.localPath, track.id);
    const display = (track.artist ? `${track.artist} - ${track.title}` : track.title || "").trim().toLowerCase();
    if (display && !byDisplayLower.has(display)) byDisplayLower.set(display, track.id);
    const titleLower = String(track.title || "").trim().toLowerCase();
    if (titleLower && !byTitleLower.has(titleLower)) byTitleLower.set(titleLower, track.id);
  }

  const matchedIds = [];
  const seenIds = new Set();
  const unmatched = [];
  let pendingExtinfTitle = "";

  for (const rawLine of String(m3uContent || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.toUpperCase().startsWith("#EXTINF:")) {
        const commaIdx = line.indexOf(",");
        pendingExtinfTitle = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : "";
      }
      continue;
    }

    const cleaned = line.replace(/^["']|["']$/g, "").trim();
    const normalizedPath = cleaned.replace(/\\/g, "/");
    const baseName = path.posix.basename(normalizedPath);
    const extinfLower = pendingExtinfTitle.toLowerCase();
    pendingExtinfTitle = "";

    const matchedId =
      byUrl.get(cleaned) ||
      byFilenameExact.get(cleaned) ||
      byFilenameExact.get(baseName) ||
      byFilenameLower.get(baseName.toLowerCase()) ||
      byLocalPath.get(cleaned) ||
      (extinfLower ? byDisplayLower.get(extinfLower) || byTitleLower.get(extinfLower) : null);

    if (matchedId) {
      if (!seenIds.has(matchedId)) {
        seenIds.add(matchedId);
        matchedIds.push(matchedId);
      }
    } else {
      unmatched.push(baseName || cleaned);
    }
  }

  return { matchedIds, unmatched };
}

/**
 * Populates missing track metadata, duration, artwork, and embedded lyrics
 * from local audio tags (and optionally online sources).
 */
async function backfillMetadata({ force = false, trackIds = null, fetchOnline = false } = {}) {
  const list = trackIds
    ? trackIds.map((id) => store.data.tracks[id]).filter(Boolean)
    : Object.values(store.data.tracks);

  let scanned = 0;
  let updated = false;
  for (const track of list) {
    if (track.externalUrl || !track.localPath || !fs.existsSync(track.localPath)) continue;
    const needsLocal =
      force ||
      !track.metaLoaded ||
      track.genre === undefined ||
      track.year === undefined ||
      track.lyricsFile === undefined;
    const needsOnlineMeta =
      fetchOnline &&
      (!track.artist || !track.album || !track.genre || !track.year || !track.artworkFile);
    const needsOnlineLyrics =
      fetchOnline && !track.lyricsFile && (force || !track.lyricsChecked);
    if (!needsLocal && !needsOnlineMeta && !needsOnlineLyrics) continue;

    if (needsLocal) {
      const meta = await extractTrackMetadata(track.localPath, track.hash);
      track.artist = force ? (meta.artist || track.artist) : (track.artist || meta.artist);
      track.album = force ? (meta.album || track.album) : (track.album || meta.album);
      track.genre = force ? (meta.genre || track.genre) : (track.genre ?? meta.genre);
      track.year = force ? (meta.year || track.year) : (track.year ?? meta.year);
      track.releaseDate = force
        ? (meta.releaseDate || track.releaseDate)
        : (track.releaseDate ?? meta.releaseDate);
      track.duration = track.duration || meta.duration;
      track.artworkFile = track.artworkFile || meta.artworkFile;
      track.lyricsFile = track.lyricsFile || meta.lyricsFile;
      if (meta.tagTitle && track.title === cleanTitleFromFilename(track.filename)) {
        track.title = meta.tagTitle;
      }
      track.metaLoaded = true;
    }

    let didNetwork = false;
    if (fetchOnline && (force || !track.metaChecked) && (!track.artist || !track.album || !track.genre || !track.year || !track.artworkFile)) {
      track.metaChecked = true;
      const onlineMeta = await fetchOnlineMetadata(track);
      didNetwork = true;
      applyMissingOnlineMetadata(track, onlineMeta);
    }
    if (fetchOnline && !track.lyricsFile && (force || !track.lyricsChecked)) {
      track.lyricsChecked = true;
      const onlineLyrics = await fetchOnlineLyrics(track);
      didNetwork = true;
      if (onlineLyrics?.lyricsFile) {
        track.lyricsFile = onlineLyrics.lyricsFile;
      }
    }

    updated = true;
    scanned++;

    if (scanned % 25 === 0) {
      await store.save();
      broadcastState();
    }
    if (didNetwork) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (updated) {
    await store.save();
    broadcastState();
  }
  return { scanned, total: list.length };
}

/** Starts the SongBird HTTP/WebSocket server and initializes rolling-buffer cleanup. */
async function main() {
  await store.init();
  await checkYouTubeSupport();
  if (store.cleanupUnusedEphemeralTracks(URL_CACHE_DIR) > 0) {
    await store.save();
  }
  pruneOrphanedUrlCacheFiles().catch(() => {});
  triggerBufferSync();
  const activeReqKeys = new Set(
    (store.data.requestList || [])
      .slice(0, REQUEST_LIST_PRELOAD_COUNT)
      .map((it) => it.key)
      .filter(Boolean),
  );
  r2Buffer.pruneOrphanedObjects(store.data.tracks, getDesiredBufferIds()).catch(() => {});
  r2Buffer.pruneRequestObjects(activeReqKeys).catch(() => {});
  syncRequestListPreload().catch(() => {});
  backfillMetadata().catch(() => {});
  r2Buffer.getStats(store, { force: false }).then(() => store.save()).catch(() => {});
  setInterval(() => {
    if (!config.cfAnalyticsToken) return;
    r2Buffer
      .getStats(store, { force: false })
      .then(async (stats) => {
        if (stats?.source === "cloudflare") {
          await store.save();
          broadcastState();
        }
      })
      .catch(() => {});
  }, 5 * 60 * 1000).unref();
  server.listen(config.port, "127.0.0.1", () => {
    console.log(`SongBird running at http://127.0.0.1:${config.port}`);
  });
}

process.on("unhandledRejection", (err) => {
  console.error("Unhandled promise rejection:", err);
});

main().catch((err) => {
  console.error("Failed to start SongBird:", err);
  process.exit(1);
});
