// Publishes the verdicts: a branch and a pull request for an update that
// passed, an issue for one that was flagged. It has the token that can
// write and no Claude credential, and it takes nothing on trust from the
// review job but the review itself: the verdict is worked out again
// here, and the result has to be for the plan's own digest.

import { parseMarker } from "./marker.mjs";
import { commitMessage, issueBody, issueTitle, prBody, title } from "./report.mjs";
import { verdict } from "./verdict.mjs";

// `org/team` is a team, sent by its slug. Anything else is a login.
export function parseReviewers(text) {
  const names = [...new Set(text.split(/[\s,]+/).map((n) => n.replace(/^@/, "")).filter(Boolean))];
  return { users: names.filter((n) => !n.includes("/")), teams: [...new Set(names.filter((n) => n.includes("/")).map((n) => n.slice(n.indexOf("/") + 1)))] };
}

const PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write", issues: "write" };

// The App's token for this job. An App can only ask a team for a review
// when it can see the organization's teams, and GitHub refuses a whole
// token over one permission the App doesn't have. So Members is asked for
// only when a team is named, and a refusal costs the team's request and
// nothing else.
export async function publishToken({ mint, reviewers, log = console.log }) {
  if (!reviewers.teams.length) return (await mint(PERMISSIONS)).token;
  try {
    return (await mint({ ...PERMISSIONS, members: "read" })).token;
  } catch (e) {
    log(`::warning::The App's token couldn't include the organization permission Members: Read-only, which asking a team for a review needs. Carrying on without it. ${e.message}`);
    return (await mint(PERMISSIONS)).token;
  }
}

const series = (parts, last = " and ") => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")}${last}${parts.at(-1)}` : (parts[0] ?? ""));
const who = ({ users, teams }) => series([...users.map((n) => `\`${n}\``), ...teams.map((n) => `the team \`${n}\``)]);

const rooted = (directory, files) => Object.fromEntries(Object.entries(files).map(([path, content]) => [directory === "." ? path : `${directory}/${path}`, content]));

export async function runPublish({ gh, plan, results, dryRun, defaultBranch, prLabel, flagLabel, runUrl, reviewers = { users: [], teams: [] }, autoMerge = "", log = console.log }) {
  const out = { opened: [], updated: [], refreshed: [], flagged: [], failed: [], report: "" };
  const say = (text) => (out.report += `${text}\n\n`);

  let issues;
  // Once an update has a new verdict, the issues for the dependency's
  // earlier versions have nothing left to say.
  async function supersede(u, note) {
    issues ??= await gh.issues(flagLabel);
    for (const i of issues) {
      const m = parseMarker(i.body);
      const stale = !i.pull_request && i.state === "open" && /\[bot\]$/.test(i.user?.login ?? "") && m && m.ecosystem === u.ecosystem && m.directory === u.directory && m.name === u.name && m.digest !== u.digest;
      if (!stale) continue;
      await gh.comment(i.number, note);
      await gh.closeIssue(i.number);
    }
  }

  const asks = reviewers.users.length + reviewers.teams.length > 0;

  // An approval is for the version the pull request had when it was
  // given. With stale reviews left standing on a push, auto-merge would
  // merge the new version on it. So the approvals go first, and if one
  // can't be dismissed the new version stays off the branch.
  async function dismissApprovals(u) {
    try {
      for (const review of await gh.reviews(u.pr)) {
        if (review.state === "APPROVED") await gh.dismissReview(u.pr, review.id, `dependency-dr: this pull request now updates \`${u.name}\` to ${u.to}. The approval was for a different version.`);
      }
    } catch (e) {
      throw new Error(`#${u.pr}'s approvals couldn't be dismissed, so ${u.to} wasn't pushed to it: ${e.message}`);
    }
  }

  // Neither is worth losing the pull request over. Auto-merge is refused
  // when the repo doesn't allow it, or when nothing is left to wait for.
  async function handOver(pull) {
    const attempt = async (what, fn) => {
      try {
        await fn();
      } catch (e) {
        log(`::warning::Couldn't ${what}: ${e.message}`);
      }
    };
    if (asks) await attempt(`request a review of #${pull.number} from ${who(reviewers)}`, () => gh.requestReviewers(pull.number, reviewers));
    if (autoMerge) await attempt(`turn on auto-merge for #${pull.number}`, () => gh.enableAutoMerge(pull.node_id, autoMerge));
  }

  const would = (u) => {
    const steps = [u.pr && "dismiss its approvals", asks && `request a review from ${who(reviewers)}`, autoMerge && `turn on auto-merge (${autoMerge})`].filter(Boolean);
    return steps.length ? `Would ${series(steps, ", and ")}.\n\n` : "";
  };

  const push = async (u) => gh.setBranch(u.branch, await gh.commit({ parent: plan.baseSha, message: commitMessage(u), files: rooted(u.directory, u.files) }));

  for (const u of plan.updates) {
    if (u.action !== "review" && u.action !== "refresh") continue;
    try {
      if (u.action === "refresh") {
        if (dryRun) say(`Would move \`${u.branch}\` onto the new base for #${u.pr}.`);
        else await push(u);
        out.refreshed.push({ id: u.id, number: u.pr });
        continue;
      }

      const r = results.get(u.id);
      if (!r?.result) throw new Error(r?.error || "the review job left no result");
      const result = r.result;
      if (result.id !== u.id || result.digest !== u.digest) throw new Error("the review's result is for other changes than the plan's");
      const passed = verdict({ review: result.review, signals: [...u.signals, ...(result.signals ?? [])] }) === "pass";

      if (passed) {
        const pr = { title: title(u), body: prBody({ update: u, result, runUrl }) };
        if (dryRun) {
          say(`Would ${u.pr ? `update #${u.pr}` : "open a pull request"}: ${pr.title}\n\n${would(u)}${pr.body}`);
          (u.pr ? out.updated : out.opened).push({ id: u.id, number: u.pr });
          continue;
        }
        if (u.pr) await dismissApprovals(u);
        await push(u);
        const pull = u.pr ? await gh.updatePull(u.pr, pr) : await gh.createPull({ ...pr, head: u.branch, base: defaultBranch });
        const number = u.pr ?? pull.number;
        (u.pr ? out.updated : out.opened).push({ id: u.id, number });
        try {
          await gh.ensureLabel(prLabel);
          await gh.addLabels(number, [prLabel]);
        } catch (e) {
          log(`::warning::Couldn't label #${number}: ${e.message}`);
        }
        await handOver({ number, node_id: pull.node_id });
        await supersede(u, `#${number} updates \`${u.name}\` to ${u.to}, which passed.`);
      } else {
        const issue = { title: issueTitle(u), body: issueBody({ update: u, result, runUrl }), labels: [flagLabel] };
        if (dryRun) {
          say(`Would open an issue: ${issue.title}\n\n${issue.body}`);
          out.flagged.push({ id: u.id, number: null });
          continue;
        }
        await gh.ensureLabel(flagLabel);
        const { number } = await gh.createIssue(issue);
        out.flagged.push({ id: u.id, number });
        await supersede(u, `#${number} is about a newer update of \`${u.name}\`, to ${u.to}.`);
        if (u.pr) await gh.comment(u.pr, `A newer update of \`${u.name}\`, to ${u.to}, was flagged in #${number}. This pull request is still for the version it names.`);
      }
    } catch (e) {
      log(`::error::${u.name}: ${e.message}`);
      out.failed.push({ id: u.id, error: e.message });
    }
  }
  return out;
}
