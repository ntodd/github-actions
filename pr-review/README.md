# pr-review

Add the `request-review` label to a pull request and Claude reviews it,
then takes the label off. Add the label again for another review. Nothing
runs without the label, so a pull request opened before it's ready costs
nothing.

The review comes back as one GitHub review from `github-actions[bot]`:
inline comments on the changed lines, and a summary with anything that
didn't fit on a changed line. It never approves or requests changes.

Two Claude runs make it. The **line review** reads the changes for bugs.
The **design pass** then asks whether the approach fits the codebase, and
each of its findings gets a thread of its own, labelled "Design".

With a GitHub App set up, each finding also offers actions: fix it, plan
it, draft it, file it. Pick some, add the `apply-fixes` label, and one
run carries them out. See [Fixing what it found](#fixing-what-it-found).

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
- **The design pass** runs on the first review. On a later request it runs
  again only when at least `design-rereview-lines` lines (300, added plus
  removed) changed since the last review, and then only over those
  changes. Under that, a later request raises no new design findings and
  only checks where the open design threads stand.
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

## Fixing what it found

A review's findings come with things to do about them:

- **A suggestion.** A line finding whose whole fix is replacing the lines
  it's on carries a GitHub suggestion block. "Commit suggestion" and "Add
  suggestion to batch" work on it as they do on anyone's, with no run.
- **Fix this**, on every other line finding. Claude makes the fix and it's
  pushed to the pull request's branch.
- **Plan it**, **Draft it** and **File it**, on design findings. A plan is
  a reply in the thread. A draft is a pull request into yours. Filing
  opens an issue and closes the thread.

The suggestion blocks are always there. The rest needs a GitHub App
(`app-id` and the `APP_PRIVATE_KEY` secret), and the checkboxes only show
with one.

To ask for an action, either:

- **Tick its box** at the end of the finding. Anyone with write access can
  tick a box in the bot's comment.
- **Reply in the thread** starting with `/fix`, `/plan`, `/draft` or
  `/file`. The rest of the reply is the clarification: `/fix use the
  existing guard clause`. Any of the four works on any finding, whichever
  boxes it shows.

Then add the `apply-fixes` label. Nothing happens on a tick or a reply
alone, so you can pick several and run them together. The run takes the
label off and works through every open thread of the bot's that has a
ticked box or an unanswered command:

| | What happens | The thread |
|---|---|---|
| **Fix this** | Claude edits a checkout of the head. Every fix in the run goes into one commit, pushed to the branch by the App, so CI runs on it. | Gets the commit and is resolved. |
| **Plan it** | Claude replies with the steps, the files and the open questions. Nothing is edited. | Stays open. |
| **Draft it** | Like a fix, onto a new branch, `pr-review/draft-<finding id>`, with a pull request into the pull request's branch for its author to merge or close. | Gets the pull request's link and stays open. |
| **File it** | Opens an issue from the finding, with a link back. No Claude run. | Gets the issue's link and is resolved. |

A finding Claude couldn't fix gets a reply saying why and stays open. So
does every fix in a run whose commit couldn't be made. Once a request is
answered its box is cleared, so asking again means ticking or replying
again.

### The caller

`on:` stays as it is, since the fix label is a `labeled` event too. The
job's `if:` has to let it through, and the App goes in:

```yaml
jobs:
  review:
    if: >-
      contains(fromJSON('["request-review", "apply-fixes"]'), github.event.label.name) &&
      contains(fromJSON('["ntodd"]'), github.event.sender.login) &&
      github.event.pull_request.head.repo.full_name == github.repository
    concurrency:
      group: pr-review-${{ github.event.pull_request.number }}
    uses: ntodd/github-actions/.github/workflows/pr-review.yml@main
    permissions:
      contents: read
      pull-requests: write
    with:
      trusted-users: ntodd
      app-id: ${{ vars.AGENT_APP_ID }}
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
```

```sh
gh label create apply-fixes -R owner/repo --color 1d76db --description "Carry out the actions picked on the review's findings"
```

The job's permissions don't change. The App needs *Contents* and *Pull
requests* read and write, and *Issues* read and write for File it. The
App from [agent-ready](../agent-ready) works as it is.

With `rereview-after-fix: true`, the run asks for a review once its fix
commit is pushed, by adding the review label as the App. A label the
workflow's own token adds starts nothing, which is why it's the App's.
The new run's sender is then the App's bot, so add its login to both
lists for the review to start:

```yaml
      contains(fromJSON('["ntodd", "my-app[bot]"]'), github.event.sender.login) &&
    # ...
      trusted-users: ntodd, my-app[bot]
```

A bot in `trusted-users` can ask for a review and nothing more. It can't
ask for fixes, and nothing it writes is an instruction.

### Who gets to say what

The run reads the threads from GitHub's API when it starts. The event
that started it only says which pull request.

- **A request counts** when it's from a trusted user: a command reply by
  its author, a ticked box by the comment's last editor. With
  `trusted-users` empty, the only trusted user is whoever added the label.
- **Replies from trusted users** in a thread are instructions for that
  finding, and only that one.
- **Everything else is data** to Claude: the finding's own text, other
  people's replies, and the pull request's code, title and commits.

### What a fix can't do

- **Run anything.** Claude has Read, Grep, Glob, Edit and Write on the
  checkout: no shell, no web and no GitHub token. It can't run the tests
  or the formatter. CI on the pushed commit is the check.
- **Touch `.github/` or agent config** (`CLAUDE.md`, `AGENTS.md`,
  `REVIEW.md`, `.claude/`, `.mcp.json`), or add a symlink or a submodule.
  A patch that does is refused whole. No suggestion or Fix this is
  offered on those files either.
- **Land on a branch that moved.** The commit's parent is the head the
  run started on and the push is never forced, so if someone pushed in
  the meantime GitHub refuses it. The threads say so, and adding the
  label again fixes it on the new head.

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

The design pass gets the same layers under a prompt of its own
([`prompts/design-system.md`](prompts/design-system.md)), and the repo's
`REVIEW.md` is its rubric. It's told to follow the section headed "How to
review here", so that's where to say how the codebase does things: which
module owns what, which pattern new code should copy.

A `REVIEW.md` is plain markdown. For example:

```markdown
- Skip formatting and style. `mix format` and Credo cover them.
- A bug fix needs a test that fails without it. Flag one that has none.
- In tests, flag `async: true` on a test that touches global state.
- Ignore everything under `priv/static/`.

## How to review here

- Queries live in context modules. A LiveView that calls `Repo` is a finding.
- Background work goes through Oban, like `MyApp.Workers.Sync`.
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
| `max-turns` | `80` | For the line review and the design pass, each. |
| `design-model` | `model` | The design pass's model. |
| `design-effort` | `effort` | The design pass's effort. |
| `design-max-budget-usd` | `10` | Claude Code stops a design pass that would spend more. Apart from `max-budget-usd`. |
| `design-rereview-lines` | `300` | A later request runs the design pass again when at least this many lines changed since the last review. `0` runs it on every request. |
| `max-nits` | `5` | The most nits one review posts. |
| `max-findings` | `15` | The most findings one review posts, nits included. |
| `timeout-minutes` | `45` | For the review job. With a design pass to come, the line review gets 60% of it and the design pass what's left. |
| `fix-label` | `apply-fixes` | The label that asks for the actions picked on the findings. |
| `rereview-after-fix` | `false` | Asks for a review once a fix commit is pushed, by adding `label` as the App. |
| `app-id` | | The GitHub App that commits the fixes. With `APP_PRIVATE_KEY`, it turns the fix flow on. |
| `claude-config` | `ntodd/dotfiles` | The repo with your Claude Code config. Empty uses none. |
| `claude-config-path` | `claude` | Its directory in that repo. |
| `claude-config-ref` | `main` | |
| `skills` | `code-review` | Skills to copy from the config. |

## Secrets

| Secret | |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | Required. |
| `APP_PRIVATE_KEY` | With `app-id`, for the fix flow. |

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

### Design findings

The design pass asks four things: is this the simplest fit for the
problem, does the codebase already have it, how does the closest sibling
feature do it, and what does it cost under real load. It reads past the
diff to answer them: callers, the modules the change touches, and their
siblings.

Each finding is a thread of its own, never only a paragraph in the
review's body, so it can be answered and resolved:

```markdown
**Design:** A second retry loop

`fetch_all/1` hand-rolls backoff with its own sleep and attempt count.

**Precedent:** `lib/http/backoff.ex`. `Backoff.run/2` already does this, with jitter.

**Instead:** `Backoff.run(fn -> fetch(url) end, max: 3)`

**Size of the change:** small.
```

- **Evidence is required, and code checks it.** A finding has a `cost`,
  with a sentence naming it, or a `precedent`, with the path of the
  existing pattern. One with neither is dropped. So is one whose precedent
  path isn't a tracked file or directory on the head commit.
- **Where it goes.** On the changed line that best shows the problem.
  When no changed line fits, on the file. GitHub's review endpoint can't
  carry a comment on a file, so those are posted one by one after the
  review. A finding on a file the pull request doesn't change has no
  thread to go in and is dropped.
- **No repeats.** The design pass runs after the line review and is told
  what that found. Code also drops a design finding that sits on the same
  lines as a line finding with much the same title, and one that already
  has a thread.
- **At most five**, important ones first. `Design (nit)` marks the rest.
- **Later requests.** Each open design thread gets a status: fixed, by
  the code as it is now, accepted, when a reply gives a reason that holds,
  or still open. Fixed and accepted threads get a reply saying so and
  aren't checked again. An open one gets a reply only when someone is
  waiting for an answer. Threads you resolve are left alone. Nothing here
  resolves a thread for you.
- **If the design pass fails**, the line review is still posted, with a
  line saying so, and the next review runs the design pass again.

Each design comment ends with a hidden marker,
`<!-- pr-review design id=d-… -->`. The id comes from the finding's file
and title, so it's the same however the rest is worded. It's there for
later tooling to find a finding by, and its format won't change.

Mentions outside code go in backticks, so a review that talks about
`@spec` pings nobody. A suggestion block is only ever built from a
finding's `suggestion` field, for the lines its comment is on. One
written into a finding's text becomes a plain code block.

## Jobs

```
start ─▶ review ─▶ post
```

- **start** (`start/`) checks the event, the sender and that the branch
  isn't a fork's, takes the label off, rereads the pull request, applies
  the size limit, and works out where to review from. It gathers the
  earlier inline findings and their replies into `context.json`. Its token
  can write pull requests. It has no Claude credential. It also gathers
  the open design threads, and asks GitHub's GraphQL API which threads
  are resolved, since REST doesn't say.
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

  The design pass is a second run in the same job, under the same limits,
  with its own prompt and [`design-schema.json`](design-schema.json). Its
  findings are checked here, where the head commit's file list is, before
  the post job sees them.
- **post** (`post/`) posts the review with `pull-requests: write` and no
  Claude credential, or a note that the review failed. Then it posts the
  design findings that go on a file, and the replies in the design
  threads. One of those failing is a warning in the log, since the review
  is already up.

A fix run has jobs of its own after `start`:

```
start ─▶ fix ─▶ apply
```

- **start** checks the fix label the way it checks the review label,
  takes it off, and reads every review thread over GraphQL: REST doesn't
  say which threads are resolved or who last edited a comment. It writes
  the requests to `requests.json`.
- **fix** (`fix/`) is the review job with edit tools. It deletes the same
  agent config, then moves the checkout's `.git` out of Claude's reach.
  Claude runs once for all the fixes, once for each draft and once for
  all the plans, under `--permission-mode acceptEdits`, which lets Edit
  and Write reach the checkout and nothing else on the VM. Each editing
  run's changes become a patch against the head, and the checkout is put
  back before the next. The job has the Claude credential and a read-only
  token Claude never sees. It writes nothing to GitHub. It's skipped when
  only File it was asked for.
- **apply** (`apply/`) has the workflow's token and the App's key, and no
  Claude credential. It applies each patch to a clean checkout of the
  head, reads what changed from git's index, and refuses the patch if it
  shouldn't be committed. The commit, the draft branch and its pull
  request, the issue and the resolved thread are the App's. The replies
  are `github-actions[bot]`'s, like the findings. It runs even when the
  fix job failed, so every request gets an answer.

## Costs

A review boots three runners. On Crew that's VM time and nothing else.
Claude runs only in the review job, only when the label was added. The
line review stops at `max-budget-usd` and the design pass at
`design-max-budget-usd`, so a first review can spend both. With an OAuth
token the spend counts against the subscription's limits instead of a
bill.

The cost in the job summary, and the figure `max-budget-usd` stops at, are
Claude Code's own estimate from the tokens it used at Anthropic's list
prices. Behind a proxy that isn't what the proxy bills, so set the proxy's
own limits for that.

A fix run boots three runners too. Each of its Claude runs (the fixes,
each draft, the plans) stops at `max-budget-usd` and uses `model` and
`effort`.

## Limits

- A later request's "what changed since" is `git diff <last> <head>` over
  the pull request's files. After merging the base branch into the pull
  request, it can include the base branch's changes to those files.
  Claude is told to skip them, and inline comments only land on the pull
  request's own changed lines.
- It doesn't resolve its old threads when they're fixed. Replies on them
  are passed to the next review.
- A design pass that fails can't be retried on the same commit: a request
  with nothing new gets "Nothing new to review". It runs with the next
  review after a push.
- A pull request first reviewed before the design pass existed gets a
  design pass over the whole pull request at its next review.
- On a re-review past `design-rereview-lines`, new design threads only go
  on files that changed since the last review.
- A fix is one Claude could check by reading. It has no shell, so
  anything that needs the tests run to know it's right is left with a
  reply saying so.
- A run's fixes share one commit and one patch. If the patch is refused,
  or the branch moved, none of them land.
- Only findings with a thread can be acted on. One in the review's body,
  off the changed lines or pre-existing, has no box and no thread to
  reply in.
- A ticked box is credited to the comment's last editor. If someone
  untrusted edits the comment after you tick, the tick doesn't count.
- At most twenty requests a run. Add the label again for the rest.
- A fork's pull request is never reviewed. Its run gets a read-only token
  and no secrets.
