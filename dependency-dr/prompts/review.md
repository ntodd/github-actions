Vet the update of `{{name}}` from {{from}} to {{to}} ({{ecosystem}}), proposed for `{{repo}}`.

It changes {{count}} in the lockfile. The current directory holds one directory for each:

{{packages}}

What the registry's records show:

{{signals}}

The repository is at `{{repo_dir}}`. The project that uses these packages is in `{{project_dir}}`.
{{#requirement}}

The update also changes the requirement for `{{name}}` in `{{requirement_file}}` from `{{requirement_from}}` to `{{requirement_to}}`.
{{/requirement}}

Return:

- `verdict`: `pass` or `flag`.
- `summary`: two to four sentences on what the update changes and what you make of it.
- `findings`: each with `severity`, `package`, `path` (under that package's `new/`), `line` (optional), `title` (one line) and `body`.
- `unread`: the changed files that can run and that you didn't read, each with `package`, `path` and `reason`.
- `compatibility`: `impact` (`none`, `check` or `breaking`) and `notes`.

An empty findings list is a fine answer when there's nothing to report.
