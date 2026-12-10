# dependency-dr

Dependabot, with someone reading the code first. It finds new versions of
a project's Mix or npm dependencies, downloads what the registry actually
published, and has Claude read the difference between the version in use
and the new one, for every package the update changes in the lockfile.
An update that passes gets a pull request with the official changelog and
the findings. One that doesn't gets an issue, and no pull request.

That order matters. A pull request that bumps a dependency makes CI
install it, so by the time anyone looks at a Dependabot PR the new code
has already run with CI's secrets. dependency-dr opens the pull request only
after the read.

It's a careful read and no guarantee. Claude can miss things, and a
package can hide them well. What it adds is that every update gets looked
at before it runs, which is more than a version bump gets today.

## Use

```yaml
# .github/workflows/dependency-dr.yml
name: Dependency Dr

on:
  schedule:
    - cron: "23 8 * * 1-5"
  workflow_dispatch:

permissions: {}

jobs:
  mix:
    # One run at a time, so two don't open the same pull request.
    concurrency:
      group: dependency-dr-mix
    uses: ntodd/github-actions/.github/workflows/dependency-dr.yml@main
    permissions:
      contents: write
      pull-requests: write
      issues: write
    with:
      ecosystem: mix
      app-id: ${{ vars.AGENT_APP_ID }}
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}

  npm:
    concurrency:
      group: dependency-dr-npm
    uses: ntodd/github-actions/.github/workflows/dependency-dr.yml@main
    permissions:
      contents: write
      pull-requests: write
      issues: write
    with:
      ecosystem: npm
      working-directory: assets
      app-id: ${{ vars.AGENT_APP_ID }}
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      APP_PRIVATE_KEY: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
```

One job per ecosystem and directory. The caller uses dependency-dr's `main`, so
changes here apply everywhere without a repin. Pin a commit SHA instead to
hold a repo back.

`CLAUDE_CODE_OAUTH_TOKEN` comes from `claude setup-token`. An
`ANTHROPIC_API_KEY` secret works instead. Without either, a run with
updates to vet fails.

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

**Who opens the pull requests.** With `app-id` and `APP_PRIVATE_KEY`, a
GitHub App does, and its pull requests start CI like anyone's. The App
from [agent-ready](../agent-ready) works as it is: it can write contents,
pull requests and issues, and its sweep leaves dependency-dr's pull requests
alone since they close no issue. It needs one more permission, *Members:
Read-only*, only if `reviewers` names a team. Without an App, the job's own token opens
them. GitHub starts no workflows for that token's pull requests, so CI
won't run until you close and reopen one, and the repo needs *Allow GitHub
Actions to create and approve pull requests* turned on.

Once dependency-dr covers a repo, turn Dependabot's version updates off there,
or the two will race.

## What it checks

For each outdated direct dependency, dependency-dr works out the update the way
Dependabot would: the new lockfile, and the requirement in `mix.exs` or
`package.json` when the new version is outside it. Then it looks at
everything the lockfile change brings in, the dependency and whatever
comes with it.

**The release, from the registry's records.** No code is read for these.

| | |
|---|---|
| The tarball's checksum | The bytes the registry serves have to hash to what the lockfile names, for the old version and the new one. A mismatch flags the update and nothing is unpacked. |
| An install script that appeared | npm's `preinstall`, `install` and `postinstall`. One the last version didn't have flags the update. |
| Provenance that went away | The last version had a provenance attestation or came from CI through a trusted publisher, and this one didn't. That's what a stolen token looks like. Flags the update. |
| A different publisher | Noted in the report. |
| A package new to the lockfile | Noted, and read whole. |
| How old the release is | Nothing younger than `min-age-days` (3) is proposed, in the dependency or anything it pulls in. Most bad releases are pulled within days. |

**The code, by Claude.** For each package it gets the old and new trees
unpacked side by side, the list of files that differ and the diff. It
looks for what a supply-chain attack needs: code that runs on install or
at compile time, network calls and new hosts, reads of credentials and
environment variables, writes outside the package, obfuscation, minified
or binary files that changed without their source, behavior that depends
on the host or the date, and changes the changelog doesn't account for.
[`prompts/system.md`](prompts/system.md) has the whole brief.

It also reads the repo to see how the dependency is used and says whether
the update needs code changes. That part never holds an update back. It
goes in the pull request.

## What it opens

**A pull request** when Claude passes the update and nothing above flags
it. One per dependency, on `dependency-dr/<ecosystem>/<name>`, labeled
`dependencies`:

- the packages that change, with versions, release dates and publishers
- the vetting: Claude's summary, what the registry's records showed, its
  notes, and the changed files it did not read (binaries, minified code)
- what Claude opened: for each package, how many of its changed files
  were read in full, partly or not at all. This is counted from the files
  the run read, not taken from Claude's answer
- compatibility with the repo's code
- the changelog for each package, cut from the package's own `CHANGELOG`
  between the two versions, or else from its GitHub releases

**An issue** labeled `dependency-dr` when the update is flagged, with the
findings by file and line. No branch is pushed, so nothing installs it.

**Reviewers and auto-merge**, if you ask for them:

```yaml
    with:
      ecosystem: mix
      reviewers: my-org/senior-devs, alice
      auto-merge: squash
```

`reviewers` asks those people for a review of each new pull request. A
login is a user and `org/team` is a team in the repo's organization.
`auto-merge` turns auto-merge on with that method, so the pull request
merges by itself once the base branch's rules are met. Issues get neither.

- **A team needs the App.** Set `app-id`, and give the App the
  organization permission *Members: Read-only*. Without it GitHub won't
  let the App see the team. The job's own token can't see an
  organization's teams at all, so it can only ask users.
- **The repo has to allow auto-merge** (Settings → General). GitHub also
  refuses it for a pull request with nothing left to wait for, so a base
  branch with no required review or check gets no auto-merge.
- **Auto-merge waits for what the rules require and nothing more.** If
  they require checks and no review, an update merges on Claude's pass
  alone.
- **A request or auto-merge that fails is a warning** in the publish
  job's log. The pull request is still opened.
- **Without the App, the merge starts no workflows.** A merge that
  auto-merge makes for the job's token doesn't trigger `push` workflows
  on the base branch, like anything else that token does.

After that:

- **A newer version comes out:** the open pull request is updated in
  place after a fresh review. Its approvals are dismissed before the new
  version is pushed, since they were given to other code and GitHub only
  drops them on a push if the repo is set to. Then the reviewers are
  asked again and auto-merge is turned on again. If an approval can't be
  dismissed, the new version isn't pushed and the run fails.
- **The base moves and the pull request conflicts:** the next run puts
  its branch back on top. The changes are the same ones that were
  reviewed, so there's no new review, and approvals and auto-merge stay
  as they are.
- **You close the pull request:** that version is skipped. The next one
  gets a new pull request.
- **An update was flagged:** its issue, open or closed, keeps that exact
  update from coming back. A later release is reviewed on its own, and
  the older issue is closed when it has a verdict.
- **You never want it:** add the package to `ignore`. `phoenix` skips
  the dependency, and `tailwindcss@4` skips its 4.x versions while 3.x
  updates keep coming.

Every pull request and issue ends with a hidden marker holding a digest
of the lockfile changes that were reviewed. That's how a run knows what
it has already looked at.

## Inputs

| Input | Default | |
|---|---|---|
| `ecosystem` | required | `mix` or `npm`. |
| `working-directory` | `.` | Where `mix.lock`, or `package.json` and `package-lock.json`, are. |
| `runs-on` | `crew-s` | The runner label for every job. |
| `ignore` | | Dependencies to leave alone: `name`, `name@4`, `name@4.1`. |
| `min-age-days` | `3` | How old a release has to be. `0` turns the wait off. |
| `max-open-prs` | `5` | The most dependency-dr pull requests open at once, for this ecosystem and directory. A run reviews only as many new updates as there's room for. |
| `label` | `dependencies` | On the pull requests. |
| `flag-label` | `dependency-dr` | On the issues. |
| `reviewers` | | Who to ask for a review of each pull request, comma or space separated: `alice`, `my-org/team`. A team needs `app-id` and an App with *Members: Read-only*. |
| `auto-merge` | | `merge`, `squash` or `rebase` turns on auto-merge with that method. Empty leaves it off. |
| `model` | `opus` | Empty uses Claude Code's default. |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `claude-version` | `stable` | The Claude Code version to install, 2.1.257 or newer. |
| `anthropic-base-url` | | An Anthropic-compatible proxy for Claude Code to call, with the proxy's key as `ANTHROPIC_API_KEY`. Empty calls Anthropic. |
| `anthropic-opus-model`, `anthropic-sonnet-model`, `anthropic-haiku-model` | | What the proxy calls each model, like `claude-opus`. Claude Code sends that name where it would send Anthropic's model id. |
| `max-budget-usd` | `10` | For the vetting of one update, by Claude Code's own estimate. |
| `max-turns` | `150` | |
| `timeout-minutes` | `30` | For each review job. |
| `elixir-version`, `otp-version` | from `mise.toml` or `.tool-versions` | For `mix`. Looked for in the project's directory, then the repo root. |
| `node-version` | `24` | The Node whose npm writes `package-lock.json`. |
| `setup` | | Bash run in the project's directory before mix or npm resolves. |
| `dry-run` | `auto` | `auto` writes only on the default branch, and anywhere else vets the updates and puts what it would open in the job summary. Also `always` or `never`. |
| `app-id` | | The GitHub App that opens the pull requests and issues. |
| `id` | from the ecosystem and directory | Names the artifacts. Set it if one workflow makes the same call twice. |

Outputs: `update-count`, `opened-count` and `flagged-count`.

## Secrets

| Secret | |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | Required. |
| `APP_PRIVATE_KEY` | With `app-id`. |
| `SETUP_SECRETS` | `NAME=value` lines, set as environment variables for `setup` and nothing after it. They're masked in the log. |

A project with a private Hex repo needs `setup` for mix to resolve at
all:

```yaml
    with:
      ecosystem: mix
      setup: |
        mix hex.repo add oban https://repo.oban.pro \
          --fetch-public-key SHA256:4/OSKi0NRF91QVVXlGAhb/BIMLnK8NHcx/EWs+aIWPc \
          --auth-key "$OBAN_AUTH_KEY"
    secrets:
      SETUP_SECRETS: |
        OBAN_AUTH_KEY=${{ secrets.OBAN_AUTH_KEY }}
```

## Jobs

```
resolve ─▶ triage ─▶ review × updates ─▶ publish
```

Each job has only what it needs, and the one that can write never touches
a package.

- **resolve** (`resolve/`) lists the direct dependencies, asks the
  registry for newer releases and picks a target for each: the newest
  stable one that's old enough and not ignored. Then it lets the package
  manager work out the lockfile, one update at a time from the same
  starting files. For Mix that's `mix deps.update` with the requirement
  pinned to the target. For npm it's
  `npm install name@version --package-lock-only --ignore-scripts`, which
  downloads no tarball and runs no script. If the newest version doesn't
  resolve, it tries the newest one the current requirement allows.

  `mix deps.update` keeps the lock line of a package the new version no
  longer requires, and `mix deps.unlock --check-unused` then fails in CI.
  Those lines are dropped here, worked out from the lock's own
  requirement lists (`lib/unused.mjs`). Mix isn't asked: without the
  project's dependencies fetched, `mix deps.unlock --unused` unlocks
  everything an unfetched package requires.

  Mix evaluates the `mix.exs` of every package it fetches, so a release
  nobody has read can run code in this job. That's why it has a
  read-only token, no Claude credential and no App key, and why nothing
  it writes is believed.
- **triage** (`triage/`) works each update out again from the checkout
  and resolve's new files. The update is whatever differs between the two
  lockfiles. The manifest may change that one requirement and nothing
  else. Every package has to come from hex.pm or registry.npmjs.org.
  A package may leave `mix.lock` only when the update orphaned it:
  something the update changed used to require it, no entry requires it
  now, no `mix.exs` names it, and hex.pm doesn't list it as a requirement
  of any version the update brings in. Nothing pins a dropped package, so
  a drop that isn't explained skips the update.
  Then it asks the registry about each package, applies `min-age-days`,
  and matches the update's digest against dependency-dr's pull requests and
  issues. Its artifact's name ends in a key made here, after the resolve
  job is gone, so nothing that ran there could have planted one.
- **review** (one job per update) downloads the tarballs itself, checks
  them against the lockfile, and unpacks them with its own tar reader:
  regular files only, no links, nothing outside the directory. Files
  Claude Code or git would load as config (`CLAUDE.md`, `AGENTS.md`,
  `.claude/`, `.mcp.json`, `.git/`) are renamed with a `.dependency-dr` suffix,
  so a package can't hand the reviewer instructions.

  Claude gets Read, Grep, Glob and subagents, and nothing else: no shell,
  no edits, no web, no skills, no MCP servers, hooks off, and no reads
  outside the unpacked packages and the repo. Nothing from a package is
  installed or run. Its answer is JSON checked against
  [`schema.json`](schema.json). The run is streamed, so every file Claude
  or a subagent reads is on record with the lines asked for.
  `lib/coverage.mjs` turns that into the count the report shows: a changed
  file is read in full when every line of it, or of its part of the diff,
  came back from a read. A search doesn't count. The job's summary lists
  every package the update moves, before Claude runs, and what it opened
  in each afterwards. The job's token is read-only and never
  reaches Claude's environment. An answer that contains the Claude
  credential isn't passed on.
- **publish** (`publish/`) has the token that can write and no Claude
  credential. It works the verdict out again: an update passes only if
  Claude said pass, none of its findings is malicious or suspicious, and
  no registry or tarball check blocks. The result has to carry the plan's
  digest. Commits are made through the API on top of the commit the run
  started from, so no git credential is ever on disk.

Text from packages and from Claude is cleaned before it's posted:
mentions go in backticks, `#123` doesn't link an issue, and nothing can
pass for dependency-dr's marker.

## Costs

A run boots two runners, plus one per update to vet and one to publish.
On Crew that's VM time and nothing else. Claude runs only for updates
that have no pull request or issue yet, at most `max-open-prs` a run, and
stops at `max-budget-usd` each. With an OAuth token the spend counts
against the subscription's limits instead of a bill.

The cost on each pull request, and the figure `max-budget-usd` stops at,
are Claude Code's own estimate from the tokens it used at Anthropic's
list prices. Behind a proxy that isn't what the proxy bills, so set the
proxy's own limits for that.

## Limits

- **It reads. It doesn't prove.** A pass says Claude found nothing in
  what it read. Each pull request shows how much that was, measured from
  the run, and the "Not read" list gives Claude's reasons for what it
  left. Opening a file isn't the same as understanding it, and a pass
  doesn't depend on the count: an update can pass with files unopened. Text in a package can try to talk the reviewer into a pass.
  The prompt treats that as an attack and the registry checks don't
  listen to it, but those checks only cover what the registry records.
- **Releases aren't compared with their source repos.** A tarball can
  hold code the repo's tag doesn't. Claude reads the tarball, which is
  what gets installed, but nothing checks it against the tag. npm's
  provenance is recorded as present or absent and its signature isn't
  verified here.
- **Direct dependencies only.** A package you don't depend on directly is
  reviewed when a direct dependency's update moves it, and otherwise
  stays where the lockfile has it.
- **A git dependency's requirements can't be read.** The lock doesn't
  record them. When an update orphans a package in a lock that has git
  entries, the package is dropped and the pull request warns that one of
  them might still need it. If one does, `mix deps.get` locks it again at
  the newest version, which `mix deps.get --check-locked` in CI catches.
- **Public registries only.** An update that brings in anything from a
  private Hex repo, another npm registry, git or a path is skipped, and
  the job summary says so.
- **npm with `package-lock.json` only**, lockfileVersion 2 or 3, and the
  root `package.json`. No workspaces, yarn, pnpm or bun. A version spec
  that isn't a plain version (`^1.2.3`, `~1.2.3`, `1.2.3`) is left alone.
- **Mix requirements** move only when they're a single `~>` or `==` in a
  `{:name, "..."}` tuple in one `mix.exs`. Anything else gets updates
  inside its range, and the summary says when a newer version is out of
  reach.
- **One update per dependency, no groups.** Two pull requests that touch
  the same lockfile lines will conflict after the first merges. The next
  run refreshes the second.
- **No security-advisory priority.** A vulnerable version is updated like
  any other, after `min-age-days`.
- **Mix's cooldown covers the dependency, not always what it pulls in.**
  Mix picks the newest allowed version of anything else that has to
  move. If one of those is too new, the whole update waits.
