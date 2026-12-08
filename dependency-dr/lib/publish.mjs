// Publishes the verdicts: a branch and a pull request for an update that
// passed, an issue for one that was flagged. It has the token that can
// write and no Claude credential, and it takes nothing on trust from the
// review job but the review itself: the verdict is worked out again
// here, and the result has to be for the plan's own digest.

import { parseMarker } from "./marker.mjs";
import { commitMessage, issueBody, issueTitle, prBody, title } from "./report.mjs";
import { verdict } from "./verdict.mjs";

const rooted = (directory, files) => Object.fromEntries(Object.entries(files).map(([path, content]) => [directory === "." ? path : `${directory}/${path}`, content]));

export async function runPublish({ gh, plan, results, dryRun, defaultBranch, prLabel, flagLabel, runUrl, log = console.log }) {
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
          say(`Would ${u.pr ? `update #${u.pr}` : "open a pull request"}: ${pr.title}\n\n${pr.body}`);
          (u.pr ? out.updated : out.opened).push({ id: u.id, number: u.pr });
          continue;
        }
        await push(u);
        let number = u.pr;
        if (number) await gh.updatePull(number, pr);
        else number = (await gh.createPull({ ...pr, head: u.branch, base: defaultBranch })).number;
        (u.pr ? out.updated : out.opened).push({ id: u.id, number });
        try {
          await gh.ensureLabel(prLabel);
          await gh.addLabels(number, [prLabel]);
        } catch (e) {
          log(`::warning::Couldn't label #${number}: ${e.message}`);
        }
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
