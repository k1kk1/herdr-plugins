// Explicit user-confirmed delivery layer with race (TOCTOU), wrong-target,
// and timeout/duplicate-send defenses.
// Pure ES module (no setTimeout or node:* dependencies) for Herdr QuickJS & Node.js.

const STATUS_PRIORITY = {
  idle: 0,
  done: 1,
  working: 2,
  blocked: 3,
};

const REPO_MATCH_PRIORITY = {
  match: 0,
  unknown: 1,
  mismatch: 2,
};

const DEFINITE_NOT_SENT_KINDS = new Set([
  "blocked",
  "status_mismatch",
  "not_found",
  "finished",
  "invalid_params",
  "needs_target",
  "machine_unknown",
]);

const CODE_TO_KIND = {
  3: "not_found",
  7: "needs_target",
  9: "blocked",
  10: "status_mismatch",
  11: "finished",
  124: "timeout",
};

const MAX_LEDGER = 30;

function simpleHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function normalizePath(p) {
  if (!p || typeof p !== "string") return "";
  const trimmed = p.replace(/\/+$/, "");
  return trimmed || "/";
}

function computeRepoMatch(cwd, repoRoot) {
  const normCwd = normalizePath(cwd);
  const normRepo = normalizePath(repoRoot);
  if (!normCwd || !normRepo) return "unknown";
  if (normCwd === normRepo || normCwd.startsWith(`${normRepo}/`)) return "match";
  return "mismatch";
}

function isValidTargetAddress(addr) {
  if (typeof addr !== "string") return false;
  const trimmed = addr.trim();
  if (!trimmed || trimmed !== addr) return false;
  return !/[\s\x00-\x1f\x7f]/.test(addr);
}

export function buildIdempotencyKey(mode, targetAddress, promptText) {
  return `${mode}:${targetAddress ?? "clipboard"}:${promptText.length}:${simpleHash(promptText)}`;
}

function buildConfirmationToken({
  idempotencyKey,
  targetSnapshot,
  ifStatus,
  allowRepoMismatch,
  allowDuplicateResend,
  acknowledgeUncertain,
  knownAttempts = [],
}) {
  const material = JSON.stringify({
    idempotencyKey,
    targetSnapshot,
    ifStatus,
    allowRepoMismatch: Boolean(allowRepoMismatch),
    allowDuplicateResend: Boolean(allowDuplicateResend),
    acknowledgeUncertain: Boolean(acknowledgeUncertain),
    knownAttempts,
  });
  return `${idempotencyKey}:${simpleHash(material)}`;
}

/**
 * Ranks live Herdr agents as delivery candidates, enriching each with live `cwd`, `pane`,
 * `programKey`, and `repoMatch` relative to the reviewed repository.
 */
export function listCandidateAgents(liveAgents = [], optionsOrSpaceId = null) {
  const opts =
    optionsOrSpaceId && typeof optionsOrSpaceId === "object"
      ? optionsOrSpaceId
      : { activeSpaceId: optionsOrSpaceId };
  const { activeSpaceId = null, panes = [], spaces = [], repoRoot = null } = opts;

  const paneById = new Map();
  const paneByTerminal = new Map();
  for (const p of panes ?? []) {
    if (p?.pane) paneById.set(p.pane, p);
    if (p?.terminal) paneByTerminal.set(p.terminal, p);
  }
  const spaceById = new Map();
  for (const s of spaces ?? []) {
    if (s?.id) spaceById.set(s.id, s);
    if (s?.space) spaceById.set(s.space, s);
  }

  const candidates = (liveAgents ?? [])
    .filter((a) => a && isValidTargetAddress(a.address))
    .map((a) => {
      const status = a.status ?? "unknown";
      const paneInfo = (a.pane ? paneById.get(a.pane) : null) ?? paneByTerminal.get(a.address) ?? null;
      const spaceInfo = a.space ? spaceById.get(a.space) : null;
      const cwd = paneInfo?.cwd || spaceInfo?.folder || null;
      const repoMatch = computeRepoMatch(cwd, repoRoot);

      const programName = a.program?.name || a.app || "Agent";
      const programKey = a.program?.key || a.app || null;
      const spaceName = a.space_name || spaceInfo?.name || a.space || "space";
      const tabName = a.tab_name || (a.tab_index != null ? `tab ${a.tab_index}` : "");

      const warnings = [];
      if (status === "blocked") {
        warnings.push("承認待ち等の blocked 状態です。誤応答を防ぐため、送信前にエージェント画面を確認してください。");
      } else if (status === "working") {
        warnings.push("作業中 (working) です。送信すると次ターンまたは割り込み入力になります。");
      }
      if (repoMatch === "mismatch") {
        warnings.push(`別フォルダ (${cwd}) で稼働中です（レビュー対象: ${repoRoot}）。`);
      }

      return {
        address: a.address,
        space: a.space ?? null,
        pane: a.pane ?? paneInfo?.pane ?? null,
        spaceName,
        tabName,
        tabIndex: a.tab_index ?? 0,
        status,
        programName,
        programKey,
        cwd,
        repoMatch,
        title: a.pane_name || a.title || "",
        deliverable: status !== "blocked",
        warnings,
        warning: warnings.length ? warnings.join(" / ") : null,
        label: `${programName} (${a.address}) · ${spaceName}${tabName ? " / " + tabName : ""} [${status}]`,
      };
    });

  return candidates.sort((a, b) => {
    const matchA = REPO_MATCH_PRIORITY[a.repoMatch] ?? 1;
    const matchB = REPO_MATCH_PRIORITY[b.repoMatch] ?? 1;
    if (matchA !== matchB) return matchA - matchB;

    const activeA = activeSpaceId && a.space === activeSpaceId ? 0 : 1;
    const activeB = activeSpaceId && b.space === activeSpaceId ? 0 : 1;
    if (activeA !== activeB) return activeA - activeB;

    const prioA = STATUS_PRIORITY[a.status] ?? 4;
    const prioB = STATUS_PRIORITY[b.status] ?? 4;
    if (prioA !== prioB) return prioA - prioB;

    const spaceCmp = a.spaceName.localeCompare(b.spaceName);
    if (spaceCmp !== 0) return spaceCmp;
    if (a.tabIndex !== b.tabIndex) return a.tabIndex - b.tabIndex;
    return a.address.localeCompare(b.address);
  });
}

/**
 * Step 1 of explicit delivery: validates target identity, repo match, status, and ledger history.
 */
export function prepareDelivery({
  mode,
  targetAgent = null,
  promptText = "",
  annotationCount = 0,
  repoRoot = null,
  allowRepoMismatch = false,
  deliveryLedger = [],
  allowDuplicateResend = false,
  acknowledgeUncertain = false,
} = {}) {
  if (typeof promptText !== "string" || !promptText.trim()) {
    return { ok: false, code: "empty_prompt", error: "送信するレビュー文面が空です" };
  }

  if (mode === "clipboard") {
    const idempotencyKey = buildIdempotencyKey("clipboard", null, promptText);
    return {
      ok: true,
      plan: {
        token: buildConfirmationToken({
          idempotencyKey,
          targetSnapshot: null,
          ifStatus: null,
          allowRepoMismatch: false,
          allowDuplicateResend: false,
          acknowledgeUncertain: false,
        }),
        idempotencyKey,
        mode: "clipboard",
        targetAddress: null,
        targetLabel: "クリップボード",
        targetStatus: null,
        targetSnapshot: null,
        ifStatus: null,
        promptText,
        annotationCount,
        charCount: promptText.length,
        previewCommand: "clipboard.write",
        warnings: [],
        warning: null,
      },
    };
  }

  if (mode === "herdr-agent") {
    if (!targetAgent || !isValidTargetAddress(targetAgent.address)) {
      return {
        ok: false,
        code: "invalid_target",
        error: "送信先エージェントが未選択、またはアドレス形式が不正です",
      };
    }

    const status = targetAgent.status ?? "unknown";
    if (status === "blocked") {
      return {
        ok: false,
        code: "target_blocked",
        error:
          "blocked 状態のエージェントには直接送信できません（意図しない操作承認を防ぐためガードしています）。クリップボードへコピーして状態確認後に貼り付けてください。",
      };
    }

    const repoMatch =
      targetAgent.repoMatch && targetAgent.repoMatch !== "unknown"
        ? targetAgent.repoMatch
        : computeRepoMatch(targetAgent.cwd, repoRoot);

    if (repoMatch === "mismatch" && !allowRepoMismatch) {
      return {
        ok: false,
        code: "repo_mismatch",
        error: `宛先エージェントの作業フォルダ (${targetAgent.cwd}) がレビュー対象 (${repoRoot}) と一致しません。誤送信を防ぐため、意図した宛先であることを許可してから確認してください。`,
      };
    }

    const idempotencyKey = buildIdempotencyKey("herdr-agent", targetAgent.address, promptText);
    const matchingEntries = (deliveryLedger ?? []).filter(
      (entry) => entry && entry.token === idempotencyKey && entry.targetAddress === targetAgent.address
    );
    const latestEntry = [...matchingEntries].reverse().find((entry) => entry.status !== "failed_not_sent") ?? null;

    if (latestEntry?.status === "uncertain" && !acknowledgeUncertain) {
      return {
        ok: false,
        code: "uncertain_previous_delivery",
        error:
          "前回の送信はタイムアウトまたは通信異常により到達有無が不明です。重複送信を防ぐため、対象エージェント画面を確認したうえで再送許可を有効にしてください。",
      };
    }

    if (latestEntry?.status === "delivered" && !allowDuplicateResend) {
      return {
        ok: false,
        code: "already_delivered",
        error:
          "同じレビュー文面はすでにこのエージェントへ送信済みです。再送が必要な場合は明示的に再送許可を有効にしてください。",
      };
    }

    const targetSnapshot = {
      address: targetAgent.address,
      space: targetAgent.space ?? null,
      pane: targetAgent.pane ?? null,
      programKey: targetAgent.programKey ?? null,
      cwd: targetAgent.cwd ?? null,
      status,
    };

    const ifStatus = status === "idle" ? "idle" : status === "working" ? "working" : null;
    const warnings = [];
    if (status === "working") {
      warnings.push("対象エージェントは working 状態です。意図したタイミングか確認のうえ確定してください。");
    }
    if (repoMatch === "mismatch" && allowRepoMismatch) {
      warnings.push(`別フォルダ (${targetAgent.cwd}) への送信が明示許可されています。`);
    }
    if (latestEntry?.status === "uncertain" && acknowledgeUncertain) {
      warnings.push("前回送信の到達確認後の再送が明示許可されています。");
    }
    if (latestEntry?.status === "delivered" && allowDuplicateResend) {
      warnings.push("同一内容の再送が明示許可されています。");
    }

    const previewArgs = ifStatus
      ? `--json --if ${ifStatus} ${targetAgent.address}`
      : `--json ${targetAgent.address}`;

    return {
      ok: true,
      plan: {
        token: buildConfirmationToken({
          idempotencyKey,
          targetSnapshot,
          ifStatus,
          allowRepoMismatch,
          allowDuplicateResend,
          acknowledgeUncertain,
          knownAttempts: matchingEntries.map(({ attemptId, status }) => ({ attemptId, status })),
        }),
        idempotencyKey,
        knownAttempts: matchingEntries.map(({ attemptId, status }) => ({ attemptId, status })),
        mode: "herdr-agent",
        targetAddress: targetAgent.address,
        targetLabel: targetAgent.label || targetAgent.address,
        targetStatus: status,
        targetSnapshot,
        ifStatus,
        promptText,
        annotationCount,
        charCount: promptText.length,
        previewCommand: `hc send ${previewArgs} <レビュー文面 (${promptText.length} chars)>`,
        warnings,
        warning: warnings.length ? warnings.join(" / ") : null,
      },
    };
  }

  return { ok: false, code: "unsupported_mode", error: `未対応の送信モードです: ${String(mode)}` };
}

/**
 * Verifies right before sending that the live target agent still exists and matches the confirmed snapshot.
 */
export function verifyLiveTargetSnapshot(plan, liveTarget) {
  const snap = plan?.targetSnapshot;
  if (!snap) return { ok: true };

  if (!liveTarget) {
    return {
      ok: false,
      code: "target_missing",
      error: `送信直前の再確認でエージェント (${snap.address}) が見つかりませんでした（終了した可能性があります）。送信は行われていません。`,
    };
  }

  const liveStatus = liveTarget.status ?? "unknown";
  if (liveStatus === "blocked") {
    return {
      ok: false,
      code: "target_blocked",
      error: `送信直前に ${snap.address} が blocked 状態へ変化したため送信を中止しました。`,
    };
  }
  if (liveStatus !== snap.status) {
    return {
      ok: false,
      code: "target_state_changed",
      error: `送信直前に ${snap.address} の状態が ${snap.status} → ${liveStatus} に変化したため送信を中止しました。`,
    };
  }

  const checks = [
    ["space", snap.space, liveTarget.space],
    ["pane", snap.pane, liveTarget.pane],
    ["programKey", snap.programKey, liveTarget.programKey],
  ];
  for (const [field, expected, actual] of checks) {
    if (expected != null && actual != null && expected !== actual) {
      return {
        ok: false,
        code: "target_identity_changed",
        error: `送信直前に ${snap.address} の識別情報 (${field}) が変化したため送信を中止しました。`,
      };
    }
  }
  if (snap.cwd != null && liveTarget.cwd != null && normalizePath(snap.cwd) !== normalizePath(liveTarget.cwd)) {
    return {
      ok: false,
      code: "target_identity_changed",
      error: `送信直前に ${snap.address} の作業フォルダが ${snap.cwd} → ${liveTarget.cwd} に変化したため送信を中止しました。`,
    };
  }

  return { ok: true };
}

function parseJsonErrorPayload(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text.trim());
    if (parsed?.error && typeof parsed.error === "object") {
      return parsed.error;
    }
  } catch {}
  return null;
}

/**
 * Classifies an `hc send` or transport error into definite non-delivery (`failed_not_sent`)
 * vs ambiguous delivery (`uncertain`, e.g. timeout / socket drop).
 */
export function classifyHcError(err) {
  const code = typeof err?.code === "number" ? err.code : null;
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const stdout = typeof err?.stdout === "string" ? err.stdout : "";
  const parsedErr = parseJsonErrorPayload(stderr) ?? parseJsonErrorPayload(stdout);

  const rawKind =
    typeof err?.kind === "string"
      ? err.kind
      : typeof parsedErr?.kind === "string"
        ? parsedErr.kind
        : code != null && CODE_TO_KIND[code]
          ? CODE_TO_KIND[code]
          : null;

  const rawMessage =
    parsedErr?.message ||
    stderr.trim() ||
    stdout.trim() ||
    err?.message ||
    String(err ?? "hc send failed");
  const hint = parsedErr?.hint ? ` (${parsedErr.hint})` : "";
  const fullMessage = `${rawMessage}${hint}`;

  if (
    DEFINITE_NOT_SENT_KINDS.has(rawKind) ||
    (code != null && [3, 7, 9, 10, 11].includes(code))
  ) {
    return {
      outcome: "failed_not_sent",
      kind: rawKind || CODE_TO_KIND[code] || "rejected",
      retryableWithoutInspect: true,
      message: fullMessage,
    };
  }

  const isTimeout =
    Boolean(err?.timedOut) ||
    code === 124 ||
    rawKind === "timeout" ||
    /timeout|timed out/i.test(fullMessage);

  return {
    outcome: "uncertain",
    kind: isTimeout ? "timeout" : rawKind || "transport_uncertain",
    retryableWithoutInspect: false,
    message: fullMessage,
  };
}

/**
 * Stateful delivery coordinator providing synchronous single-flight locks, pre-flight
 * live target snapshot verification, structured error classification, and bounded ledger.
 */
export function createDeliveryController({ initialLedger = [] } = {}) {
  const inFlightByKey = new Set();
  const inFlightByTarget = new Set();
  let ledger = Array.isArray(initialLedger) ? [...initialLedger].slice(-MAX_LEDGER) : [];
  let attemptSeq = 0;

  function appendLedger(entry) {
    ledger = [...ledger, entry].slice(-MAX_LEDGER);
    return entry;
  }

  return {
    getLedger() {
      return [...ledger];
    },
    loadLedger(entries) {
      ledger = Array.isArray(entries) ? [...entries].slice(-MAX_LEDGER) : [];
    },
    isInFlight(targetAddress = null) {
      if (targetAddress) return inFlightByTarget.has(targetAddress);
      return inFlightByKey.size > 0 || inFlightByTarget.size > 0;
    },

    async execute(
      plan,
      { confirmedToken, transport, resolveLiveTarget, persistLedger, checking = false, now = () => Date.now() } = {}
    ) {
      if (checking) {
        return {
          ok: false,
          code: "checking_mode",
          outcome: "failed_not_sent",
          uncertain: false,
          error: "herdr-app check 実行中は送信しません",
        };
      }
      if (!plan || !confirmedToken || confirmedToken !== plan.token) {
        return {
          ok: false,
          code: "token_mismatch",
          outcome: "failed_not_sent",
          uncertain: false,
          error: "送信内容または宛先状態が変更されたため確認が無効になりました。再確認してください。",
        };
      }
      if (!transport || typeof transport.send !== "function") {
        return {
          ok: false,
          code: "missing_transport",
          outcome: "failed_not_sent",
          uncertain: false,
          error: "送信トランスポートが利用できません",
        };
      }

      const key = plan.idempotencyKey || plan.token;
      if (inFlightByKey.has(key) || (plan.targetAddress && inFlightByTarget.has(plan.targetAddress))) {
        return { ok: false, code: "already_in_flight", outcome: "failed_not_sent", uncertain: false, error: "送信が進行中です" };
      }
      if (plan.mode === "herdr-agent" && typeof persistLedger !== "function") {
        return { ok: false, code: "persistence_required", outcome: "failed_not_sent", uncertain: false, error: "送信前の台帳保存が利用できません" };
      }
      inFlightByKey.add(key);
      if (plan.targetAddress) inFlightByTarget.add(plan.targetAddress);
      attemptSeq += 1;
      const attemptId = `att_${now()}_${attemptSeq}_${Math.random().toString(36).slice(2)}`;
      const knownAttempts = plan.knownAttempts ?? [];
      const currentAttempts = ledger.filter((entry) => entry.token === key && entry.targetAddress === plan.targetAddress);
      const changedAttempts = knownAttempts.some((known) => !currentAttempts.some((entry) => entry.attemptId === known.attemptId && entry.status === known.status)) ||
        currentAttempts.some((entry) => entry.status !== "failed_not_sent" && !knownAttempts.some((known) => known.attemptId === entry.attemptId));
      if (plan.mode === "herdr-agent" && changedAttempts) {
        inFlightByKey.delete(key);
        if (plan.targetAddress) inFlightByTarget.delete(plan.targetAddress);
        return { ok: false, code: "stale_confirmation", outcome: "failed_not_sent", uncertain: false, error: "送信履歴が変わりました。再確認してください" };
      }
      const replaceAttempt = (entry) => {
        ledger = [...ledger.filter((item) => item.attemptId !== attemptId), entry].slice(-MAX_LEDGER);
      };
      try {
        if (plan.mode === "herdr-agent") {
          const pending = { token: key, targetAddress: plan.targetAddress, status: "uncertain", attemptId, turn: null, timestamp: now(), errorKind: null };
          appendLedger(pending);
          let saved;
          try { saved = await persistLedger([...ledger], { reservation: { ...pending, knownAttempts }, requireAtomicFile: true }); }
          catch (e) { saved = { ok: false, error: String(e?.message ?? e) }; }
          if (!saved?.ok) {
            // An ambiguous write may have reached storage; keep the local uncertain record.
            return { ok: false, code: "persistence_failed", outcome: "failed_not_sent", uncertain: false, error: saved?.error ?? "送信前の台帳保存に失敗しました" };
          }
          if (saved.mergedState?.deliveryLedger) ledger = [...saved.mergedState.deliveryLedger];
        }
        // The target can change during the durable write; recheck immediately before send.
        if (plan.mode === "herdr-agent" && typeof resolveLiveTarget === "function") {
          const check = verifyLiveTargetSnapshot(plan, resolveLiveTarget(plan.targetAddress));
          if (!check.ok) {
            const entry = { token: key, targetAddress: plan.targetAddress, status: "failed_not_sent", attemptId, turn: null, timestamp: now(), errorKind: check.code };
            replaceAttempt(entry);
            let saved;
            try { saved = await persistLedger([...ledger], { requireAtomicFile: true }); } catch {}
            return { ok: false, code: check.code, outcome: "failed_not_sent", uncertain: false, error: check.error, persistenceWarning: !saved?.ok };
          }
        }
        let result;
        try {
          const detail = await transport.send(plan);
          const turn = Number.isInteger(detail?.turn) ? detail.turn : null;
          const entry = { token: key, targetAddress: plan.targetAddress ?? null, status: "delivered", attemptId, turn, timestamp: now(), errorKind: null };
          replaceAttempt(entry);
          result = { ok: true, outcome: "delivered", deliveredAt: entry.timestamp, mode: plan.mode, targetAddress: plan.targetAddress ?? null, turn, ledgerEntry: entry, detail: detail ?? null };
        } catch (err) {
          const classified = classifyHcError(err);
          const entry = { token: key, targetAddress: plan.targetAddress ?? null, status: classified.outcome, attemptId, turn: null, timestamp: now(), errorKind: classified.kind };
          replaceAttempt(entry);
          result = { ok: false, code: classified.kind, outcome: classified.outcome, uncertain: classified.outcome === "uncertain", error: classified.message, ledgerEntry: entry };
        }
        if (plan.mode === "herdr-agent") {
          let saved;
          try { saved = await persistLedger([...ledger], { requireAtomicFile: true }); } catch {}
          if (saved?.mergedState?.deliveryLedger) ledger = [...saved.mergedState.deliveryLedger];
          if (!saved?.ok) result.persistenceWarning = true;
        }
        return result;
      } finally {
        inFlightByKey.delete(key);
        if (plan.targetAddress) inFlightByTarget.delete(plan.targetAddress);
      }
    },
  };
}

/**
 * Convenience wrapper around `createDeliveryController().execute(...)` for single-shot callers/tests.
 */
export async function executeDelivery(plan, options = {}) {
  const controller = options.controller ?? createDeliveryController();
  return controller.execute(plan, options);
}

/**
 * Wraps Herdr's `hc` CLI function with `--json` and `--if <status>` (when idle/working),
 * never passing `--force` and preserving structured error fields for `classifyHcError`.
 */
export function createHcTransport(hcFn) {
  if (typeof hcFn !== "function") {
    throw new Error("hcFn must be a function");
  }
  return {
    async send(plan) {
      if (plan.mode !== "herdr-agent") {
        throw new Error(`Unsupported mode for hc transport: ${plan.mode}`);
      }
      const args = ["send", "--json"];
      if (plan.ifStatus === "idle" || plan.ifStatus === "working") {
        args.push("--if", plan.ifStatus);
      }
      args.push(plan.targetAddress, plan.promptText);

      const res = await hcFn(args);
      if (!res) {
        const err = new Error("hc send returned no result");
        err.kind = "transport_uncertain";
        throw err;
      }
      if (res.code !== 0) {
        const err = new Error(
          res.stderr?.trim() || res.stdout?.trim() || `hc send exited with code ${res.code}`
        );
        err.code = res.code;
        err.stdout = res.stdout ?? "";
        err.stderr = res.stderr ?? "";
        throw err;
      }

      let parsed = null;
      if (typeof res.stdout === "string" && res.stdout.trim()) {
        try {
          parsed = JSON.parse(res.stdout.trim());
        } catch {}
      }
      return {
        stdout: res.stdout ?? "",
        turn: Number.isInteger(parsed?.turn) ? parsed.turn : null,
        status: typeof parsed?.status === "string" ? parsed.status : null,
        started: typeof parsed?.started === "boolean" ? parsed.started : null,
      };
    },
  };
}

/**
 * In-memory fake transport for tests and dry-run verification.
 */
export function createFakeTransport(options = {}) {
  const calls = [];
  return {
    calls,
    async send(plan) {
      calls.push({ plan, timestamp: Date.now() });
      if (options.delayPromise) {
        await options.delayPromise;
      }
      if (options.failWith) {
        if (options.failWith instanceof Error) throw options.failWith;
        if (typeof options.failWith === "object") {
          const err = new Error(options.failWith.message || options.failWith.stderr || "fake send error");
          Object.assign(err, options.failWith);
          throw err;
        }
        throw new Error(String(options.failWith));
      }
      return {
        fake: true,
        callCount: calls.length,
        ...(options.returnValue ?? {}),
      };
    },
  };
}
