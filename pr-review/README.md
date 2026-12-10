# pr-review

Add the `request-review` label to a pull request and Claude reviews it,
then takes the label off. Add the label again for another review. Nothing
runs without the label, so a pull request opened before it's ready costs
nothing.

The review comes back as one GitHub review from `github-actions[bot]`:
inline comments on the changed lines, and a summary with anything that
didn't fit on a changed line. It never approves or requests changes.

## Use

```yaml
# .github/workflows/pr-review.yml
name: PR review

on:
  pull_request:
    types: [labeled]

permissions: {}

jobs:
  review:
    # Keeps other labels, other people and forks from booting a runner,
    # or from taking a trusted request's place in the queue.
    if: >-
      github.event.label.name == 'request-review' &&
      contains(fromJSON('["ntodd"]'), github.event.sender.login) &&
      github.event.pull_request.head.repo.full_name == github.repository
    # One review at a time per pull request. A request made during a
    # review waits for it instead of cancelling it.
    concurrency:
      group: pr-review-${{ github.event.pull_request.number }}
    uses: ntodd/github-actions/.github/workflows/pr-review.yml@main
    permissions:
      contents: read
      pull-requests: write
    with:
      trusted-users: ntodd
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Then, once per repo:

```sh
gh label create request-review -R owner/repo --color 0e8a16 --description "Ask Claude for a review"
gh secret set CLAUDE_CODE_OAUTH_TOKEN -R owner/repo   # from `claude setup-token`
```

An `ANTHROPIC_API_KEY` secret works instead of the OAuth token. Without
either, a request gets a comment saying so and the run fails.

To send Claude Code through an Anthropic-compatible proxy such as LiteLLM,
set `anthropic-base-url` to the proxy's URL and pass the proxy's virtual
key as the `ANTHROPIC_API_KEY` secret. Only the step that runs Claude gets
the URL.

Claude Code turns `opus`, `sonnet` and `haiku` into Anthropic's model ids,
and a proxy that routes only its own names rejects those. Set
`anthropic-opus-model`, `anthropic-sonnet-model` and
`anthropic-haiku-model` to the proxy's names. Set all three, because
subagents ask for a model of their own (Explore asks for haiku). Only the
aliases are mapped: a full model id in `model` is sent as it is.

The caller uses pr-review's `main`, so changes here apply everywhere
without a repin. Pin a commit SHA instead to hold a repo back. Pin one
too in a repo where someone who can push tags shouldn't be able to
change the reviewer: a tag named `main` would win over the branch.

## Asking for a review

- **First request:** reviews the whole pull request. Drafts too, since you
  asked.
- **Later requests:** review what changed since the last reviewed commit,
  with the earlier findings and their replies in view, so it doesn't repeat
  itself. If the branch was rebased past that commit, it reviews the whole
  pull request again.
- **Nothing new:** a request on the commit that was last reviewed gets
  "Nothing new to review" and no Claude run.
- **Too big:** a pull request changing more than `max-changed-lines`
  lines (2,000, added plus removed) gets a note instead of a review.
- **During a review:** the request waits for the running review, then
  reviews what's new since it.
- **Label taken off before the run starts:** nothing runs.
- **Rerunning the workflow** does nothing either. Add the label again.
- **Failed:** the pull request gets a note with a link to the run. Add the
  label again to retry.

Each review's body ends with a hidden marker holding the commit it
reviewed. That's how the next request knows where to start.

## Steering the review

Claude gets its instructions in layers, each one optional, later ones
winning where they conflict:

1. **pr-review's own prompt** ([`prompts/system.md`](prompts/system.md)):
   what to look for, severities, the output format. The same everywhere.
2. **`REVIEW.md` in your config repo** (`claude-config`, `ntodd/dotfiles`
   by default, under `claude/`): your review rules for every repo.
3. **`REVIEW.md` at the repo's root**, as the default branch has it:
   rules for that repo.

Claude also gets your `CLAUDE.md` and the skills in `skills` (by default
your `code-review` skill) from the config repo, and the repo's own
`CLAUDE.md` from the default branch. With `code-review` there, the review
works the way yours does locally: parallel reviewers, then a check of
each finding before it's reported. pr-review's prompt replaces only the
skill's output section.

A `REVIEW.md` is plain markdown. For example:

```markdown
- Skip formatting and style. `mix format` and Credo cover them.
- A bug fix needs a test that fails without it. Flag one that has none.
- In tests, flag `async: true` on a test that touches global state.
- Ignore everything under `priv/static/`.
```

The repo's files come from the default branch, never the pull request or
the base branch it picked, so a pull request can't choose the rules it's
reviewed under. If the default branch can't be read, the repo's rules are
left out. The config
repo is public if `ntodd/dotfiles` is, and so is its `REVIEW.md`.

## Inputs

| Input | Default | |
|---|---|---|
| `label` | `request-review` | The label that asks for a review. |
| `trusted-users` | | Logins whose label counts. Empty lets anyone who can add labels ask (triage access or more). |
| `runs-on` | `crew-s` | The runner label for every job. |
| `model` | Claude Code's default | |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `claude-version` | `stable` | The Claude Code version to install, 2.1.257 or newer. |
| `max-changed-lines` | `2000` | Bigger pull requests get a note instead of a review. `0` turns it off. |
| `anthropic-base-url` | | An Anthropic-compatible proxy for Claude Code to call, with the proxy's key as `ANTHROPIC_API_KEY`. Empty calls Anthropic. |
| `anthropic-opus-model`, `anthropic-sonnet-model`, `anthropic-haiku-model` | | What the proxy calls each model, like `claude-opus`. Claude Code sends that name where it would send Anthropic's model id. |
| `max-budget-usd` | `10` | Claude Code stops a review that would spend more, by its own estimate. |
| `max-turns` | `80` | |
| `max-nits` | `5` | The most nits one review posts. |
| `max-findings` | `15` | The most findings one review posts, nits included. |
| `timeout-minutes` | `30` | For the review job. |
| `claude-config` | `ntodd/dotfiles` | The repo with your Claude Code config. Empty uses none. |
| `claude-config-path` | `claude` | Its directory in that repo. |
| `claude-config-ref` | `main` | |
| `skills` | `code-review` | Skills to copy from the config. |

## Secrets

| Secret | |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | Required. |

## What it posts

Findings come in three severities:

- **Important:** should be fixed before merging.
- **Nit:** minor. At most `max-nits` per review.
- **Pre-existing:** a real problem the pull request didn't introduce.
  Always in the body, never inline.

A finding on a changed line becomes an inline comment. Anything else goes
in the review's body with its file and line. If GitHub refuses an inline
comment, which fails the whole review, the review is posted again with
every finding in the body.

Mentions outside code go in backticks, so a review that talks about
`@spec` pings nobody. Suggestion blocks become plain code blocks, so
nothing in a review can be committed with one click.

## Jobs

```
start ─▶ review ─▶ post
```

- **start** (`start/`) checks the event, the sender and that the branch
  isn't a fork's, takes the label off, rereads the pull request, applies
  the size limit, and works out where to review from. It gathers the
  earlier inline findings and their replies into `context.json`. Its token
  can write pull requests. It has no Claude credential.
- **review** (`review/`) checks out the tools and the config first and
  moves them out of the workspace, then checks out the head commit and
  deletes every `CLAUDE.md`, `AGENTS.md`, `REVIEW.md`, `.claude/` and
  `.mcp.json` in it. Under `claude -p`, Claude Code uses a checkout's
  hooks and MCP servers without asking, so a pull request could otherwise
  run code before the review starts. The default branch's `CLAUDE.md` and
  `REVIEW.md` go into the system prompt as text instead.

  Claude gets Read, Grep, Glob, subagents and skills, and nothing else: no
  shell, no edits, no web, no MCP servers, hooks off, and no reads outside
  the checkout and a directory holding the diffs and the commit list. Its
  answer is JSON checked against [`schema.json`](schema.json). The job's
  token is read-only and never reaches Claude's environment. The checkout
  keeps no credentials, and its `.git` is deleted once the diffs are
  written, so nothing can check the pull request's agent config out
  again. Git refuses any bare repository the pull request might plant
  (`safe.bareRepository=explicit`, git 2.38 or newer). An answer that contains the Claude credential isn't passed on.
- **post** (`post/`) posts the review with `pull-requests: write` and no
  Claude credential, or a note that the review failed.

## Costs

A review boots three runners. On Crew that's VM time and nothing else.
Claude runs only in the review job, only when the label was added, and
stops at `max-budget-usd`. With an OAuth token the spend counts against
the subscription's limits instead of a bill.

The cost in the job summary, and the figure `max-budget-usd` stops at, are
Claude Code's own estimate from the tokens it used at Anthropic's list
prices. Behind a proxy that isn't what the proxy bills, so set the proxy's
own limits for that.

## Limits

- A later request's "what changed since" is `git diff <last> <head>` over
  the pull request's files. After merging the base branch into the pull
  request, it can include the base branch's changes to those files.
  Claude is told to skip them, and inline comments only land on the pull
  request's own changed lines.
- It doesn't resolve its old threads when they're fixed. Replies on them
  are passed to the next review.
- A fork's pull request is never reviewed. Its run gets a read-only token
  and no secrets.
