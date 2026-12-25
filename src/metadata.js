/**
 * @fileoverview Audio metadata, artwork, and lyrics extraction plus online
 * iTunes, LRCLIB, and lyrics.ovh lookup helpers.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parseBuffer, parseFile } from "music-metadata";
import { ARTWORK_DIR, LYRICS_DIR, ensureDataDirs } from "./config.js";

/** Maps an image MIME type to a file extension for cached artwork. */
function artworkExtFromMime(mime = "") {
  const m = mime.toLowerCase();
  if (m.includes("png")) return ".png";
  if (m.includes("webp")) return ".webp";
  return ".jpg";
}

/**
 * Extracts normalized tags, embedded artwork buffer, and embedded lyrics text
 * from a parsed `music-metadata` result.
 */
function parseCommonMetadata(meta) {
  const common = meta?.common || {};
  const format = meta?.format || {};
  const pic = Array.isArray(common.picture) && common.picture[0];
  const artworkBuf = pic && pic.data ? Buffer.from(pic.data) : null;
  const artworkMime = pic?.format ? String(pic.format) : "image/jpeg";

  const genre = Array.isArray(common.genre)
    ? common.genre.join(", ").trim()
    : String(common.genre || "").trim();
  const releaseDate = String(common.date || (common.year ? String(common.year) : "")).trim();
  const year = Number.isFinite(common.year)
    ? common.year
    : parseInt(releaseDate.slice(0, 4), 10) || 0;

  let lyricsText = "";
  if (Array.isArray(common.lyrics) && common.lyrics.length > 0) {
    const first = common.lyrics[0];
    if (typeof first === "string") {
      lyricsText = first.trim();
    } else if (first && Array.isArray(first.syncText) && first.syncText.length > 0) {
      lyricsText = first.syncText
        .map((line) => {
          const txt = String(line?.text || "").trim();
          if (!txt) return "";
          if (Number.isFinite(line?.timestamp)) {
            const totalSec = Math.max(0, line.timestamp / 1000);
            const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
            const ss = (totalSec % 60).toFixed(2).padStart(5, "0");
            return `[${mm}:${ss}] ${txt}`;
          }
          return txt;
        })
        .filter(Boolean)
        .join("\n")
        .trim();
    } else if (first && typeof first.text === "string" && first.text.trim()) {
      lyricsText = first.text.trim();
    }
  }

  return {
    tagTitle: String(common.title || "").trim(),
    artist: String(common.artist || "").trim(),
    album: String(common.album || "").trim(),
    genre,
    year,
    releaseDate,
    duration: Number.isFinite(format.duration) ? Math.round(format.duration) : 0,
    artworkBuf,
    artworkMime,
    lyricsText,
  };
}

/** Parses `Artist - Title` from a filename or URL basename. */
export function parseTitleFromFilename(rawName = "") {
  const base = String(rawName || "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[_]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  const dashIdx = base.indexOf(" - ");
  if (dashIdx > 0 && dashIdx < base.length - 3) {
    return {
      artist: base.slice(0, dashIdx).trim(),
      title: base.slice(dashIdx + 3).trim(),
    };
  }
  return { artist: "", title: base };
}

/** Extracts ID3/MP4 tags, duration, embedded artwork buffer, and lyrics from an in-memory buffer. */
export async function extractMetadataFromBuffer(buf, fileInfo = undefined) {
  try {
    const meta = await parseBuffer(buf, fileInfo, { duration: true });
    return parseCommonMetadata(meta);
  } catch {
    return {
      tagTitle: "",
      artist: "",
      album: "",
      genre: "",
      year: 0,
      releaseDate: "",
      duration: 0,
      artworkBuf: null,
      artworkMime: "",
      lyricsText: "",
    };
  }
}

/** Extracts ID3/MP4 tags, duration, embedded artwork, and embedded lyrics from an audio file. */
export async function extractTrackMetadata(filePath, hash) {
  try {
    await ensureDataDirs();
    const meta = await parseFile(filePath, { duration: true });
    const parsed = parseCommonMetadata(meta);

    let artworkFile = "";
    if (parsed.artworkBuf) {
      const ext = artworkExtFromMime(parsed.artworkMime);
      const fname = `${String(hash).slice(0, 16)}${ext}`;
      const outPath = path.join(ARTWORK_DIR, fname);
      if (!fs.existsSync(outPath)) {
        await fsp.writeFile(outPath, parsed.artworkBuf);
      }
      artworkFile = fname;
    }

    let lyricsFile = "";
    if (parsed.lyricsText) {
      const lfname = `${String(hash).slice(0, 16)}.txt`;
      const lpath = path.join(LYRICS_DIR, lfname);
      await fsp.writeFile(lpath, parsed.lyricsText, "utf8");
      lyricsFile = lfname;
    }

    return {
      tagTitle: parsed.tagTitle,
      artist: parsed.artist,
      album: parsed.album,
      genre: parsed.genre,
      year: parsed.year,
      releaseDate: parsed.releaseDate,
      duration: parsed.duration,
      artworkFile,
      lyricsFile,
      metaLoaded: true,
    };
  } catch {
    return {
      tagTitle: "",
      artist: "",
      album: "",
      genre: "",
      year: 0,
      releaseDate: "",
      duration: 0,
      artworkFile: "",
      lyricsFile: "",
      metaLoaded: true,
    };
  }
}

const FETCH_HEADERS = {
  "User-Agent": "SongBird/1.0 (BondageClub Music Manager)",
};

/** Strips YouTube `- Topic` suffixes and featured artists for fallback lyrics queries. */
function cleanArtistName(artist) {
  return String(artist || "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s*\((?:feat\.|ft\.|featuring)[^)]*\)/gi, "")
    .split(/,|;|\bfeat\.?\b|\bft\.?\b/i)[0]
    .trim();
}

/** Strips parenthetical edition/feature tags from track titles for fallback queries. */
function cleanTrackTitle(title) {
  return String(title || "")
    .replace(/\s*\((?:feat\.|ft\.|featuring|remaster(?:ed)?|explicit|clean|album version|radio edit|live|acoustic|deluxe|bonus track|official[^)]*)[^)]*\)/gi, "")
    .replace(/\s*\[[^\]]*\]/g, "")
    .replace(/\s*-\s*(?:nightcore|remaster(?:ed)?(?:\s*\d{4})?|radio edit|explicit|live)\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Queries LRCLIB (`/api/get` then `/api/search`) for synced or plain lyrics. */
async function queryLrcLib(title, artist, album = "", duration = 0) {
  if (artist && title) {
    try {
      const qs = new URLSearchParams({ track_name: title, artist_name: artist });
      if (album) qs.set("album_name", album);
      if (duration > 0) qs.set("duration", String(Math.round(duration)));
      const resp = await fetch(`https://lrclib.net/api/get?${qs.toString()}`, {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(7000),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.syncedLyrics || data?.plainLyrics) return data;
      }
    } catch {
      // Fall through to search
    }
  }

  try {
    const q = [artist, title].filter(Boolean).join(" ");
    if (!q) return null;
    const resp = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
      headers: FETCH_HEADERS,
      signal: AbortSignal.timeout(7000),
    });
    if (resp.ok) {
      const list = await resp.json();
      if (Array.isArray(list) && list.length > 0) {
        return list.find((x) => x?.syncedLyrics) || list.find((x) => x?.plainLyrics) || null;
      }
    }
  } catch {
    // Ignore network errors
  }
  return null;
}

/** Queries `api.lyrics.ovh` as a plain-lyrics fallback. */
async function queryLyricsOvh(artist, title) {
  if (!artist || !title) return "";
  try {
    const resp = await fetch(
      `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`,
      { headers: FETCH_HEADERS, signal: AbortSignal.timeout(6000) }
    );
    if (!resp.ok) return "";
    const data = await resp.json();
    return String(data?.lyrics || "").trim();
  } catch {
    return "";
  }
}

/** Looks up online lyrics (preferring synced `.lrc`) without writing to disk. */
export async function lookupOnlineLyrics(track) {
  if (!track || !track.title) return { lyrics: "", synced: false };

  const title = String(track.title || "").trim();
  const artist = String(track.artist || "").trim();
  const album = String(track.album || "").trim();
  const duration = Number(track.duration) || 0;

  const cleanTitle = cleanTrackTitle(title);
  const cleanArtist = cleanArtistName(artist);

  // 1. LRCLIB (synced .lrc preferred, then plain), raw then cleaned
  let hit = await queryLrcLib(title, artist, album, duration);
  if (!hit && (cleanTitle !== title || cleanArtist !== artist)) {
    hit = await queryLrcLib(cleanTitle || title, cleanArtist || artist, "", duration);
  }

  let syncedText = String(hit?.syncedLyrics || "").trim();
  let plainText = String(hit?.plainLyrics || "").trim();

  // 2. Fallback to lyrics.ovh (plain lyrics) when LRCLIB has no match
  if (!syncedText && !plainText) {
    plainText = await queryLyricsOvh(cleanArtist || artist, cleanTitle || title);
    if (!plainText && (cleanArtist !== artist || cleanTitle !== title)) {
      plainText = await queryLyricsOvh(artist, title);
    }
  }

  const lyrics = syncedText || plainText;
  return { lyrics, synced: Boolean(syncedText) };
}

/** Fetches online lyrics (preferring synced `.lrc`) and saves them to `data/lyrics/`. */
export async function fetchOnlineLyrics(track) {
  if (!track || !track.title) return { lyrics: "", lyricsFile: "", synced: false };
  await ensureDataDirs();

  const { lyrics, synced } = await lookupOnlineLyrics(track);
  if (!lyrics) return { lyrics: "", lyricsFile: "", synced: false };

  const keyBase = String(track.hash || track.id).slice(0, 16);
  const lfname = `${keyBase}.txt`;
  await fsp.writeFile(path.join(LYRICS_DIR, lfname), lyrics, "utf8");
  return { lyrics, lyricsFile: lfname, synced };
}

/** Fetches track metadata and 600x600 album art from the iTunes Search API. */
export async function fetchOnlineMetadata(track, { forceArtwork = false, saveArtwork = true } = {}) {
  if (!track || !track.title) return null;
  if (saveArtwork) await ensureDataDirs();

  const q = [track.artist, track.title].filter(Boolean).join(" ");
  if (!q) return null;

  try {
    const resp = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&limit=3`,
      { headers: FETCH_HEADERS, signal: AbortSignal.timeout(7000) }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const item = Array.isArray(data?.results) && data.results[0];
    if (!item) return null;

    let artworkFile = "";
    let artworkBuf = null;
    let artworkMime = "";
    if ((forceArtwork || !track.artworkFile) && item.artworkUrl100) {
      try {
        const artUrl = item.artworkUrl100.replace("100x100bb", "600x600bb");
        const artResp = await fetch(artUrl, {
          headers: FETCH_HEADERS,
          signal: AbortSignal.timeout(7000),
        });
        if (artResp.ok) {
          artworkBuf = Buffer.from(await artResp.arrayBuffer());
          artworkMime = artResp.headers.get("content-type") || "image/jpeg";
          if (saveArtwork) {
            const keyBase = String(track.hash || track.id).slice(0, 16);
            const fname = `${keyBase}.jpg`;
            await fsp.writeFile(path.join(ARTWORK_DIR, fname), artworkBuf);
            artworkFile = fname;
          }
        }
      } catch {
        // Ignore artwork download errors
      }
    }

    const releaseDate = String(item.releaseDate || "").slice(0, 10);
    const year = parseInt(releaseDate.slice(0, 4), 10) || 0;

    return {
      artist: String(item.artistName || "").trim(),
      album: String(item.collectionName || "").trim(),
      genre: String(item.primaryGenreName || "").trim(),
      releaseDate,
      year,
      artworkFile,
      artworkBuf: saveArtwork ? null : artworkBuf,
      artworkMime: saveArtwork ? "" : artworkMime,
    };
  } catch {
    return null;
  }
}
