/**
 * @fileoverview Persisted JSON store for SongBird tracks, playlists, Play Queue
 * state, history, and monthly R2 usage counters.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, ensureDataDirs } from "./config.js";

export const STORE_PATH = path.join(DATA_DIR, "store.json");

/**
 * Creates the initial persisted store structure.
 */
function createDefaultStore() {
  const defaultId = "pl_default";
  return {
    tracks: {},
    playlists: {
      [defaultId]: {
        id: defaultId,
        name: "Main Playlist",
        trackIds: [],
        createdAt: Date.now(),
      },
    },
    activePlaylistId: defaultId,
    playlistOrder: [defaultId],
    pendingPlaylistId: null,
    pendingStartIndex: 0,
    requests: [],
    requestDelays: [],
    requestList: [],
    currentIndex: -1,
    nowPlaying: null,
    autoDj: true,
    loopPlaylist: true,
    loopTrack: false,
    noRepeat: false,
    localOnly: false,
    shuffle: false,
    queueAppended: false,
    shuffleOrder: [],
    shuffleIndex: -1,
    announceMode: "private",
    includeLyrics: false,
    roomBackgroundKey: "",
    roomBackgroundUrl: "",
    history: [],
    usageByMonth: {},
    analyticsCache: null,
  };
}

/**
 * Persisted JSON store for SongBird tracks, playlists, queue state, and usage counters.
 */
export class Store {
  constructor() {
    this.data = createDefaultStore();
  }

  /** Initializes the store from disk, normalizing playlists and shuffle state. */
  async init() {
    await ensureDataDirs();
    if (fs.existsSync(STORE_PATH)) {
      try {
        const parsed = JSON.parse(await fsp.readFile(STORE_PATH, "utf8"));
        this.data = { ...createDefaultStore(), ...parsed };
      } catch {
        this.data = createDefaultStore();
      }
    }
    if (!this.data.playlists[this.data.activePlaylistId]) {
      const firstId = Object.keys(this.data.playlists)[0];
      if (firstId) {
        this.data.activePlaylistId = firstId;
      } else {
        const def = createDefaultStore();
        this.data.playlists = def.playlists;
        this.data.activePlaylistId = def.activePlaylistId;
      }
    }
    const existingIds = Object.keys(this.data.playlists);
    const ordered = (Array.isArray(this.data.playlistOrder) ? this.data.playlistOrder : []).filter(
      (id) => Boolean(this.data.playlists[id])
    );
    for (const id of existingIds) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    this.data.playlistOrder = ordered;
    if (this.data.shuffle) {
      this.syncShuffleOrder();
    }
    await this.save();
  }

  /**
   * Atomically persists `this.data` to `store.json`, serializing concurrent saves
   * so parallel writes never collide on the same `.tmp` file.
   */
  save() {
    const run = async () => {
      await ensureDataDirs();
      const tmp = `${STORE_PATH}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf8");
      await fsp.rename(tmp, STORE_PATH);
    };
    const next = (this._saveChain || Promise.resolve()).then(run, run);
    this._saveChain = next.catch(() => {});
    return next;
  }

  /** Returns the currently active playlist object, or `null` if none exists. */
  getActivePlaylist() {
    return this.data.playlists[this.data.activePlaylistId] || null;
  }

  /**
   * Builds a randomized `shuffleOrder` (spacing tracks by the same artist)
   * without modifying the underlying playlist.
   */
  buildShuffleOrder(pl = this.getActivePlaylist(), currentTrackId = null, trackIdsOverride = null) {
    const sourceIds = Array.isArray(trackIdsOverride) ? trackIdsOverride : (pl?.trackIds || []);
    if (sourceIds.length === 0) {
      this.data.shuffleOrder = [];
      this.data.shuffleIndex = -1;
      return;
    }
    const valid = sourceIds.filter((tid) => Boolean(this.data.tracks[tid]));
    const rest = currentTrackId ? valid.filter((tid) => tid !== currentTrackId) : [...valid];
    for (let index = rest.length - 1; index > 0; index--) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [rest[index], rest[swapIndex]] = [rest[swapIndex], rest[index]];
    }

    const MIN_ARTIST_GAP = 10;
    const artistKey = (tid) => {
      const a = String(this.data.tracks[tid]?.artist || "").trim().toLowerCase();
      return a || `__untagged_${tid}`;
    };

    const result = [];
    const lastArtistPos = new Map();
    if (currentTrackId && valid.includes(currentTrackId)) {
      result.push(currentTrackId);
      lastArtistPos.set(artistKey(currentTrackId), 0);
    }

    const pool = [...rest];
    while (pool.length > 0) {
      const pos = result.length;
      let chosenIdx = -1;

      // First pass: pick first randomized track whose artist hasn't played within MIN_ARTIST_GAP
      for (let poolIndex = 0; poolIndex < pool.length; poolIndex++) {
        const ak = artistKey(pool[poolIndex]);
        const prev = lastArtistPos.get(ak);
        if (prev === undefined || pos - prev > MIN_ARTIST_GAP) {
          chosenIdx = poolIndex;
          break;
        }
      }

      // Fallback: pick the track whose artist was played longest ago
      if (chosenIdx === -1) {
        let bestGap = -1;
        for (let poolIndex = 0; poolIndex < pool.length; poolIndex++) {
          const ak = artistKey(pool[poolIndex]);
          const prev = lastArtistPos.get(ak) ?? -1;
          const gap = pos - prev;
          if (gap > bestGap) {
            bestGap = gap;
            chosenIdx = poolIndex;
          }
        }
      }

      const [chosenTid] = pool.splice(chosenIdx, 1);
      result.push(chosenTid);
      lastArtistPos.set(artistKey(chosenTid), pos);
    }

    this.data.shuffleOrder = result;
    this.data.shuffleIndex = currentTrackId && valid.includes(currentTrackId) ? 0 : -1;
  }

  /** Synchronizes `shuffleOrder` with current library/playlist tracks while preserving order. */
  syncShuffleOrder() {
    const pl = this.getActivePlaylist();
    if (!pl && !this.data.queueAppended) {
      this.data.shuffleOrder = [];
      this.data.shuffleIndex = -1;
      return;
    }
    const curTid =
      this.data.shuffleIndex >= 0 ? this.data.shuffleOrder?.[this.data.shuffleIndex] : null;
    if (this.data.queueAppended) {
      this.data.shuffleOrder = (Array.isArray(this.data.shuffleOrder) ? this.data.shuffleOrder : []).filter(
        (tid) => Boolean(this.data.tracks[tid])
      );
      if (curTid) {
        this.data.shuffleIndex = this.data.shuffleOrder.indexOf(curTid);
      }
      if (this.data.shuffleIndex >= this.data.shuffleOrder.length) {
        this.data.shuffleIndex = -1;
      }
      return;
    }
    const validSet = new Set(pl.trackIds.filter((tid) => Boolean(this.data.tracks[tid])));
    const kept = (Array.isArray(this.data.shuffleOrder) ? this.data.shuffleOrder : []).filter(
      (tid) => validSet.has(tid)
    );
    const keptSet = new Set(kept);
    const added = [...validSet].filter((tid) => !keptSet.has(tid));
    for (let index = added.length - 1; index > 0; index--) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [added[index], added[swapIndex]] = [added[swapIndex], added[index]];
    }
    this.data.shuffleOrder = [...kept, ...added];
    if (curTid) {
      this.data.shuffleIndex = this.data.shuffleOrder.indexOf(curTid);
    }
    if (this.data.shuffleIndex >= this.data.shuffleOrder.length) {
      this.data.shuffleIndex = -1;
    }
  }

  /** Returns true if `trackId` is currently present in Play History. */
  isTrackRecentlyPlayed(trackId) {
    return Array.isArray(this.data.history) && this.data.history.some((h) => h.trackId === trackId);
  }

  /**
   * Ensures `requestDelays` is a non-negative number array matching `requests.length`.
   */
  ensureRequestDelays() {
    if (!Array.isArray(this.data.requests)) this.data.requests = [];
    if (!Array.isArray(this.data.requestDelays)) this.data.requestDelays = [];
    while (this.data.requestDelays.length < this.data.requests.length) {
      this.data.requestDelays.push(0);
    }
    if (this.data.requestDelays.length > this.data.requests.length) {
      this.data.requestDelays.length = this.data.requests.length;
    }
    this.data.requestDelays = this.data.requestDelays.map((d) => Math.max(0, Number(d) || 0));
  }

  /**
   * Inserts a track into the injected requests queue.
   * When No Repeat is enabled and the track is already queued, bumps it to the top instead of duplicating.
   */
  insertRequest(trackId, { position = "end" } = {}) {
    this.ensureRequestDelays();
    if (this.data.noRepeat) {
      const existingIdx = this.data.requests.indexOf(trackId);
      if (existingIdx !== -1) {
        this.removeRequestAt(existingIdx);
        this.data.requests.unshift(trackId);
        this.data.requestDelays.unshift(0);
        return { bumped: true };
      }
    }
    if (position === "next") {
      this.data.requests.unshift(trackId);
      this.data.requestDelays.unshift(0);
    } else {
      this.data.requests.push(trackId);
      this.data.requestDelays.push(0);
    }
    return { bumped: false };
  }

  /**
   * Removes an injected request by index while preserving delay spacing for following requests.
   */
  removeRequestAt(idx) {
    this.ensureRequestDelays();
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.data.requests.length) {
      return false;
    }
    this.data.requests.splice(idx, 1);
    const [removedDelay] = this.data.requestDelays.splice(idx, 1);
    if (removedDelay > 0 && idx < this.data.requestDelays.length) {
      this.data.requestDelays[idx] += removedDelay;
    }
    return true;
  }

  /**
   * Computes the ordered list of upcoming trackIds (interleaving inserted songs + active/pending playlist).
   */
  getUpcomingTrackIds(limit = 10, excludedIds = null) {
    this.ensureRequestDelays();
    const plUpcoming = [];
    const targetPlId = this.data.pendingPlaylistId || this.data.activePlaylistId;
    const pl = this.data.playlists[targetPlId];
    const shouldSkip = (tid) =>
      (excludedIds && excludedIds.has(tid)) || (this.data.noRepeat && this.isTrackRecentlyPlayed(tid));

    if (pl && pl.trackIds.length > 0) {
      if (!this.data.pendingPlaylistId && this.data.shuffle) {
        this.syncShuffleOrder();
        const order = this.data.shuffleOrder;
        if (order.length > 0) {
          const startIdx = Math.max(0, this.data.shuffleIndex + 1);
          if (this.data.loopPlaylist) {
            for (let offset = 0; offset < order.length && plUpcoming.length < limit; offset++) {
              const tid = order[(startIdx + offset) % order.length];
              if (this.data.tracks[tid] && !shouldSkip(tid)) plUpcoming.push(tid);
            }
          } else {
            for (let idx = startIdx; idx < order.length && plUpcoming.length < limit; idx++) {
              const tid = order[idx];
              if (this.data.tracks[tid] && !shouldSkip(tid)) plUpcoming.push(tid);
            }
          }
        }
      } else {
        const startIdx = this.data.pendingPlaylistId
          ? Math.max(0, Math.min(this.data.pendingStartIndex || 0, pl.trackIds.length - 1))
          : Math.max(0, this.data.currentIndex + 1);
        const total = pl.trackIds.length;
        if (this.data.loopPlaylist) {
          for (let offset = 0; offset < total && plUpcoming.length < limit; offset++) {
            const idx = (startIdx + offset) % total;
            const tid = pl.trackIds[idx];
            if (this.data.tracks[tid] && !shouldSkip(tid)) plUpcoming.push(tid);
          }
        } else {
          for (let idx = startIdx; idx < total && plUpcoming.length < limit; idx++) {
            const tid = pl.trackIds[idx];
            if (this.data.tracks[tid] && !shouldSkip(tid)) plUpcoming.push(tid);
          }
        }
      }
    }

    const upcoming = [];
    let plPtr = 0;
    for (let reqIndex = 0; reqIndex < this.data.requests.length && upcoming.length < limit; reqIndex++) {
      const wait = this.data.requestDelays[reqIndex] || 0;
      for (let waitIndex = 0; waitIndex < wait && plPtr < plUpcoming.length && upcoming.length < limit; waitIndex++) {
        upcoming.push(plUpcoming[plPtr++]);
      }
      const reqTid = this.data.requests[reqIndex];
      if (this.data.tracks[reqTid] && upcoming.length < limit) {
        upcoming.push(reqTid);
      }
    }
    while (plPtr < plUpcoming.length && upcoming.length < limit) {
      upcoming.push(plUpcoming[plPtr++]);
    }
    return upcoming;
  }

  addTrack({
    title,
    filename,
    ext,
    localPath,
    size,
    hash,
    managed,
    artist = "",
    album = "",
    genre = "",
    year = 0,
    releaseDate = "",
    duration = 0,
    artworkFile = "",
    lyricsFile = "",
    metaLoaded = false,
  }) {
    // Reuse existing track if same content hash & file still exists
    const existing = Object.values(this.data.tracks).find(
      (t) => t.hash === hash && fs.existsSync(t.localPath)
    );
    if (existing) return existing;

    const id = "tr_" + crypto.randomBytes(6).toString("hex");
    const track = {
      id,
      title,
      filename,
      ext,
      localPath,
      size,
      hash,
      managed: Boolean(managed),
      artist,
      album,
      genre,
      year,
      releaseDate,
      duration,
      artworkFile,
      lyricsFile,
      metaLoaded: Boolean(metaLoaded),
      addedAt: Date.now(),
    };
    this.data.tracks[id] = track;
    return track;
  }

  addExternalTrack({ url, title }) {
    const id = "tr_url_" + crypto.randomBytes(5).toString("hex");
    const parsed = new URL(url);
    const base = path.basename(parsed.pathname) || "External Track";
    const ext = path.extname(parsed.pathname).toLowerCase() === ".mp4" ? ".mp4" : ".mp3";
    const cleanTitle =
      String(title || "").trim() ||
      path.basename(base, path.extname(base)).replace(/[_-]+/g, " ").trim() ||
      parsed.hostname;
    const track = {
      id,
      title: cleanTitle.slice(0, 120),
      filename: base,
      ext,
      externalUrl: url,
      ephemeral: true,
      localPath: "",
      size: 0,
      hash: "",
      managed: false,
      artist: parsed.hostname,
      album: "",
      genre: "",
      year: 0,
      releaseDate: "",
      duration: 0,
      artworkFile: "",
      metaLoaded: true,
      addedAt: Date.now(),
    };
    this.data.tracks[id] = track;
    return track;
  }

  /**
   * Returns true if any playlist (other than excludeId) already uses the given
   * name (case-insensitive, trimmed).
   */
  hasPlaylistName(name, excludeId = null) {
    const normalized = String(name || "").trim().toLowerCase();
    if (!normalized) return false;
    return Object.values(this.data.playlists || {}).some(
      (pl) => pl && pl.id !== excludeId && String(pl.name || "").trim().toLowerCase() === normalized
    );
  }

  /**
   * Registers (or updates) an ephemeral track backed by a downloaded URL audio
   * file in the local URL cache so it can be buffered and played via R2.
   */
  addCachedUrlTrack({ url, localPath, filename, ext, size, hash, title, meta = {} }) {
    const existing = Object.values(this.data.tracks).find(
      (t) => t?.ephemeral && !t.externalUrl && (t.sourceUrl === url || (hash && t.hash === hash))
    );
    if (existing) {
      existing.sourceUrl = url;
      existing.localPath = localPath;
      existing.filename = filename;
      existing.ext = ext;
      existing.size = size;
      existing.hash = hash;
      if (title) existing.title = String(title).slice(0, 120);
      return existing;
    }

    const id = "tr_url_" + crypto.randomBytes(5).toString("hex");
    const track = {
      id,
      title: String(title || "URL Track").trim().slice(0, 120) || "URL Track",
      filename,
      ext,
      sourceUrl: url,
      ephemeral: true,
      localPath,
      size,
      hash,
      managed: true,
      artist: meta.artist || "",
      album: meta.album || "",
      genre: meta.genre || "",
      year: meta.year || 0,
      releaseDate: meta.releaseDate || "",
      duration: meta.duration || 0,
      artworkFile: meta.artworkFile || "",
      metaLoaded: true,
      addedAt: Date.now(),
    };
    this.data.tracks[id] = track;
    return track;
  }

  /**
   * Removes ephemeral tracks (and their local URL-cache files) that are no
   * longer playing, queued in requests, or referenced by any playlist.
   */
  cleanupUnusedEphemeralTracks(urlCacheDir = "") {
    const inUse = new Set();
    if (this.data.nowPlaying?.trackId) inUse.add(this.data.nowPlaying.trackId);
    for (const tid of this.data.requests || []) inUse.add(tid);
    for (const pl of Object.values(this.data.playlists || {})) {
      for (const tid of pl?.trackIds || []) inUse.add(tid);
    }

    const activePaths = new Set();
    for (const [tid, t] of Object.entries(this.data.tracks || {})) {
      if (t?.localPath && (!t.ephemeral || inUse.has(tid))) {
        activePaths.add(t.localPath);
      }
    }

    let removed = 0;
    for (const [tid, t] of Object.entries(this.data.tracks || {})) {
      if (!t?.ephemeral || inUse.has(tid)) continue;
      if (t.localPath && !activePaths.has(t.localPath)) {
        const inUrlCache = urlCacheDir && t.localPath.startsWith(urlCacheDir);
        if (inUrlCache || t.managed) {
          try {
            if (fs.existsSync(t.localPath)) fs.unlinkSync(t.localPath);
          } catch {
            // Best-effort temp file cleanup
          }
        }
      }
      delete this.data.tracks[tid];
      removed++;
    }
    return removed;
  }

  /** Creates and registers a new playlist in `playlistOrder`. */
  createPlaylist(name) {
    const id = "pl_" + crypto.randomBytes(5).toString("hex");
    const pl = {
      id,
      name: String(name || "Untitled Playlist").trim().slice(0, 80) || "Untitled Playlist",
      trackIds: [],
      createdAt: Date.now(),
    };
    this.data.playlists[id] = pl;
    if (!this.data.playlistOrder.includes(id)) {
      this.data.playlistOrder.push(id);
    }
    return pl;
  }

  /** Records a played track at the front of Play History (deduplicating prior entries). */
  recordHistory(track, playlistName = "") {
    if (!Array.isArray(this.data.history)) this.data.history = [];
    this.data.history = this.data.history.filter((h) => h.trackId !== track.id);
    this.data.history.unshift({
      trackId: track.id,
      title: track.title,
      artist: track.artist || "",
      album: track.album || "",
      artworkFile: track.artworkFile || "",
      duration: track.duration || 0,
      playlistName,
      playedAt: Date.now(),
    });
    if (this.data.history.length > 200) {
      this.data.history.length = 200;
    }
  }

  /** Returns or initializes the usage counter bucket for `monthKey`. */
  getMonthUsage(monthKey = new Date().toISOString().slice(0, 7)) {
    if (!this.data.usageByMonth || typeof this.data.usageByMonth !== "object") {
      this.data.usageByMonth = {};
    }
    if (!this.data.usageByMonth[monthKey]) {
      this.data.usageByMonth[monthKey] = {
        classA: 0,
        classB: 0,
        uploads: 0,
        deletes: 0,
        plays: 0,
      };
    }
    return this.data.usageByMonth[monthKey];
  }

  /** Increments monthly R2 Class A/B and playback usage counters. */
  recordUsage(kind, amount = 1) {
    const usage = this.getMonthUsage();
    if (kind === "upload") {
      usage.uploads += amount;
      usage.classA += amount;
    } else if (kind === "delete") {
      usage.deletes += amount;
    } else if (kind === "list") {
      usage.classA += amount;
    } else if (kind === "head") {
      usage.classB += amount;
    } else if (kind === "play") {
      usage.plays += amount;
    }
  }
}
