/**
 * Pure terminal link routing logic for Markdown files in herdr-annotator.
 * Kept free of Herdr runtime imports so Node tests can verify it directly.
 */

const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i;

/**
 * Resolves a Herdr terminal LinkClick into a concrete open action or "pass".
 */
export function resolveMarkdownLinkAction(click, modName = "herdr-annotator") {
  if (!click || !click.link || click.link.kind !== "file" || !click.link.path) {
    return { decision: "pass", action: "pass" };
  }
  if (!MARKDOWN_EXT_RE.test(String(click.link.path))) {
    return { decision: "pass", action: "pass" };
  }

  const source = click.source ?? {};
  const props = {
    surface: "markdown",
    file: click.link.path,
    on: source.machine ?? null,
    line: typeof click.link.line === "number" && click.link.line > 0 ? click.link.line : null,
    cwd: source.cwd ?? null,
  };

  if (source.pane) {
    return {
      decision: "handled",
      action: "run",
      command: "pane.split",
      args: {
        direction: "right",
        pane: source.pane,
        mod: modName,
        props,
      },
    };
  }

  return {
    decision: "handled",
    action: "openOverlay",
    spec: {
      mod: modName,
      kind: "window",
      width: 0.92,
      height: 0.9,
      props,
    },
  };
}
