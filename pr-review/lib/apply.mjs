// Carries out what the fix run was asked for, with the only tokens that
// can write: the commit, the draft branches and their pull requests, the
// issues and the resolved threads are the App's, so CI runs on what it
// pushes. The replies in the threads are the workflow's own, like the
// findings they answer.

import { actionMarker, untick } from "./actions.mjs";
import { refusal } from "./patch.mjs";
import { clean } from "./review.mjs";

const short = (sha) => sha.slice(0, 7);
const VERB = { fix: "fix", plan: "plan", draft: "draft", file: "file" };

export async function runApply({ gh, app, context, fix, error, changesFor, reviewLabel, rereview, log = console.log }) {
  const { pr, requests } = context;
  const out = { commit: null, fixed: 0, planned: 0, drafted: 0, filed: 0, failed: 0 };
  const of = (action) => requests.filter((r) => r.action === action);
  const taskOf = (r) => (fix?.tasks ?? []).find((t) => t.name === (r.action === "draft" ? `draft-${r.findingId}` : r.action));
  // What Claude's run came to for a request: done or failed, with its note.
  const outcome = (r) => {
    const task = taskOf(r);
    if (!task) return { status: "failed", note: error || "the fix job left no result for it" };
    if (task.error) return { status: "failed", note: task.error };
    return task.results?.find((x) => x.key === r.key) ?? { status: "failed", note: "the fix job left no result for it" };
  };

  // The answer in the thread. Its marker is what spends a command, and a
  // ticked box is cleared, so asking again takes ticking or replying again.
  async function say(r, text) {
    try {
      await gh.reply(pr.number, r.commentId, `${text}\n\n${actionMarker(r.action)}`);
      if (!r.ticked) return;
      const { body } = await gh.getComment(r.commentId);
      const cleared = untick(body, r.action);
      if (cleared !== body) await gh.updateComment(r.commentId, cleared);
    } catch (e) {
      log(`::warning::Couldn't answer the ${r.action} request on comment ${r.commentId}: ${e.message}`);
    }
  }
  const couldnt = (r, why) => {
    out.failed++;
    return say(r, `Couldn't ${VERB[r.action]} this: ${clean(why)}`);
  };
  async function resolve(r) {
    try {
      await app.resolveThread(r.threadId);
    } catch (e) {
      log(`::warning::Couldn't resolve the thread at comment ${r.commentId}: ${e.message}`);
    }
  }

  // Fix this: one commit for the batch, on the head the run started on.
  const fixes = of("fix");
  const made = fixes.filter((r) => outcome(r).status === "done");
  let unapplied = "";
  if (made.length) {
    const moved = `\`${pr.headRef}\` has moved since the run started. Add the label again to fix it on the new head.`;
    try {
      const now = await gh.getPull(pr.number);
      if (now.state !== "open") unapplied = "the pull request isn't open any more.";
      else if (now.head.sha !== pr.headSha) unapplied = moved;
      else {
        const changes = changesFor("fix");
        unapplied = refusal(changes) ?? "";
        if (!unapplied) {
          const message = [`Apply ${made.length === 1 ? "a fix" : `${made.length} fixes`} from the review`, "", ...made.map((r) => `- ${r.title} (${r.path}${r.line == null ? "" : `:${r.line}`})`)].join("\n");
          const sha = await app.commit({ parent: pr.headSha, message, changes });
          try {
            // Not forced, so it lands only if the branch is still where the commit's parent is.
            await app.updateRef(pr.headRef, sha);
            out.commit = sha;
          } catch (e) {
            if (e.status !== 422) throw e;
            unapplied = moved;
          }
        }
      }
    } catch (e) {
      unapplied = e.message;
    }
  }
  for (const r of fixes) {
    const o = outcome(r);
    if (o.status !== "done") await couldnt(r, o.note);
    else if (!out.commit) {
      out.failed++;
      await say(r, `Couldn't apply the fix: ${clean(unapplied)}`);
    } else {
      out.fixed++;
      await say(r, [`Fixed in \`${short(out.commit)}\`.`, clean(o.note)].filter(Boolean).join(" "));
      await resolve(r);
    }
  }

  // Draft it: the same, onto a branch of its own with a pull request into
  // the pull request's branch, for its author to merge or close.
  for (const r of of("draft")) {
    const o = outcome(r);
    if (o.status !== "done") {
      await couldnt(r, o.note);
      continue;
    }
    const branch = `pr-review/draft-${r.findingId}`;
    try {
      const changes = changesFor(`draft-${r.findingId}`);
      const no = refusal(changes);
      if (no) {
        await couldnt(r, no);
        continue;
      }
      const title = `Draft: ${r.title}`;
      const sha = await app.commit({ parent: pr.headSha, message: title, changes });
      try {
        await app.createRef(branch, sha);
      } catch (e) {
        if (e.status !== 422) throw e;
        await couldnt(r, `the branch \`${branch}\` is already there from an earlier draft. Delete it, or merge or close its pull request, and ask again.`);
        continue;
      }
      const body = `${clean(o.note)}\n\nFrom [a finding](${r.url}) in the review of #${pr.number}. Merge it into \`${pr.headRef}\` or close it.`;
      const pull = await app.createPull({ title, head: branch, base: pr.headRef, body });
      out.drafted++;
      await say(r, `Drafted in #${pull.number}. Merge it into \`${pr.headRef}\` or close it.`);
    } catch (e) {
      await couldnt(r, e.message);
    }
  }

  // Plan it: Claude's plan as a reply. The thread stays open.
  for (const r of of("plan")) {
    const o = outcome(r);
    if (o.status !== "done") {
      await couldnt(r, o.note);
      continue;
    }
    out.planned++;
    await say(r, `**Plan**\n\n${clean(o.note)}`);
  }

  // File it: an issue from the finding, and the thread is done with.
  for (const r of of("file")) {
    try {
      const issue = await app.createIssue({ title: r.title, body: `${clean(r.finding)}\n\nFrom [a finding](${r.url}) in the review of #${pr.number}.` });
      out.filed++;
      await say(r, `Filed as #${issue.number}.`);
      await resolve(r);
    } catch (e) {
      await couldnt(r, e.message);
    }
  }

  if (rereview && out.commit) {
    try {
      // As the App: a label the workflow's own token adds starts no run.
      await app.addLabels(pr.number, [reviewLabel]);
    } catch (e) {
      log(`::warning::Couldn't ask for a review of ${short(out.commit)}: ${e.message}`);
    }
  }
  return out;
}
