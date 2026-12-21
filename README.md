# Ranni

The work frontier agents leave behind. Ranni keeps the living state of in-flight work as
ordinary Relic records, so any agent, harness or human can
pick it up. It never runs agents, keeps no queue and stores no status: `ranni status`
derives the board from Relic, Git and the Git host every time you ask.

Spec: [`.relic/specs/001-work-frontier/index.html`](.relic/specs/001-work-frontier/index.html)

## Requirements

- Relic 2.4.1 or later, with structured search (`relic search --kind <kind> --json`,
  `formatVersion` 1). Ranni consumes Relic's read model and never parses the corpus. In a
  federation, Relic 2.4.0's `projects` list gives each member's root, so Git and `gh` evidence is
  read in each member's own repository (members sharing one repository share one read). Older
  Relic still works, with root-repository evidence only and a note.
- `git`. `gh` is optional: without it (or without auth or network) `status` shows Git evidence
  only and says what is missing.
- Bun.

## Install

```bash
bun add -g ranni-cli
```

The 0.1 MCP orchestrator was published as `ranni-mcp`; Ranni 2 is published as `ranni-cli`, and the command is `ranni`.

## `ranni init`

```bash
relic init && relic install   # once, if the project has no Relic yet
ranni init [--kind <kind>]
```

Idempotent. It requires an existing `relic.yaml` (it never creates one). It declares the work
kind if neither `topology.records` nor `topology.journal` declares it yet (in `journal` when the project already has that map, else in `records`; comments and formatting are kept), names
it in the shared document `<shared>/ranni.md` (`id: SHARED-ranni`, `ranni-kind: <kind>`), and
installs the Ranni skill next to every installed Relic skill (`<dot-dir>/skills/ranni/`).

The kind is `--kind`, else the one `ranni.md` already names, else `work` when `relic.yaml`
already declares it (projects from Ranni 0.2), else `ticket`. The kind sets the identities,
branches and trailer: `ticket` gives `TICKET-k3x9p`, `ticket/TICKET-k3x9p-push` and
`Ticket: TICKET-k3x9p`. `ranni.md` is an ordinary Relic document, so the name lives in the
corpus without a Ranni configuration file or a Ranni key in `relic.yaml`. Changing the kind
later leaves the previous kind's records where they are. Running init again only refreshes the
skill and prints what changed.

## `ranni status`

```bash
ranni status [id...] [--json] [--kind <kind>]
```

Without `--kind`, the kind is the one `ranni.md` names (found with
`relic search --kind shared --meta ranni-kind --json`), else `work`.

A read-only board grouped by the first label that applies, with the age of the last activity,
the item's own age when it carries `created` (`created 3d`), and links to related work items
(`-> TICKET-7wq2m in review`):

1. Waiting on you: the `waiting` frontmatter key is set.
2. Ready to close: a pull request mentioning it is merged (or, without `gh`, a branch fully merged).
3. In review: an open pull request, with requested changes, unresolved threads, failing checks or approval.
4. In flight: branches or commits, no pull request yet.
5. Not started: no traces.

An open pull request in a GitHub stack shows its place in it (`stack #24 3 of 6`, and the
branch the stack targets when it is not the default branch): the ones below land first.

After the board, status lists the open pull requests no work item claims (`Pull requests with
no ticket`), with author, head branch, last update and review evidence, so work done outside
Ranni still shows up. Bot and app authors, merged and closed pull requests are left out, and
narrowing to ids drops the list. In `--json` it is `untracked`. Ranni never turns one into a
work item; write one that names the pull request to adopt it.

There is no staleness threshold and no computed blocking; the reader decides.

Agents usually work in their own Git worktrees, so status also reads every worktree of the
repository whose branch names an identity of the kind. The copy of a work item in the worktree
whose branch names it (`ticket/TICKET-k3x9p-push` for `TICKET-k3x9p`) replaces the checkout's, and
one that exists only there is added. In `--json`, such an item carries
`source: { root, branch }`: its `path` is relative to that worktree's project folder.

In `--json`, an item that carries `origin` lists it as `origins` (always a list), so an adapter
can tell which open item already holds a source item and import into it.

## `ranni import`

```bash
adapter … | ranni import [--dry-run] [--json] [--kind <kind>]
```

Creates work items from JSON Lines on standard input, one item per line:

```json
{"origin":"https://github.com/filfp/ranni/issues/12","title":"Status hides stacked PRs on forks","body":"…","waiting":"Take it on?"}
```

- `origin` (required) is the item's URI in its own system, with no whitespace, compared as an
  exact string. `title` is required; `body` and `waiting` are optional. Other fields are
  ignored and listed in the report.
- A line whose `origin` a current work item already carries (in its `origin`, a URI or a
  list) is skipped. Nothing else is remembered: dismiss an import for good in its source, and
  have the adapter print only open items.
- New items get a random identity, `created`, `origin`, and `waiting` when the line set one.
  Intent starts empty; the source's text is quoted in a fenced block under **Origin**, where
  nothing is read as Markdown.
- `into` (optional) names a current work item, for a line that completes work already imported:
  its origin joins that item's `origin` list and its text is appended at the end as an
  **Also from** section, quoted the same way. Nothing already in the item changes, and
  `waiting` on such a line is ignored.
- Import writes new files, and adds to the one existing item a line names with `into`; it never
  commits and never changes what an item already says. An invalid line is reported and skipped,
  and the exit status is then non-zero.

Ranni ships no adapters. Any program that prints the contract is one, for example:

```bash
gh issue list --state open --label ranni --json url,title,body \
  | jq -c '.[] | {origin: .url, title, body}' \
  | ranni import
```

Spec: [`.relic/specs/002-import/index.html`](.relic/specs/002-import/index.html)

## Identities

An identity is the kind in capitals and five random Crockford base32 characters
(`TICKET-k3x9p`), drawn by whoever creates the item, so creating one reads no shared state.
Numeric identities such as `TICKET-042` stay valid. Relic accepts non-numeric record suffixes
from 2.4.1; on 2.4.0, `relic verify` warns about them and everything else works.

## The executor contract

Any agent or human leaves traces the board can read. With the `ticket` kind:

- the branch name contains the identity, for example `ticket/TICKET-k3x9p-push`;
- commits carry a trailer named after the kind, `Ticket: TICKET-k3x9p`;
- the pull request title or head branch mentions the identity, or its body carries `Ticket: TICKET-k3x9p`;
- the current frontier section of the work item is rewritten at natural stopping points.

## Development

```bash
bun install
bun test
bun run typecheck
bun run ranni -- status
```

## Contributing, security and license

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md). Ranni is released under the [MIT License](LICENSE).
