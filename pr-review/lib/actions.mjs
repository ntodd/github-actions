// What a person can ask for on a finding, and how they ask: a checkbox
// at the end of the bot's comment, or a reply that starts with a
// command. The run that carries the actions out reads both from the
// threads as GitHub has them, never from an event's payload.

import { designId } from "./design.mjs";
import { COMMENT_MARKER } from "./review.mjs";

export const ACTIONS = { fix: "Fix this", plan: "Plan it", draft: "Draft it", file: "File it" };
const NAMES = Object.keys(ACTIONS);
const BOT = "github-actions";

const MARKER = /<!--\s*pr-review(?:\s[^>]*)?-->/g;
const box = (action, mark) => new RegExp(`^- \\[${mark}\\] ${ACTIONS[action]}[ \\t]*$`, "m");
const ANY_BOX = new RegExp(`^- \\[[ xX]\\] (?:${Object.values(ACTIONS).join("|")})[ \\t]*\\n?`, "gm");

// Where no action reaches: workflows, and the files an agent takes its
// instructions and settings from. A suggestion is never offered there
// and a patch that touches one is refused.
const AGENT_FILES = new Set(["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "REVIEW.md", ".mcp.json"]);
export function offLimits(path) {
  const parts = String(path ?? "").split("/");
  return parts[0].toLowerCase() === ".github" || parts.includes(".claude") || AGENT_FILES.has(parts.at(-1));
}

export const checkboxes = (actions) => actions.map((a) => `- [ ] ${ACTIONS[a]}`).join("\n");
export const ticked = (body) => NAMES.filter((a) => box(a, "[xX]").test(String(body ?? "")));
export const untick = (body, action) => String(body ?? "").replace(box(action, "[xX]"), `- [ ] ${ACTIONS[action]}`);

// The finding as it was written, for a prompt or an issue.
export const plain = (body) => String(body ?? "").replace(MARKER, "").replace(ANY_BOX, "").replace(/\n{3,}/g, "\n\n").trim();

// On the bot's reply once it has carried an action out, or said why not.
export const actionMarker = (action) => `<!-- pr-review action=${action} -->`;
const answered = (body) => /<!-- pr-review action=\w+ -->/.test(String(body ?? ""));

export function command(body) {
  const m = /^\s*\/(fix|plan|draft|file)(?![\w-])\s*([\s\S]*)$/i.exec(String(body ?? ""));
  return m ? { action: m[1].toLowerCase(), text: m[2].trim() } : null;
}

const titleOf = (finding) => finding.split("\n")[0].replace(/^\*\*[^*]+:\*\*\s*/, "").trim();

// Every action asked for and not yet answered, on the bot's findings
// whose threads are open. A tick counts when the comment's last editor
// is trusted, and a command when its author is. A trusted user's replies
// are that thread's instructions. Every other reply is data.
export function requests({ threads, trusted }) {
  const out = [];
  for (const t of threads) {
    const [root, ...replies] = t.comments ?? [];
    if (t.resolved || !root?.bot || root.author !== BOT) continue;
    const design = designId(root.body);
    if (!design && !String(root.body ?? "").includes(COMMENT_MARKER)) continue;

    const asked = new Map();
    if (root.editor && trusted.has(root.editor)) for (const a of ticked(root.body)) asked.set(a, true);
    const instructions = [];
    const others = [];
    let pending = [];
    for (const r of replies) {
      const ours = r.bot && r.author === BOT;
      if (ours && answered(r.body)) pending = [];
      if (!r.bot && trusted.has(r.author)) {
        const c = command(r.body);
        if (c) pending.push(c.action);
        const body = c ? c.text : String(r.body ?? "").trim();
        if (body) instructions.push({ author: r.author, body });
      } else {
        others.push({ author: r.author, body: plain(r.body) });
      }
    }
    for (const a of pending) if (!asked.has(a)) asked.set(a, false);

    const finding = plain(root.body);
    const findingId = design ?? `c${root.id}`;
    for (const action of NAMES.filter((a) => asked.has(a))) {
      out.push({
        key: `${action}-${findingId}`,
        action,
        kind: design ? "design" : "line",
        findingId,
        threadId: t.id,
        commentId: root.id,
        url: root.url,
        path: t.path,
        line: t.line ?? null,
        title: titleOf(finding),
        finding,
        ticked: asked.get(action),
        instructions,
        others,
      });
    }
  }
  return out;
}
