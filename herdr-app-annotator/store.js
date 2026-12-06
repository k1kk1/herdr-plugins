/**
 * Unified atomic CAS persistence layer (`SCHEMA_VERSION = 2`) backed by Herdr's
 * `appHome()`, `readTextFile`, and `writeTextFile` (with `localStorage` fallback).
 *
 * IMPORTANT: Never imports `fs/promises` or calls `mkdir`, because Herdr Mod runtime
 * denies `fs/promises` `mkdir` under `${appHome()}/data/...` unless manifested,
 * whereas `writeTextFile` creates parent directories natively and performs atomic CAS writes.
 */

import {
  normalizeAnnotation,
  sortAnnotations,
} from "./annotations.js";

export const STORE_SCHEMA_VERSION = 2;
export const MAX_STORE_BYTES = 900 * 1024;
export const MAX_LEDGER_ENTRIES = 30;

export const DEFAULT_PREFS = {
  docFontSize: null,
  showInlineComments: true,
  diffMode: "unified",
  mdViewMode: "rich",
};

const VALID_LEDGER_STATUSES = new Set(["delivered", "uncertain", "failed_not_sent"]);
const LEDGER_STATUS_RANK = {
  uncertain: 1,
  failed_not_sent: 2,
  delivered: 3,
};

/** Clamps Markdown document font size to `11..22` integer px, or returns null when unset. */
export function clampDocFontSize(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  return Math.max(11, Math.min(22, rounded));
}

/** Normalizes persisted UI preferences safely. */
export function normalizePrefs(raw) {
  const out = { ...DEFAULT_PREFS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (raw.docFontSize !== null && raw.docFontSize !== undefined) {
    out.docFontSize = clampDocFontSize(raw.docFontSize);
  }
  if (typeof raw.showInlineComments === "boolean") {
    out.showInlineComments = raw.showInlineComments;
  }
  if (raw.diffMode === "unified" || raw.diffMode === "split") {
    out.diffMode = raw.diffMode;
  }
  if (raw.mdViewMode === "rich" || raw.mdViewMode === "document" || raw.mdViewMode === "source") {
    out.mdViewMode = raw.mdViewMode;
  }
  return out;
}

function fnv1a32(str, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Computes a filesystem-safe deterministic slug+hash identifier for a repository root. */
export function repoFileHash(repoRoot) {
  const key = String(repoRoot || "__default__");
  const base = key.replace(/\/+$/, "").split("/").pop() || "repo";
  const slug =
    base.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "repo";
  return `${slug}-${fnv1a32(key, 2166136261)}${fnv1a32(key, 3735928559)}`;
}

/** Computes the props-independent persistence file path under `<appHome>/data/herdr-annotator/`. */
export function storePathForRepo(appHomeDir, repoRoot) {
  const cleanHome = String(appHomeDir ?? "").replace(/\/+$/, "");
  return `${cleanHome}/data/herdr-annotator/repo-${repoFileHash(repoRoot)}.json`;
}

/** Computes the per-repository Web Storage fallback key. */
export function storageKeyForRepo(repoRoot) {
  return `herdr-annotator:v2:${repoRoot || "__default__"}`;
}

/** Resolves Herdr's native Web Storage handle safely across bare, globalThis, and window bindings. */
export function resolveNativeLocalStorage() {
  try {
    if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function") {
      return localStorage;
    }
  } catch {}
  try {
    if (
      typeof globalThis !== "undefined" &&
      globalThis.localStorage &&
      typeof globalThis.localStorage.getItem === "function"
    ) {
      return globalThis.localStorage;
    }
  } catch {}
  try {
    if (
      typeof globalThis !== "undefined" &&
      globalThis.window?.localStorage &&
      typeof globalThis.window.localStorage.getItem === "function"
    ) {
      return globalThis.window.localStorage;
    }
  } catch {}
  return null;
}

/** Validates and caps persisted delivery ledger entries for restart-safe duplicate/uncertain send guards. */
export function normalizeDeliveryLedger(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.token !== "string" || !item.token) continue;
    if (!VALID_LEDGER_STATUSES.has(item.status)) continue;
    const timestamp =
      typeof item.timestamp === "number" && Number.isFinite(item.timestamp) ? item.timestamp : 0;
    valid.push({
      token: item.token,
      targetAddress:
        typeof item.targetAddress === "string" && item.targetAddress ? item.targetAddress : null,
      status: item.status,
      attemptId:
        typeof item.attemptId === "string" && item.attemptId
          ? item.attemptId
          : `${item.token}:${timestamp}`,
      turn: Number.isInteger(item.turn) ? item.turn : null,
      timestamp,
      errorKind: typeof item.errorKind === "string" && item.errorKind ? item.errorKind : null,
    });
  }
  return valid.slice(-MAX_LEDGER_ENTRIES);
}

/** Parses v2 or legacy v1 store JSON, recovering gracefully from corrupt entries. */
export function parseStorePayload(raw, repoRoot = "") {
  const empty = {
    schemaVersion: STORE_SCHEMA_VERSION,
    version: STORE_SCHEMA_VERSION,
    repoRoot,
    updatedAt: 0,
    summary: "",
    annotations: [],
    deliveryLedger: [],
    prefs: { ...DEFAULT_PREFS },
    warning: null,
  };
  if (raw == null) return empty;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...empty, warning: "保存済み注釈データが破損していたため空の状態で開きました" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...empty, warning: "保存済み注釈データの形式が不正だったため空の状態で開きました" };
  }

  const declaredVersion = parsed.schemaVersion ?? parsed.version;
  const invalidVersion = declaredVersion != null && ![1, 2].includes(declaredVersion);
  const badAnnotations = parsed.annotations !== undefined && !Array.isArray(parsed.annotations);
  const badLedger = parsed.deliveryLedger !== undefined && !Array.isArray(parsed.deliveryLedger);
  const badSummary = parsed.summary !== undefined && typeof parsed.summary !== "string";
  const rawList = Array.isArray(parsed.annotations) ? parsed.annotations : [];
  const annotations = [];
  for (const item of rawList) {
    const normalized = normalizeAnnotation(item, repoRoot);
    if (normalized) annotations.push(normalized);
  }
  const dropped = rawList.length - annotations.length;
  const rawLedger = Array.isArray(parsed.deliveryLedger) ? parsed.deliveryLedger : [];
  const normalizedLedger = normalizeDeliveryLedger(rawLedger);
  const invalidLedger = rawLedger.length !== normalizedLedger.length || rawLedger.some(item =>
    (item.targetAddress != null && (typeof item.targetAddress !== "string" || !item.targetAddress)) ||
    (item.attemptId != null && (typeof item.attemptId !== "string" || !item.attemptId)) ||
    (item.timestamp != null && (typeof item.timestamp !== "number" || !Number.isFinite(item.timestamp))) ||
    (item.turn != null && !Number.isInteger(item.turn)) ||
    (item.errorKind != null && (typeof item.errorKind !== "string" || !item.errorKind)));
  const invalid = invalidVersion || badAnnotations || badLedger || badSummary || invalidLedger || dropped > 0;

  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    version: STORE_SCHEMA_VERSION,
    repoRoot,
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    annotations: sortAnnotations(annotations),
    deliveryLedger: normalizedLedger,
    prefs: normalizePrefs(parsed.prefs ?? parsed.preferences),
    warning: invalid ? "保存済みデータの形式が不正です。元データを保護するため保存を停止します" : null,
  };
}

function utf8ByteLength(text) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Serializes store state and flags payloads exceeding 900 KiB. */
export function serializeStorePayload({
  repoRoot = "",
  updatedAt = Date.now(),
  summary = "",
  annotations = [],
  deliveryLedger = [],
  prefs = DEFAULT_PREFS,
} = {}) {
  const payload = {
    schemaVersion: STORE_SCHEMA_VERSION,
    version: STORE_SCHEMA_VERSION,
    repoRoot,
    updatedAt: typeof updatedAt === "number" ? updatedAt : Date.now(),
    summary: typeof summary === "string" ? summary : "",
    annotations: sortAnnotations(annotations),
    deliveryLedger: normalizeDeliveryLedger(deliveryLedger),
    prefs: normalizePrefs(prefs),
  };
  const json = JSON.stringify(payload);
  const bytes = utf8ByteLength(json);
  return {
    json,
    bytes,
    tooLarge: bytes > MAX_STORE_BYTES,
  };
}

/** Merges concurrent remote and local store states during CAS conflict recovery. */
export function mergeStoreStates(
  remoteState,
  localState,
  { deletedIds = [], cleared = false } = {}
) {
  const remoteLedger = normalizeDeliveryLedger(remoteState?.deliveryLedger);
  const localLedger = normalizeDeliveryLedger(localState?.deliveryLedger);
  const ledgerMap = new Map();
  for (const entry of [...remoteLedger, ...localLedger]) {
    const prev = ledgerMap.get(entry.attemptId);
    if (!prev || (LEDGER_STATUS_RANK[entry.status] ?? 0) >= (LEDGER_STATUS_RANK[prev.status] ?? 0)) {
      ledgerMap.set(entry.attemptId, entry);
    }
  }
  const mergedLedger = [...ledgerMap.values()]
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    .slice(-MAX_LEDGER_ENTRIES);

  const mergedPrefs = normalizePrefs({
    ...(remoteState?.prefs ?? {}),
    ...(localState?.prefs ?? {}),
  });

  if (cleared) {
    return {
      summary: typeof localState?.summary === "string" ? localState.summary : "",
      annotations: Array.isArray(localState?.annotations) ? [...localState.annotations] : [],
      deliveryLedger: mergedLedger,
      prefs: mergedPrefs,
    };
  }

  const deletedSet = new Set(deletedIds ?? []);
  const byId = new Map();
  for (const item of remoteState?.annotations ?? []) {
    if (!deletedSet.has(item.id)) byId.set(item.id, item);
  }
  for (const item of localState?.annotations ?? []) {
    if (deletedSet.has(item.id)) continue;
    const prev = byId.get(item.id);
    if (!prev || (item.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      byId.set(item.id, item);
    }
  }

  return {
    summary:
      typeof localState?.summary === "string"
        ? localState.summary
        : typeof remoteState?.summary === "string"
          ? remoteState.summary
          : "",
    annotations: sortAnnotations([...byId.values()]),
    deliveryLedger: mergedLedger,
    prefs: mergedPrefs,
  };
}

/** Applies edits made since a snapshot to a freshly loaded or CAS-merged state. */
export function reconcilePendingEdits(base, current, incoming, { deletedIds = [], cleared = false } = {}) {
  const before = new Map((base?.annotations ?? []).map((a) => [a.id, a]));
  const after = new Map((current?.annotations ?? []).map((a) => [a.id, a]));
  const result = new Map((cleared ? [] : incoming?.annotations ?? []).map((a) => [a.id, a]));
  for (const id of deletedIds) result.delete(id);
  for (const id of before.keys()) if (!after.has(id)) result.delete(id);
  for (const [id, item] of after) {
    if (!before.has(id) || JSON.stringify(before.get(id)) !== JSON.stringify(item)) result.set(id, item);
  }
  return {
    annotations: sortAnnotations([...result.values()]),
    summary: current?.summary !== base?.summary ? current.summary : incoming?.summary ?? "",
  };
}

// A concurrent edit or newly added annotation makes a requested deletion ambiguous.
export function hasAmbiguousDeletion(base, remote, { deletedIds = [], cleared = false } = {}) {
  const before = new Map((base?.annotations ?? []).map(a => [a.id, a]));
  return (remote?.annotations ?? []).some(a =>
    (cleared || deletedIds.includes(a.id)) &&
    (!before.has(a.id) || JSON.stringify(before.get(a.id)) !== JSON.stringify(a)));
}

function createLocalStorageDriver({ repoRoot = "", storage } = {}) {
  const backing = storage === undefined ? resolveNativeLocalStorage() : storage;
  const key = storageKeyForRepo(repoRoot);

  return {
    key,
    raw() {
      try { return backing?.getItem(key) ?? null; } catch { return null; }
    },
    hasData() { return this.raw() !== null; },
    clearIfUnchanged(expected) {
      if (expected !== null && this.raw() === expected) this.clear();
    },
    load() {
      if (!backing) {
        return parseStorePayload(null, repoRoot);
      }
      try {
        const raw = backing.getItem(key);
        return parseStorePayload(raw, repoRoot);
      } catch (e) {
        return {
          ...parseStorePayload(null, repoRoot),
          warning: `保存済み注釈の読み込みに失敗しました: ${String(e)}`,
        };
      }
    },
    save(state) {
      if (!backing) return { ok: false, error: "storage is unavailable" };
      const serialized = serializeStorePayload({
        repoRoot,
        summary: state?.summary,
        annotations: state?.annotations,
        deliveryLedger: state?.deliveryLedger,
        prefs: state?.prefs,
      });
      if (serialized.tooLarge) {
        return {
          ok: false,
          error: `注釈データが保存上限 (${Math.floor(MAX_STORE_BYTES / 1024)} KiB) を超えています`,
        };
      }
      try {
        backing.setItem(key, serialized.json);
        return { ok: true, error: null };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    },
    async flush() {
      if (typeof backing?.flush === "function") {
        await backing.flush();
      }
    },
    clear() {
      if (!backing) return;
      try {
        backing.removeItem(key);
      } catch {}
    },
  };
}

/**
 * Primary props-independent atomic CAS file persistence store backed ONLY by
 * `appHomeDir`, `readTextFile`, and `writeTextFile` (no `fs/promises` / `mkdir`),
 * with optional WebStorage fallback.
 */
export function createUnifiedAnnotationStore({
  appHomeDir,
  repoRoot = "",
  readTextFile,
  writeTextFile,
  fallbackStorage,
} = {}) {
  const filePath = appHomeDir ? storePathForRepo(appHomeDir, repoRoot) : null;
  const resolvedFallback =
    fallbackStorage === undefined ? resolveNativeLocalStorage() : fallbackStorage;
  const fallbackDriver = resolvedFallback
    ? createLocalStorageDriver({ repoRoot, storage: resolvedFallback })
    : null;

  let lastRaw = null;
  let lastFallbackRaw = null;
  let writeChain = Promise.resolve();
  let lastState = parseStorePayload(null, repoRoot);
  let fallbackConflict = false;

  return {
    filePath,
    fallbackKey: storageKeyForRepo(repoRoot),

    async load() {
      const empty = {
        ...parseStorePayload(null, repoRoot),
        source: "empty",
        filePath,
      };

      let fileReadError = null;
      let filePayload = null;
      if (filePath && typeof readTextFile === "function") {
        try {
          const raw = await readTextFile(filePath);
          if (raw !== null && raw !== undefined) {
            lastRaw = raw;
            filePayload = { ...parseStorePayload(raw, repoRoot), source: "file", filePath };
          }
          if (filePayload?.warning) fallbackConflict = true;
          if (raw === null || raw === undefined) lastRaw = null;
        } catch (e) {
          fileReadError = String(e?.message ?? e);
        }
      }

      if (fallbackDriver) {
        const fb = fallbackDriver.load();
        lastFallbackRaw = fallbackDriver.raw();
        if (lastFallbackRaw !== null) {
          if (fb.warning) fallbackConflict = true;
          if (filePayload && (filePayload.warning || fb.warning)) {
            fallbackConflict = true;
            lastState = filePayload.warning ? fb : filePayload;
            return { ...lastState, source: "fallback", filePath,
              warning: "ファイルまたは退避データが破損しています。両方を保護するため保存を停止しました" };
          }
          if (filePayload) {
            const fileById = new Map(filePayload.annotations.map(a => [a.id, a]));
            fallbackConflict = fb.annotations.some(a => fileById.has(a.id) &&
              JSON.stringify(fileById.get(a.id)) !== JSON.stringify(a)) ||
              Boolean(filePayload.summary && fb.summary && filePayload.summary !== fb.summary);
            lastState = mergeStoreStates(filePayload, fb);
            if (!lastState.summary) lastState.summary = filePayload.summary;
            const sameContent = JSON.stringify({ annotations: filePayload.annotations, summary: filePayload.summary,
              deliveryLedger: filePayload.deliveryLedger, prefs: filePayload.prefs }) === JSON.stringify({
              annotations: fb.annotations, summary: fb.summary, deliveryLedger: fb.deliveryLedger, prefs: fb.prefs });
            return { ...lastState, source: "fallback", filePath,
              warning: fallbackConflict
                ? "ファイルと退避データに競合があります。両方を保護するため保存を停止しました"
                : sameContent ? null : "ファイルと退避データを統合しました。削除の競合を確認してください" };
          }
          lastState = fb;
          return { ...fb, warning: fileReadError
            ? `ファイル読込に失敗したため localStorage から復元しました: ${fileReadError}` : fb.warning,
            source: "fallback", filePath };
        }
      }

      if (filePayload) { lastState = filePayload; return filePayload; }

      if (fileReadError) {
        return {
          ...empty,
          warning: `注釈ファイルの読み込みに失敗しました: ${fileReadError}`,
        };
      }
      return empty;
    },

    async save(state, options = {}) {
      const enqueueBase = lastState;
      const task = async () => {
        const normalized = {
          summary: typeof state?.summary === "string" ? state.summary : "",
          annotations: Array.isArray(state?.annotations) ? state.annotations : [],
          deliveryLedger: normalizeDeliveryLedger(state?.deliveryLedger),
          prefs: normalizePrefs(state?.prefs),
        };
        const reservationConflict = (remote) => {
          if (!options.reservation) return false;
          const reservation = options.reservation;
          const known = reservation.knownAttempts ?? [];
          const entries = remote.deliveryLedger.filter((entry) => entry.token === reservation.token &&
            entry.targetAddress === reservation.targetAddress && entry.attemptId !== reservation.attemptId);
          return known.some((item) => !entries.some((entry) => entry.attemptId === item.attemptId && entry.status === item.status)) ||
            entries.some((entry) => entry.status !== "failed_not_sent" && !known.some((item) => item.attemptId === entry.attemptId));
        };
        const remoteDeletionConflict = (base, remote, local) => {
          const remoteIds = new Set((remote?.annotations ?? []).map((item) => item.id));
          const localIds = new Set((local?.annotations ?? []).map((item) => item.id));
          return (base?.annotations ?? []).some((item) => !remoteIds.has(item.id) && localIds.has(item.id));
        };
        if (fallbackDriver && fallbackDriver.raw() !== lastFallbackRaw) {
          return { ok: false, persistedTo: "none", error: "別の画面で退避データが変更されました。再読込してください" };
        }
        if (fallbackConflict) return { ok: false, persistedTo: "none", error: "破損またはファイルと退避データの競合を解消してください" };
        const prior = lastState;
        if (reservationConflict(prior)) return { ok: false, persistedTo: "none", error: "別の送信が既に記録されています" };
        // Rebase queued snapshots on successful earlier writes, keeping their unseen entries.
        if (hasAmbiguousDeletion(enqueueBase, prior, options) || remoteDeletionConflict(enqueueBase, prior, normalized)) {
          return { ok: false, persistedTo: "none", error: "同時変更と削除が競合しました。注釈を確認してください" };
        }
        const rebased = reconcilePendingEdits(enqueueBase, normalized, prior, options);
        normalized.annotations = rebased.annotations;
        normalized.summary = rebased.summary;
        normalized.deliveryLedger = mergeStoreStates(prior, normalized).deliveryLedger;
        const serialized = serializeStorePayload({ repoRoot, ...normalized });
        if (serialized.tooLarge) {
          return {
            ok: false,
            persistedTo: "none",
            mergedState: null,
            error: `注釈データが保存上限 (${Math.floor(MAX_STORE_BYTES / 1024)} KiB) を超えています`,
            warning: null,
          };
        }

        if (filePath && typeof writeTextFile === "function") {
          let writeErr = null;
          try {
            await writeTextFile(filePath, serialized.json, lastRaw);
            lastRaw = serialized.json;
            lastState = normalized;
            fallbackDriver?.clearIfUnchanged(lastFallbackRaw);
            lastFallbackRaw = null;
            return {
              ok: true,
              persistedTo: "file",
              mergedState: null,
              error: null,
              warning: null,
            };
          } catch (firstErr) {
            writeErr = firstErr;
            try {
              const latestRaw = await readTextFile(filePath);
              if (latestRaw !== lastRaw) {
                const remoteState = parseStorePayload(latestRaw, repoRoot);
                if (remoteState.warning || reservationConflict(remoteState)) {
                  return { ok: false, persistedTo: "none", error: remoteState.warning || "別の送信が既に記録されています" };
                }
                if (hasAmbiguousDeletion(enqueueBase, remoteState, options) || remoteDeletionConflict(enqueueBase, remoteState, normalized)) {
                  return { ok: false, persistedTo: "none", error: "同時変更と削除が競合しました。注釈を確認してください" };
                }
                const merged = mergeStoreStates(remoteState, normalized, options);
                const mergedSerialized = serializeStorePayload({ repoRoot, ...merged });
                if (mergedSerialized.tooLarge) {
                  return {
                    ok: false,
                    persistedTo: "none",
                    mergedState: null,
                    error: `マージ後の注釈データが保存上限 (${Math.floor(MAX_STORE_BYTES / 1024)} KiB) を超えています`,
                    warning: null,
                  };
                }
                await writeTextFile(filePath, mergedSerialized.json, latestRaw);
                lastRaw = mergedSerialized.json;
                lastState = merged;
                fallbackDriver?.clearIfUnchanged(lastFallbackRaw);
                lastFallbackRaw = null;
                return {
                  ok: true,
                  persistedTo: "file",
                  mergedState: merged,
                  error: null,
                  warning: null,
                };
              }
            } catch (retryErr) {
              writeErr = retryErr;
            }
          }

          if (fallbackDriver && !options.requireAtomicFile) {
            const fbRes = fallbackDriver.save(normalized);
            if (fbRes.ok) {
              lastFallbackRaw = fallbackDriver.raw();
              lastState = normalized;
              await fallbackDriver.flush().catch(() => {});
              return {
                ok: true,
                persistedTo: "fallback",
                mergedState: null,
                error: null,
                warning: `ファイル保存に失敗したため localStorage へ退避保存しました: ${String(writeErr?.message ?? writeErr)}`,
              };
            }
          }

          return {
            ok: false,
            persistedTo: "none",
            mergedState: null,
            error: String(writeErr?.message ?? writeErr),
            warning: null,
          };
        }

        if (fallbackDriver && !options.requireAtomicFile) {
          const fbRes = fallbackDriver.save(normalized);
          if (fbRes.ok) {
            lastFallbackRaw = fallbackDriver.raw();
            lastState = normalized;
            await fallbackDriver.flush().catch(() => {});
            return {
              ok: true,
              persistedTo: "fallback",
              mergedState: null,
              error: null,
              warning: null,
            };
          }
          return {
            ok: false,
            persistedTo: "none",
            mergedState: null,
            error: fbRes.error,
            warning: null,
          };
        }

        return {
          ok: false,
          persistedTo: "none",
          mergedState: null,
          error: "storage is unavailable",
          warning: null,
        };
      };

      const next = writeChain.then(task, task);
      writeChain = next.catch(() => {});
      return next;
    },

    async clear(deliveryLedger = [], prefs = DEFAULT_PREFS) {
      return this.save({ summary: "", annotations: [], deliveryLedger, prefs }, { cleared: true });
    },

    async flush() {
      await writeChain.catch(() => {});
      if (fallbackDriver) {
        await fallbackDriver.flush().catch(() => {});
      }
    },
  };
}
