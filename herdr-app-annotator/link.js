import { openOverlay, run } from "herdr";
import { resolveMarkdownLinkAction } from "./link-logic.js";

/**
 * Herdr terminal link handler for Markdown files (.md / .markdown / .mdx).
 * Opens the clicked Markdown file inside herdr-annotator (Pane split beside the
 * clicked terminal when a pane ID is available, or overlay window otherwise)
 * without sending anything automatically to an agent.
 */
export function handleLink(click) {
  const plan = resolveMarkdownLinkAction(click, "herdr-annotator");
  if (plan.decision !== "handled") {
    return "pass";
  }
  if (plan.action === "run") {
    run(plan.command, plan.args);
    return "handled";
  }
  if (plan.action === "openOverlay") {
    openOverlay(plan.spec);
    return "handled";
  }
  return "pass";
}
