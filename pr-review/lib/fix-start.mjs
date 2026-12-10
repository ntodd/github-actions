// Decides whether a labeled event gets a fix run, and gathers what was
// asked for. Like a review request, the label comes off first. The
// requests are read from the threads as GitHub has them now: the event
// only says which pull request.

import { requests } from "./actions.mjs";

const MAX_REQUESTS = 20;
const skip = (reason) => ({ run: false, reason });
const isBot = (login) => /\[bot\]$/.test(String(login ?? ""));

export async function runFixStart({ gh, repo, event, label, trustedUsers, hasToken, hasApp, log = console.log }) {
  if (event.action !== "labeled" || event.label?.name !== label) return skip(`not the ${label} label`);
  const number = event.pull_request?.number;
  if (event.pull_request?.head?.repo?.full_name !== repo) return skip("a fork's pull request");
  const sender = event.sender?.login;
  // A bot can be listed so its label asks for a review. It never asks
  // for fixes, and nothing it writes is an instruction.
  if (isBot(sender)) return skip(`${sender} is a bot`);
  if (trustedUsers.length && !trustedUsers.includes(sender)) return skip(`${sender} isn't a trusted user`);

  if (!(await gh.removeLabel(number, label))) return skip("the label was already gone");

  const fail = async (error) => {
    await gh.comment(number, error);
    return { run: false, reason: error, error };
  };
  if (!hasToken) return fail("Can't apply fixes: the caller passes no `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` secret.");
  if (!hasApp) return fail("Can't apply fixes: the caller passes no `app-id` input or no `APP_PRIVATE_KEY` secret. The fixes are committed as a GitHub App, so their commits start CI.");

  const pr = await gh.getPull(number);
  if (pr.state !== "open") return skip("the pull request isn't open");

  // With no list, the one person known to be allowed is whoever added the label.
  const trusted = new Set((trustedUsers.length ? trustedUsers : [sender]).filter((u) => !isBot(u)));
  const all = requests({ threads: await gh.reviewThreads(number), trusted });
  if (!all.length) {
    await gh.comment(number, `Nothing to do for \`${label}\`: no open finding has a ticked box or a reply starting with \`/fix\`, \`/plan\`, \`/draft\` or \`/file\` from a trusted user.`);
    return skip("nothing asked for");
  }
  if (all.length > MAX_REQUESTS) log(`Taking the first ${MAX_REQUESTS} of ${all.length} requests. Add the label again for the rest.`);

  return {
    run: true,
    context: {
      pr: {
        number,
        title: pr.title ?? "",
        author: pr.user?.login ?? "ghost",
        baseRef: pr.base.ref,
        baseSha: pr.base.sha,
        defaultBranch: pr.base.repo?.default_branch ?? "",
        headSha: pr.head.sha,
        headRef: pr.head.ref,
      },
      sender,
      requests: all.slice(0, MAX_REQUESTS),
    },
  };
}
