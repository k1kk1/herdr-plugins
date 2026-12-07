// Self-contained request handler for resident board-tabs:
// installed Herdr mods cannot import files outside their own directory.

export const REQ_CMD_RE = /^annotator-req:([a-f0-9]{48})$/;

export function parseAnnotatorReqCommand(cmd) {
  if (typeof cmd !== "string") return null;
  const match = REQ_CMD_RE.exec(cmd.trim());
  return match ? match[1] : null;
}

export function inboxPath(home, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{48}$/.test(id)) {
    throw Error("invalid request id");
  }
  return `${String(home).replace(/\/+$/, "")}/data/annotator-request-inbox/${id}.json`;
}

function hash(s, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function queuePath(home, root) {
  if (typeof root !== "string" || !root.startsWith("/") || root === "/") {
    throw Error("absolute repository root required");
  }
  const base = root.replace(/\/+$/, "").split("/").pop() || "repo";
  const slug = base.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "repo";
  return `${String(home).replace(/\/+$/, "")}/data/herdr-annotator/queue-${slug}-${hash(root, 2166136261)}${hash(root, 3735928559)}.json`;
}

export function validFile(file) {
  return (
    typeof file === "string" &&
    !!file &&
    !file.startsWith("/") &&
    !file.includes("\0") &&
    !file.split("/").some((p) => !p || p === "." || p === "..")
  );
}

export async function enqueue({ root, file, exec, read, write, home, valid }) {
  if (!validFile(file) || root === "/") throw Error("invalid target");
  const verify = () => {
    if (!valid()) throw Error("Space が変更されました");
  };
  verify();
  const rev = await exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], {
    cwd: root,
    timeout: 15000,
  });
  if (rev.code !== 0 || rev.stdout.trim() !== root) {
    throw Error("ローカル repo を確認できません");
  }
  verify();
  const args = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.autoRefreshIndex=false",
    "--literal-pathspecs",
    "diff",
    "HEAD",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--binary",
    "--",
    file,
  ];
  const diff = await exec("git", args, { cwd: root, timeout: 15000 });
  verify();
  if (
    diff.code !== 0 ||
    typeof diff.stdout !== "string" ||
    !diff.stdout ||
    diff.stdout.length > 200000 ||
    diff.stdout.includes("GIT binary patch") ||
    diff.stdout.includes("Binary files ")
  ) {
    throw Error("追跡済みテキスト差分を取得できません");
  }
  const targetPath = queuePath(home, root);
  const raw = await read(targetPath);
  verify();
  let data;
  try {
    data = raw === null ? { version: 1, root, items: [] } : JSON.parse(raw);
  } catch {
    throw Error("queue data is corrupt");
  }
  if (!data || data.version !== 1 || data.root !== root || !Array.isArray(data.items)) {
    throw Error("queue data is invalid");
  }
  const seen = new Set();
  for (const item of data.items) {
    if (
      !validFile(item?.path) ||
      seen.has(item.path) ||
      typeof item.snapshot !== "string" ||
      !item.snapshot ||
      item.snapshot.length > 200000
    ) {
      throw Error("queue data is invalid");
    }
    seen.add(item.path);
  }
  const previous = data.items.find((item) => item.path === file);
  if (previous && previous.snapshot !== diff.stdout) throw Error("queued diff changed");
  if (!previous) {
    data.items.push({ path: file, snapshot: diff.stdout });
    verify();
    await write(targetPath, JSON.stringify(data), raw);
  }
  return { changed: !previous, file };
}

export function validateRequest(r) {
  if (!r || typeof r !== "object" || !/^[a-f0-9]{48}$/.test(r.id ?? "")) {
    throw Error("invalid request id");
  }
  if (typeof r.repoRoot !== "string" || !r.repoRoot.startsWith("/")) {
    throw Error("absolute repository path required");
  }
  if (r.action != null && r.action !== "enqueue") throw Error("invalid action");
  if (r.action === "enqueue" && !validFile(r.queueFile)) throw Error("invalid queue file");
  if (!["diff", "markdown"].includes(r.surface)) throw Error("invalid surface");
  if (r.surface === "markdown" && (typeof r.file !== "string" || !r.file.startsWith("/"))) {
    throw Error("absolute markdown path required");
  }
  if (!["popup", "panel", "right", "down"].includes(r.presentation)) {
    throw Error("invalid presentation");
  }
  if (
    typeof r.resultPath !== "string" ||
    !r.resultPath.startsWith("/") ||
    !r.resultPath.endsWith("/result.json")
  ) {
    throw Error("invalid result path");
  }
  if (
    r.ackPath != null &&
    (typeof r.ackPath !== "string" || !r.ackPath.startsWith("/") || !r.ackPath.endsWith("/ack.json"))
  ) {
    throw Error("invalid ack path");
  }
  if (
    r.bridgeAckPath != null &&
    (typeof r.bridgeAckPath !== "string" || !r.bridgeAckPath.startsWith("/") || !r.bridgeAckPath.endsWith("/bridge-ack.json"))
  ) {
    throw Error("invalid bridge ack path");
  }
  return r;
}

export function requireLocalSpace(focus, spacesList) {
  if (!focus?.space || !Array.isArray(spacesList)) {
    throw Error("フォーカス中のローカル Space を確認できません");
  }
  const space = spacesList.find((item) => item?.id === focus.space);
  if (!space || space.active !== true || space.machine !== null) {
    throw Error("ローカル Space を選択してください");
  }
  return space.id;
}

export const sharedKey = (id) => `herdr-annotator-request:${id}`;

export function annotatorProps(r, options = {}) {
  const handoffSpaceId =
    typeof options?.handoffSpaceId === "string" && options.handoffSpaceId
      ? options.handoffSpaceId
      : typeof options?.spaceId === "string" && options.spaceId
        ? options.spaceId
        : null;
  return {
    cwd: r.repoRoot,
    repoRoot: r.repoRoot,
    surface: r.surface,
    ...(r.file ? { file: r.file } : {}),
    handoffSharedKey: sharedKey(r.id),
    handoffResultPath: r.resultPath,
    ...(handoffSpaceId ? { handoffSpaceId } : {}),
    handoffRequest: {
      id: r.id,
      repoRoot: r.repoRoot,
      surface: r.surface,
      file: r.file ?? null,
    },
  };
}

/**
 * Handles a queued request file from `annotator-request` without opening a bridge pane.
 */
export async function handleAnnotatorRequest(id, deps) {
  if (typeof id !== "string" || !/^[a-f0-9]{48}$/.test(id)) {
    return { ok: false, error: "invalid request id" };
  }
  const home = deps.appHome();
  const raw = await deps.readTextFile(inboxPath(home, id));
  if (raw === null) {
    return { ok: false, error: "request not found" };
  }

  let r;
  try {
    r = validateRequest(JSON.parse(raw));
    if (r.id !== id) throw Error("request id mismatch");
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }

  if (r.ackPath) {
    try {
      await deps.writeTextFile(
        r.ackPath,
        JSON.stringify({ version: 1, requestId: r.id, outcome: "accepted" }),
        null
      );
    } catch {
      return { ok: false, outcome: "claimed" };
    }
  }

  const writeRejected = async (error) => {
    const message = String(error?.message ?? error);
    try {
      await deps.writeTextFile(
        r.resultPath,
        JSON.stringify({ version: 1, requestId: r.id, outcome: "rejected", error: message }),
        null
      );
    } catch {}
    return { ok: false, outcome: "rejected", error: message };
  };

  let spaceId;
  try {
    spaceId = requireLocalSpace(deps.focused(), deps.spaces());
  } catch (error) {
    return await writeRejected(error);
  }

  if (r.action === "enqueue") {
    try {
      const valid = () => {
        try {
          return requireLocalSpace(deps.focused(), deps.spaces()) === spaceId;
        } catch {
          return false;
        }
      };
      const result = await enqueue({
        root: r.repoRoot,
        file: r.queueFile,
        exec: deps.exec,
        read: deps.readTextFile,
        write: deps.writeTextFile,
        home,
        valid,
      });
      await deps.writeTextFile(
        r.resultPath,
        JSON.stringify({ version: 1, requestId: r.id, outcome: "queued", ...result }),
        null
      );
      return { ok: true, outcome: "queued", ...result };
    } catch (error) {
      return await writeRejected(error);
    }
  }

  try {
    const props = annotatorProps(r, { handoffSpaceId: spaceId });
    if (r.presentation === "popup") {
      deps.openOverlay({
        mod: "herdr-annotator",
        kind: "dialog",
        width: 0.92,
        height: 0.9,
        props,
      });
    } else if (r.presentation === "panel") {
      deps.setShared("herdr-annotator.pending-request", {
        id: r.id,
        targetPresentation: "panel",
        handoffSpaceId: spaceId,
        props,
      });
      deps.run("layout.select", { stack: "panel-body", child: "annotator-panel" });
      deps.run("layout.show", { id: "panel" });
      deps.run("herdr-annotator.apply-request");
    } else {
      deps.run("pane.split", {
        direction: r.presentation,
        mod: "herdr-annotator",
        props,
      });
    }
    return { ok: true, outcome: "launched", mode: r.presentation };
  } catch (error) {
    return await writeRejected(error);
  }
}
