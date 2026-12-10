# flake-hunt

Runs a Mix project's test suite many times, with ExUnit's random seed,
across several runners. Any test that fails some runs and passes the rest
gets a GitHub issue with its failure rate, the failing seeds, the distinct
failure messages and the commands to reproduce it. If a Claude token is
set, Claude reads the code, tries to reproduce the failure, and adds a
diagnosis with a suggested fix.

The project needs no changes. The formatter that records results is loaded
from outside it (`elixir -r flake_formatter.exs -S mix test ...`). It needs
Elixir 1.18 or newer.

## Use

```yaml
# .github/workflows/flake-hunt.yml
name: Flake hunt

on:
  schedule:
    - cron: "17 7 * * *"
  workflow_dispatch:
  # A change to this file gets a short dry run on its pull request.
  pull_request:
    paths: [.github/workflows/flake-hunt.yml]

permissions: {}

jobs:
  hunt:
    uses: ntodd/github-actions/.github/workflows/flake-hunt.yml@main
    permissions:
      contents: read
      issues: write
      actions: write
    with:
      runs-per-shard: ${{ github.event_name == 'pull_request' && 2 || 25 }}
      # Optional: start agent-ready on the new flakes, one run per likely
      # cause, so an agent opens the fix as a PR.
      agent-workflow: agent-ready.yml
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

The caller uses flake-hunt's `main`, so changes here apply everywhere
without a repin. Pin a commit SHA instead to hold a repo back.

`actions: write` is for `agent-workflow`. The report job asks for it
either way, so a caller that doesn't grant it fails to start.

For a monorepo, add one job per Mix project with `working-directory` set.

To get diagnoses, make a token with `claude setup-token` and store it in each
repo: `gh secret set CLAUDE_CODE_OAUTH_TOKEN -R owner/repo`. An
`ANTHROPIC_API_KEY` secret works too. Without either, issues go out
without a diagnosis.

To send Claude Code through an Anthropic-compatible proxy such as LiteLLM,
set `anthropic-base-url` to the proxy's URL and pass the proxy's virtual
key as the `ANTHROPIC_API_KEY` secret. Only the step that runs Claude gets
the URL.

Claude Code turns `opus`, `sonnet` and `haiku` into Anthropic's model ids,
and a proxy that routes only its own names rejects those. Set
`anthropic-opus-model`, `anthropic-sonnet-model` and
`anthropic-haiku-model` to the proxy's names. Set all three, because
subagents ask for a model of their own (Explore asks for haiku). Only the
aliases are mapped: a full model id in `claude-model` is sent as it is.

## Inputs

| Input | Default | |
|---|---|---|
| `working-directory` | `.` | The Mix project, relative to the repo root. |
| `runs-on` | `crew-m` | The runner label for every job. |
| `shards` | `4` | Jobs running the suite in parallel, 1 to 50. |
| `runs-per-shard` | `25` | Suite runs per shard. |
| `elixir-version`, `otp-version` | from `mise.toml` or `.tool-versions` | Looked for in the project's directory, then the repo root. |
| `node-version`, `go-version` | | Installs Node or Go for suites that need them. |
| `setup` | | Bash run in the project before `mix deps.get`, in the hunt and diagnose jobs. Start a database here, or append to `$GITHUB_ENV` to set variables for the tests. Crew's runners have Docker and passwordless sudo. |
| `test-args` | | Extra `mix test` arguments. |
| `label` | `flaky-test` | The label on flake-hunt's issues. |
| `max-diagnoses` | `3` | The most new flakes Claude looks at in one hunt. |
| `claude-model` | Claude Code's default | |
| `claude-version` | `stable` | The Claude Code version to install. |
| `anthropic-base-url` | | An Anthropic-compatible proxy for Claude Code to call, with the proxy's key as `ANTHROPIC_API_KEY`. Empty calls Anthropic. |
| `anthropic-opus-model`, `anthropic-sonnet-model`, `anthropic-haiku-model` | | What the proxy calls each model, like `claude-opus`. Claude Code sends that name where it would send Anthropic's model id. |
| `agent-workflow` | | The repo's [agent-ready](../agent-ready) caller, like `agent-ready.yml`. The new and reopened issues are grouped by likely cause, and each group's first issue gets `agent-label` and a run of it. |
| `agent-label` | `agent-ready` | |
| `dry-run` | `auto` | `auto` files issues only on the default branch, and anywhere else writes them to the job summary. Also `always` or `never`. |
| `timeout-minutes` | `60` | For each hunt and diagnose job. |
| `id` | from `working-directory` | Names the artifacts. Set it if one workflow hunts the same directory twice. |

Outputs: `flaky-count` and `broken-count`.

## Secrets

| Secret | |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | Turns on diagnoses. |
| `SETUP_SECRETS` | `NAME=value` lines, set as environment variables for `setup` and nothing after it. They're masked in the log. |

`setup` can't see the calling repo's secrets, so pass the ones it needs in
`SETUP_SECRETS`. For a private Hex repo:

```yaml
    with:
      setup: |
        mix hex.repo add oban https://repo.oban.pro \
          --fetch-public-key SHA256:4/OSKi0NRF91QVVXlGAhb/BIMLnK8NHcx/EWs+aIWPc \
          --auth-key "$OBAN_AUTH_KEY"
    secrets:
      SETUP_SECRETS: |
        OBAN_AUTH_KEY=${{ secrets.OBAN_AUTH_KEY }}
```

The diagnose job runs `setup` too, so Claude can read whatever `setup`
leaves on disk, such as the Hex key in `~/.hex`.

## What it files

One issue per flaky test, labeled `flaky-test`, keyed by the project
directory, module and test name (not the line, which moves). On later
hunts:

- **Issue open:** a comment with the new failure rate and seeds.
- **Closed as completed:** reopened, with a comment and a fresh diagnosis.
  It flaked again, so the fix didn't take.
- **Closed as not planned:** left alone. That's how to stop tracking a test.

With `agent-workflow` set, the report groups the hunt's new and reopened
flakes by likely cause first, since one cause often breaks many tests and
a run per test makes the same fix many times. Two flakes are in a group
when a failure of one matches a failure of the other:

- the same failure, once what changes from run to run is stripped: the
  test's own name and line, PIDs, email and IP addresses, and numbers,
  except in the values an assertion compared
- or the same error, raised from the same stack outside the test body (a
  setup, a support module, the code under test), where only the test's
  own `code:` line differs

It errs toward keeping flakes apart. An assertion that fails in the test
body only matches the same assertion failing with the same values.

Each group's first issue (the one that failed most often) gets the
`agent-ready` label, and the report dispatches the caller with its number
(`gh workflow run agent-ready.yml -f issue=N` does the same by hand). Its
body lists the others under "Likely the same cause", and agent-ready works
them all from there: it checks each one's failing seeds against the fix,
and the PR closes the ones it covers. The others point at the first issue,
keep their own tracking, and get no label and no run. If a later hunt
finds one of them still flaky after the first issue has closed, it gets
the label and a run of its own, grouped with that hunt's new flakes the
same way. A rerun of a report doesn't group or start anything again,
because by then every issue is open. A dry run can't see the issues'
bodies, so it doesn't show those later runs.

That's why the report job needs `actions: write`: a label it adds with
its own token doesn't trigger workflows, but a dispatch does. The caller
needs a `workflow_dispatch` trigger with an `issue` input, which
`agent-ready/enable.sh` writes. A still-open issue only gets a comment, so
a flake an agent is already on, or is blocked on, doesn't start another
run.

Grouping doesn't reach across hunts: a flake found next week with the
same cause as an open issue gets its own run. agent-ready's build checks
the App's open PRs first, and that's what catches it.

A test that fails every run isn't filed, since that's a broken test and not
a flaky one. It's listed in the job summary instead. If CI is green for that
test, it probably needs something the hunt's runners lack.

## Jobs

```
plan ─▶ hunt × shards ─▶ triage ─▶ diagnose ─▶ report
```

- **plan** checks the inputs and picks the Elixir and OTP versions.
- **hunt** sets up like CI, then runs `run/hunt.sh`: the suite
  `runs-per-shard` times, with each test's result appended as a JSON line.
- **triage** (`triage/`) merges the shards, finds the tests with
  `0 < failures < runs`, matches them to existing issues and writes a
  prompt for each new or reopened one, up to `max-diagnoses`.
- **diagnose** sets up like a hunt shard and runs Claude Code once per
  prompt (`diagnose/diagnose.sh`, `prompts/diagnose.md`). Claude can run
  the tests and edit files to test an idea. The checkout is reset between
  prompts. The job's token is read-only and the checkout keeps no
  credentials, so Claude can't push or write issues.
- **report** (`report/`) files the issues with the job's `issues: write`
  token, groups the new and reopened ones by likely cause (`lib/group.mjs`),
  starts `agent-workflow` on each group's first issue, and writes the job
  summary.

## Costs

A hunt boots `shards + 4` runners per project (5 with a diagnosis). On
Crew that's VM time and nothing else. Claude runs only when a hunt finds a
flake that has no open issue.
