/**
 * @fileoverview Cloudflare R2 rolling buffer manager for SongBird audio tracks,
 * lyrics HTML pages, request URLs, room backgrounds, and usage accounting.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { LYRICS_DIR, isR2Configured } from "./config.js";

/**
 * Manages rolling R2 uploads, grace-period deletions, request URL uploads,
 * room backgrounds, and bucket storage statistics.
 */
export class R2BufferManager {
  /**
   * @param {Function} getConfig Returns the current SongBird configuration object.
   * @param {Function} onStatusChange Callback invoked when buffer states change.
   * @param {Function} onUsage Callback invoked for Class A/B R2 usage tracking.
   */
  constructor(getConfig, onStatusChange, onUsage) {
    this.getConfig = getConfig;
    this.onStatusChange = onStatusChange;
    this.onUsage = onUsage;
    this.client = null;
    this.clientConfigKey = "";

    /** @type {Map<string, { status: string, key: string, publicUrl: string, error?: string, graceUntil?: number }>} */
    this.trackStates = new Map();
    /** @type {Map<string, { timer: NodeJS.Timeout, graceUntil: number }>} */
    this.graceTimers = new Map();
    this.syncInFlight = false;
    this.syncQueued = false;
    this.lastDesiredArgs = null;
  }

  _getClient() {
    const cfg = this.getConfig();
    if (!isR2Configured(cfg)) {
      this.client = null;
      this.clientConfigKey = "";
      return null;
    }
    const key = `${cfg.r2AccountId}:${cfg.r2AccessKeyId}:${cfg.r2SecretAccessKey}:${cfg.r2Bucket}`;
    if (!this.client || this.clientConfigKey !== key) {
      this.client = new S3Client({
        region: "auto",
        endpoint: `https://${cfg.r2AccountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: cfg.r2AccessKeyId,
          secretAccessKey: cfg.r2SecretAccessKey,
        },
      });
      this.clientConfigKey = key;
    }
    return { client: this.client, cfg };
  }

  getObjectKey(track) {
    const ext = track.ext === ".mp4" ? ".mp4" : ".mp3";
    return `sb/${track.hash.slice(0, 12)}${ext}`;
  }

  getRequestObjectKey(track) {
    const ext = track.ext === ".mp4" ? ".mp4" : ".mp3";
    return `req/${track.hash.slice(0, 12)}${ext}`;
  }

  getPublicUrl(key) {
    const cfg = this.getConfig();
    return `${cfg.r2PublicUrl.replace(/\/+$/, "")}/${key}`;
  }

  getTrackState(trackId) {
    return this.trackStates.get(trackId) || { status: "local", key: "", publicUrl: "" };
  }

  getAllStates() {
    const out = {};
    for (const [id, st] of this.trackStates.entries()) {
      out[id] = st;
    }
    return out;
  }

  async testConnection() {
    const conn = this._getClient();
    if (!conn) {
      return { ok: false, message: "R2 is not configured yet. Fill in all 5 R2 fields first." };
    }
    try {
      await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          Prefix: "sb/",
          MaxKeys: 5,
        })
      );
      return { ok: true, message: `Connected to R2 bucket "${conn.cfg.r2Bucket}" successfully.` };
    } catch (err) {
      return { ok: false, message: err?.message || String(err) };
    }
  }

  async _existsInR2(client, bucket, key) {
    this.onUsage?.("head", 1);
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ensures a single track is uploaded to R2 immediately (used when playing a track right now).
   */
  async ensureTrackBuffered(track, { force = false } = {}) {
    if (track.externalUrl) {
      return { key: "", publicUrl: track.externalUrl };
    }
    const conn = this._getClient();
    if (!conn) {
      throw new Error("Cloudflare R2 is not configured. Open Settings to add your R2 credentials.");
    }
    if (!fs.existsSync(track.localPath)) {
      throw new Error(`Local file missing: ${track.localPath}`);
    }

    const key = this.getObjectKey(track);
    const publicUrl = this.getPublicUrl(key);

    // Cancel any pending grace deletion for this key
    const pendingGrace = this.graceTimers.get(key);
    if (pendingGrace) {
      clearTimeout(pendingGrace.timer);
      this.graceTimers.delete(key);
    }

    const existing = this.trackStates.get(track.id);
    if (existing?.status === "buffered" && existing.key === key) {
      return { key, publicUrl };
    }

    this.trackStates.set(track.id, { status: "uploading", key, publicUrl });
    this.onStatusChange?.();

    try {
      const alreadyThere = force ? false : await this._existsInR2(conn.client, conn.cfg.r2Bucket, key);
      if (!alreadyThere) {
        const stat = await fsp.stat(track.localPath);
        const body = fs.createReadStream(track.localPath);
        const contentType = track.ext === ".mp4" ? "audio/mp4" : "audio/mpeg";
        try {
          await conn.client.send(
            new PutObjectCommand({
              Bucket: conn.cfg.r2Bucket,
              Key: key,
              Body: body,
              ContentLength: stat.size,
              ContentType: contentType,
              CacheControl: "public, max-age=60, must-revalidate",
            })
          );
        } finally {
          body.destroy();
        }
        this.onUsage?.("upload", 1);
      }
      this.trackStates.set(track.id, { status: "buffered", key, publicUrl });
      this.onStatusChange?.();
      return { key, publicUrl };
    } catch (err) {
      this.trackStates.set(track.id, {
        status: "error",
        key,
        publicUrl,
        error: err?.message || String(err),
      });
      this.onStatusChange?.();
      throw err;
    }
  }

  getLyricsKey(track) {
    return `sb/${track.hash.slice(0, 12)}_lyrics.html`;
  }

  async ensureLyricsBuffered(track, { force = false } = {}) {
    if (!track?.lyricsFile || !track?.hash) return "";
    const lpath = path.join(LYRICS_DIR, track.lyricsFile);
    if (!fs.existsSync(lpath)) return "";
    const conn = this._getClient();
    if (!conn) return "";

    const key = this.getLyricsKey(track);
    const publicUrl = this.getPublicUrl(key);
    try {
      const alreadyThere = await this._existsInR2(conn.client, conn.cfg.r2Bucket, key);
      if (!alreadyThere) {
        const text = await fsp.readFile(lpath, "utf8");
        const esc = (s) =>
          String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(track.title)} — Lyrics</title><style>body{margin:0;padding:32px 20px;background:#0f1117;color:#eef1f7;font-family:system-ui,-apple-system,sans-serif;line-height:1.6}main{max-width:640px;margin:0 auto}h1{margin:0 0 4px;font-size:1.35rem}p.meta{margin:0 0 24px;color:#9aa4b8;font-size:.9rem}pre{white-space:pre-wrap;font-family:inherit;background:#181b24;border:1px solid #2c3244;padding:20px;border-radius:12px}</style></head><body><main><h1>${esc(track.title)}</h1><p class="meta">${esc([track.artist, track.album].filter(Boolean).join(" · "))}</p><pre>${esc(text)}</pre></main></body></html>`;
        await conn.client.send(
          new PutObjectCommand({
            Bucket: conn.cfg.r2Bucket,
            Key: key,
            Body: html,
            ContentType: "text/html; charset=utf-8",
            CacheControl: "public, max-age=86400",
          })
        );
        this.onUsage?.("upload", 1);
      }
      return publicUrl;
    } catch {
      return "";
    }
  }

  /**
   * Computes the deterministic R2 object key for a room background buffer.
   */
  getRoomBackgroundKey(buffer, ext = "jpg") {
    const safeExt = String(ext || "jpg").replace(/[^a-z0-9]/gi, "").toLowerCase() || "jpg";
    const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 12);
    return `bg/${hash}.${safeExt}`;
  }

  /**
   * Uploads a BondageClub room background image to R2 with long-lived caching.
   */
  async uploadRoomBackground(buffer, contentType, ext = "jpg", precomputedKey = "") {
    const conn = this._getClient();
    if (!conn) throw new Error("R2 is not configured");
    const key = precomputedKey || this.getRoomBackgroundKey(buffer, ext);
    const publicUrl = this.getPublicUrl(key);
    await conn.client.send(
      new PutObjectCommand({
        Bucket: conn.cfg.r2Bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType || "image/jpeg",
        CacheControl: "public, max-age=31536000, immutable",
      })
    );
    this.onUsage?.("upload", 1);
    return { key, publicUrl };
  }

  /**
   * Deletes an arbitrary R2 object key (e.g., an old room background), ignoring missing keys.
   */
  async deleteObjectKey(key) {
    if (!key) return;
    const conn = this._getClient();
    if (!conn) return;
    try {
      await conn.client.send(
        new DeleteObjectCommand({
          Bucket: conn.cfg.r2Bucket,
          Key: key,
        })
      );
      this.onUsage?.("delete", 1);
    } catch {
      // Ignore deletion errors for missing/stale objects
    }
  }

  /**
   * Syncs the rolling buffer: pre-uploads upcoming tracks and schedules grace-period deletion
   * for any buffered tracks that are no longer needed.
   */
  syncBuffer(tracksMap, desiredTrackIds) {
    this.lastDesiredArgs = { tracksMap, desiredTrackIds: [...desiredTrackIds] };
    if (this.syncInFlight) {
      this.syncQueued = true;
      return;
    }
    this._runSyncLoop();
  }

  async _runSyncLoop() {
    this.syncInFlight = true;
    try {
      while (this.lastDesiredArgs) {
        this.syncQueued = false;
        const { tracksMap, desiredTrackIds } = this.lastDesiredArgs;
        this.lastDesiredArgs = null;

        const conn = this._getClient();
        if (!conn) break;

        const desiredTracks = [];
        const desiredKeys = new Set();
        for (const tid of desiredTrackIds) {
          const track = tracksMap[tid];
          if (!track || track.externalUrl || !fs.existsSync(track.localPath)) continue;
          const key = this.getObjectKey(track);
          if (!desiredKeys.has(key)) {
            desiredKeys.add(key);
            desiredTracks.push(track);
          }
        }

        // Schedule grace-period deletion for buffered tracks no longer in desiredKeys
        const graceMs = conn.cfg.graceSeconds * 1000;
        for (const [tid, st] of this.trackStates.entries()) {
          if ((st.status === "buffered" || st.status === "grace") && st.key && !desiredKeys.has(st.key)) {
            if (!this.graceTimers.has(st.key)) {
              const graceUntil = Date.now() + graceMs;
              this.trackStates.set(tid, { ...st, status: "grace", graceUntil });
              const timer = setTimeout(() => {
                this._deleteKeyAfterGrace(st.key, tid);
              }, graceMs);
              this.graceTimers.set(st.key, { timer, graceUntil });
            }
          }
        }
        this.onStatusChange?.();

        // Upload missing tracks in order
        for (const track of desiredTracks) {
          if (this.syncQueued) break;
          try {
            await this.ensureTrackBuffered(track);
          } catch {
            // Error state already recorded on trackStates
          }
        }
      }
    } finally {
      this.syncInFlight = false;
      if (this.syncQueued && this.lastDesiredArgs) {
        this._runSyncLoop();
      }
    }
  }

  async _deleteKeyAfterGrace(key, trackId) {
    this.graceTimers.delete(key);
    const conn = this._getClient();
    if (!conn) return;
    try {
      await conn.client.send(
        new DeleteObjectCommand({
          Bucket: conn.cfg.r2Bucket,
          Key: key,
        })
      );
      this.onUsage?.("delete", 1);
      const lyricsKey = key.replace(/\.(mp3|mp4)$/i, "_lyrics.html");
      if (lyricsKey !== key) {
        await conn.client.send(new DeleteObjectCommand({ Bucket: conn.cfg.r2Bucket, Key: lyricsKey })).catch(() => {});
      }
    } catch {
      // Ignore delete failures; R2 will just keep it or next cleanup can handle it
    }
    const st = this.trackStates.get(trackId);
    if (st && st.key === key && st.status === "grace") {
      this.trackStates.delete(trackId);
      this.onStatusChange?.();
    }
  }

  /**
   * Lists `sb/` objects once (e.g. at startup) and deletes any orphaned tracks/lyrics
   * not in `desiredTrackIds` whose `LastModified` is older than `graceSeconds`.
   */
  async pruneOrphanedObjects(tracksMap, desiredTrackIds) {
    const conn = this._getClient();
    if (!conn) return { deleted: 0 };

    const keepKeys = new Set();
    for (const tid of desiredTrackIds) {
      const track = tracksMap[tid];
      if (!track || track.externalUrl) continue;
      const key = this.getObjectKey(track);
      keepKeys.add(key);
      keepKeys.add(key.replace(/\.(mp3|mp4)$/i, "_lyrics.html"));
    }

    const graceMs = conn.cfg.graceSeconds * 1000;
    const now = Date.now();
    let deleted = 0;
    let continuationToken;
    do {
      this.onUsage?.("list", 1);
      const listed = await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          Prefix: "sb/",
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of listed.Contents || []) {
        if (!obj.Key || keepKeys.has(obj.Key) || this.graceTimers.has(obj.Key)) continue;
        const ageMs = obj.LastModified ? now - obj.LastModified.getTime() : graceMs + 1;
        if (ageMs < graceMs) continue;
        await this.deleteObjectKey(obj.Key);
        deleted++;
      }
      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (continuationToken);

    if (deleted > 0) {
      console.log(`Pruned ${deleted} orphaned R2 object(s) from sb/.`);
    }
    return { deleted };
  }

  /**
   * Deletes all objects under the `sb/` rolling-buffer prefix in R2.
   */
  async purgeAllBuffered() {
    for (const { timer } of this.graceTimers.values()) {
      clearTimeout(timer);
    }
    this.graceTimers.clear();
    const conn = this._getClient();
    if (!conn) return { deleted: 0 };

    let deleted = 0;
    let continuationToken;
    do {
      this.onUsage?.("list", 1);
      const listed = await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          Prefix: "sb/",
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of listed.Contents || []) {
        if (!obj.Key) continue;
        await this.deleteObjectKey(obj.Key);
        deleted++;
      }
      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (continuationToken);

    this.trackStates.clear();
    this.onStatusChange?.();
    return { deleted };
  }

  /**
   * Uploads a single track under the `req/` prefix so it can be shared as a
   * standalone DJ request URL without interfering with the `sb/` playback buffer.
   */
  async ensureRequestUploaded(track) {
    if (track.externalUrl) {
      return { key: "", publicUrl: track.externalUrl };
    }
    const conn = this._getClient();
    if (!conn) {
      throw new Error("Cloudflare R2 is not configured. Open Settings to add your R2 credentials.");
    }
    if (!fs.existsSync(track.localPath)) {
      throw new Error(`Local file missing: ${track.localPath}`);
    }

    const key = this.getRequestObjectKey(track);
    const publicUrl = this.getPublicUrl(key);
    const alreadyThere = await this._existsInR2(conn.client, conn.cfg.r2Bucket, key);
    if (!alreadyThere) {
      const stat = await fsp.stat(track.localPath);
      const body = fs.createReadStream(track.localPath);
      const contentType = track.ext === ".mp4" ? "audio/mp4" : "audio/mpeg";
      try {
        await conn.client.send(
          new PutObjectCommand({
            Bucket: conn.cfg.r2Bucket,
            Key: key,
            Body: body,
            ContentLength: stat.size,
            ContentType: contentType,
            CacheControl: "public, max-age=60, must-revalidate",
          })
        );
      } finally {
        body.destroy();
      }
      this.onUsage?.("upload", 1);
    }
    return { key, publicUrl };
  }

  /**
   * Prunes stale `req/` request URLs at startup once older than `graceSeconds`,
   * keeping any keys currently active in `keepKeys`.
   */
  async pruneRequestObjects(keepKeys = new Set()) {
    const conn = this._getClient();
    if (!conn) return { deleted: 0 };

    const graceMs = conn.cfg.graceSeconds * 1000;
    const now = Date.now();
    let deleted = 0;
    let continuationToken;
    do {
      this.onUsage?.("list", 1);
      const listed = await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          Prefix: "req/",
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of listed.Contents || []) {
        if (!obj.Key || keepKeys.has(obj.Key)) continue;
        const ageMs = obj.LastModified ? now - obj.LastModified.getTime() : graceMs + 1;
        if (ageMs < graceMs) continue;
        await this.deleteObjectKey(obj.Key);
        deleted++;
      }
      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (continuationToken);

    if (deleted > 0) {
      console.log(`Pruned ${deleted} stale request URL object(s) from req/.`);
    }
    return { deleted };
  }

  /**
   * Deletes all objects under the `req/` request URL prefix in R2.
   */
  async purgeRequestUrls() {
    const conn = this._getClient();
    if (!conn) return { deleted: 0 };

    let deleted = 0;
    let continuationToken;
    do {
      this.onUsage?.("list", 1);
      const listed = await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          Prefix: "req/",
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of listed.Contents || []) {
        if (!obj.Key) continue;
        await this.deleteObjectKey(obj.Key);
        deleted++;
      }
      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (continuationToken);

    return { deleted };
  }

  async getLiveBucketUsage() {
    const conn = this._getClient();
    if (!conn) return { storageBytes: 0, objectCount: 0 };

    let storageBytes = 0;
    let objectCount = 0;
    let continuationToken;
    do {
      this.onUsage?.("list", 1);
      const res = await conn.client.send(
        new ListObjectsV2Command({
          Bucket: conn.cfg.r2Bucket,
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of res.Contents || []) {
        storageBytes += obj.Size || 0;
        objectCount++;
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);

    return { storageBytes, objectCount };
  }

  getLocalBufferUsage(tracksMap) {
    let storageBytes = 0;
    const seenKeys = new Set();
    for (const [tid, st] of this.trackStates.entries()) {
      if (st.status === "buffered" || st.status === "grace" || st.status === "uploading") {
        if (st.key && !seenKeys.has(st.key)) {
          seenKeys.add(st.key);
          storageBytes += tracksMap?.[tid]?.size || 0;
        }
      }
    }
    return { storageBytes, objectCount: seenKeys.size };
  }

  getCachedStats(store) {
    const monthKey = new Date().toISOString().slice(0, 7);
    const localUsage = store.getMonthUsage(monthKey);
    const localBuf = this.getLocalBufferUsage(store.data.tracks);
    const cache = store.data.analyticsCache;
    const cacheValid = cache && cache.monthKey === monthKey;

    const cfBytes = cacheValid ? cache.storageBytes || 0 : 0;
    const cfCount = cacheValid ? cache.objectCount || 0 : 0;

    return {
      source: cacheValid && cache.classA !== undefined ? "cached+local" : "local",
      storageBytes: Math.max(localBuf.storageBytes, cfBytes),
      objectCount: Math.max(localBuf.objectCount, cfCount),
      classA: localUsage.classA,
      classB: localUsage.classB,
      localUsage,
      lastSyncedAt: cache?.fetchedAt || null,
      analyticsError: cache?.lastError || null,
      updatedAt: Date.now(),
    };
  }

  async getStats(store, { force = false } = {}) {
    const cfg = this.getConfig();
    const monthKey = new Date().toISOString().slice(0, 7);
    const localUsage = store.getMonthUsage(monthKey);
    const localBuf = this.getLocalBufferUsage(store.data.tracks);
    const cache = store.data.analyticsCache;
    const ANALYTICS_TTL_MS = 15 * 60 * 1000;
    const ERROR_COOLDOWN_MS = 5 * 60 * 1000;

    const cacheFresh =
      cache &&
      cache.monthKey === monthKey &&
      Date.now() - (cache.fetchedAt || 0) < ANALYTICS_TTL_MS;
    const inErrorCooldown =
      cache &&
      cache.lastErrorAt &&
      Date.now() - cache.lastErrorAt < ERROR_COOLDOWN_MS;

    if (
      cfg.cfAnalyticsToken &&
      cfg.r2AccountId &&
      cfg.r2Bucket &&
      (force || (!cacheFresh && !inErrorCooldown))
    ) {
      try {
        const now = new Date();
        const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
        const query = `
          query R2Usage($accountId: String!, $bucket: String!, $start: Time!, $end: Time!) {
            viewer {
              accounts(filter: { accountTag: $accountId }) {
                r2OperationsAdaptiveGroups(
                  limit: 1000
                  filter: { bucketName: $bucket, datetime_geq: $start, datetime_leq: $end }
                ) {
                  dimensions { actionType }
                  sum { requests }
                }
                r2StorageAdaptiveGroups(
                  limit: 1
                  orderBy: [datetime_DESC]
                  filter: { bucketName: $bucket, datetime_geq: $start, datetime_leq: $end }
                ) {
                  dimensions { datetime }
                  max { payloadSize metadataSize objectCount }
                }
              }
            }
          }
        `;
        const resp = await fetch("https://api.cloudflare.com/client/v4/graphql", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.cfAnalyticsToken}`,
          },
          body: JSON.stringify({
            query,
            variables: {
              accountId: cfg.r2AccountId,
              bucket: cfg.r2Bucket,
              start: monthStart,
              end: now.toISOString(),
            },
          }),
        });
        const json = await resp.json();
        if (!resp.ok || json.errors?.length) {
          throw new Error(json.errors?.[0]?.message || `GraphQL HTTP ${resp.status}`);
        }
        const acct = json.data?.viewer?.accounts?.[0];
        const ops = acct?.r2OperationsAdaptiveGroups || [];
        const storageRow = acct?.r2StorageAdaptiveGroups?.[0]?.max;

        let cfClassA = 0;
        let cfClassB = 0;
        for (const row of ops) {
          const act = row.dimensions?.actionType || "";
          const count = row.sum?.requests || 0;
          if (/^(Delete|Abort)/.test(act)) {
            continue;
          } else if (/^(Get|Head)/.test(act)) {
            cfClassB += count;
          } else if (/^(Put|List|Create|Complete|Upload|Copy|Post|Restore)/.test(act)) {
            cfClassA += count;
          }
        }

        localUsage.classA = Math.max(localUsage.classA, cfClassA);
        localUsage.classB = Math.max(localUsage.classB, cfClassB);

        const cfStorageBytes = storageRow
          ? (storageRow.payloadSize || 0) + (storageRow.metadataSize || 0)
          : localBuf.storageBytes;
        const cfObjectCount = storageRow ? storageRow.objectCount || 0 : localBuf.objectCount;

        store.data.analyticsCache = {
          monthKey,
          fetchedAt: Date.now(),
          classA: cfClassA,
          classB: cfClassB,
          storageBytes: cfStorageBytes,
          objectCount: cfObjectCount,
          lastError: null,
          lastErrorAt: null,
        };

        return {
          ...this.getCachedStats(store),
          source: "cloudflare",
        };
      } catch (err) {
        store.data.analyticsCache = {
          ...(cache || {}),
          monthKey,
          lastError: err?.message || String(err),
          lastErrorAt: Date.now(),
        };
      }
    }

    if (force && !cfg.cfAnalyticsToken && isR2Configured(cfg)) {
      const live = await this.getLiveBucketUsage().catch(() => null);
      if (live) {
        store.data.analyticsCache = {
          ...(cache || {}),
          monthKey,
          storageBytes: live.storageBytes,
          objectCount: live.objectCount,
        };
      }
    }

    return this.getCachedStats(store);
  }
}
