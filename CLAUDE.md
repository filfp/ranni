# ranni

Ranni 2: a small CLI (`ranni init`, `ranni status`, `ranni import`) for the work frontier of agent-driven work. The
contract is [`.relic/specs/001-work-frontier/index.html`](.relic/specs/001-work-frontier/index.html).
Read it before changing behavior, especially "State is derived, never stored" and "Regression alarms".

## Stack

Bun, TypeScript (strict, `moduleResolution: bundler`), `yaml`. Tests with `bun test`.

## Commands

```bash
bun test            # unit and integration tests
bun run typecheck   # tsc --noEmit
bun run ranni -- status   # run from source
bun run release <x.y.z>   # scripts/publish.ts
relic verify        # this repo is a Relic project
```

## Layout

- `src/cli.ts`, `src/index.ts`: argument parsing and entry point
- `src/init.ts`: `ranni init` (relic.yaml edit through the `yaml` Document API, ranni.md, skill sync)
- `src/kind.ts`: kind defaults, validation, trailer key and identity prefix
- `src/status.ts`: orchestration of one `status` read; `src/render.ts`: human board
- `src/derive.ts`: pure label derivation; keep it free of I/O
- `src/import.ts`: `ranni import` (contract parsing, identity draw, work item text, `into`). Specs:
  [`.relic/specs/002-import/index.html`](.relic/specs/002-import/index.html) and
  [`.relic/specs/003-import-into/index.html`](.relic/specs/003-import-into/index.html)
- `src/relic.ts`, `src/git.ts`, `src/host.ts`: the three evidence sources
- `src/worktree.ts`: work items read from other worktrees whose branch names them
- `src/runner.ts`: the only place subprocesses start; tests inject a fake (`test/fakes.ts`)
- `templates/ranni/`: the skill this CLI installs. It is the product's text; do not edit it casually.

## Supply chain

`bunfig.toml` pins exact versions and refuses releases younger than 7 days. Add a dependency with
`bun add --exact <pkg>@<x.y.z>`; `.claude/hooks/guard-install.sh` refuses anything else. CI runs
the supply-chain gate, the Bun setup and the release-tag workflow shared from `filfp/relic`,
pinned to a commit: bump that SHA in `.github/workflows/` to take a Relic change.
Release: `bun run release <x.y.z>` opens `release/v<x.y.z>`; merging it tags and publishes through
npm trusted publishing (`publish-npm.yml`, no token), creates the GitHub release and publishes a
copy to GitHub Packages as `@filfp/ranni-cli`.

## Rules

- Relic is consumed through `relic search --kind <kind> --json` only, including each work item's
  metadata (`waiting`, `origin`). Ranni never opens corpus files, with one exception. Its only
  writes are `ranni init`'s `ranni.md`, `ranni import`'s new work-item files, created with flag
  `wx`, and, for an input line with `into`, an addition to that one existing item
  ([`.relic/specs/003-import-into/index.html`](.relic/specs/003-import-into/index.html)): its
  frontmatter gains the origin and a section is appended. Import never rewrites, merges or
  deletes what an item already says.
- State is derived at read time. No stored status, queue, lock, cache, config file or env config.
- Never spawn, schedule or configure agents; never read harness-specific session state.
- No staleness thresholds and no computed blocking.
- `ranni init` never creates `relic.yaml` and never touches it beyond declaring the work kind.
- The work kind is named by the shared Relic document `ranni.md` (`ranni-kind`), read through
  `relic search --meta`. Never add a Ranni key to `relic.yaml` (Relic rejects unknown keys) or a
  Ranni config file. Trailer and identity prefix derive from the kind (`src/kind.ts`).
- The npm package is `ranni-cli` (`ranni` was refused by npm as too similar to another name; 0.1.x shipped the old MCP orchestrator as `ranni-mcp`). Version bumps are the developer's call.
