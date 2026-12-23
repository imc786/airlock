# Changelog

Notable changes to the Airlock template surface. Versions are the git tags adopters copy from; each
entry says what changed and any action needed when re-syncing a repo that copied an earlier tag.

Tags are immutable: a published tag is never moved, only superseded by a new one.

## v16 - 2026-12-23

- **pnpm advisories:** an override cannot fix an advisory against pnpm itself, so the new
  `.github/scripts/raise-pnpm.mjs` raises `packageManager` to the first fixed version in the same
  major, once it is older than `minimumReleaseAge`. `audit-pr-guard` checks `package.json` byte for
  byte too, and that PR, with any other fixes from the run, waits for the owner to merge it
- **Two audit jobs:** `audit.yml` runs pnpm in `regenerate`, which holds no secret, and opens the PR
  from `open-pr`, which holds `AUTOMATION_TOKEN` and runs no package manager. It takes no change to
  `package.json` but a raised pnpm pin past the release-age wait
- **Overlaps across majors:** `align-overrides.mjs` also raises a target whose caret range reaches
  another major's vulnerable range, which otherwise kept a vulnerable version locked
- v8 to v12 pin pnpm 12.4.1 or 12.6.0, which GHSA-jg5c-8mvg-5wph covers (critical, fixed in 12.10.0),
  so a repo still on them should move. The advisory needs `enableGlobalVirtualStore`, which the
  template never sets
- `step-security/harden-runner` v2.24.1 is still inside the 7-day Actions wait

**Adopter action:** re-copy `audit.yml`, `ci.yml`, `.github/scripts/align-overrides.mjs`,
`.github/scripts/raise-pnpm.mjs`, `tests/align-overrides.test.ts`, `tests/raise-pnpm.test.ts` and
`tests/workflow-guards.test.ts`, and set `.github/TEMPLATE_VERSION` to `airlock@v16`. A repo that
allows only selected actions needs `actions/upload-artifact` and `actions/download-artifact` allowed
(this template's `actions/*` entry covers them).

## v15 - 2026-12-21

- **TypeScript 7.1:** the template moves to the native compiler. `next build` type-checks with the
  project's own `tsc` CLI, which Next 16.5 does by default (`experimental.useTypeScriptCli`); with
  that option set to `false`, `next build` exits under TypeScript 7. Tested on next 16.5.3.
  `tsconfig.json` gains `"types": ["node"]`, making the template's Node types explicit, since no
  `@types` package loads by default. The Dependabot `7.0.x` ignore is removed
- **Tools that load TypeScript's JS API:** on 7, `require("typescript")` returns version information
  only, and the API moves to `typescript/sync`. Before moving, find every tool that loads
  `typescript`: treat `typescript` peers in `pnpm-lock.yaml` as leads only, since a package can load
  it without declaring one, then check first-party tooling and the installed dependencies, pnpm's
  `node_modules/.pnpm` store included, and run those tools against 7.1. A repo with one that needs
  the TypeScript 5 or 6 API stays on 6 as a recorded deviation
- **Repos that stay on TypeScript 6:** Astro sites, because `@astrojs/check` accepts TypeScript 5 and 6
  only, and any repo with a tool as above. Each keeps `typescript` on `^6`, records the deviation, and
  adds a Dependabot ignore for `typescript` majors (`update-types: ["version-update:semver-major"]`)
  with its reason, since `dependabot.yml` no longer holds TypeScript back
- **pnpm 12.30.1:** `packageManager` bumped from 12.27.0, with `pnpm-lock.yaml` regenerated in the same
  commit for its `packageManagerDependencies` record, as in v13
- **Actions and dependencies:** `peter-evans/create-pull-request` v8.1.4, TypeScript 7.1.2, next
  16.5.3, posthog-js 1.467.2, Biome 2.6.11, Playwright 1.66.1, @types/node 26.6.12, @types/react
  19.3.4 and postcss 8.5.35. In range, vite moves to 8.4.4 and rolldown to 1.5.1
- **harden-runner:** `step-security/harden-runner` v2.24.1 is held for the 7-day Actions cooldown and
  comes with the next release

**Adopter action:** on Next, move to a release that type-checks through the `tsc` CLI (16.5.3 is
the tested one) and remove any `experimental.useTypeScriptCli: false`. Bump `typescript` to `^7.1.2`
and add `node` to `compilerOptions.types`, keeping any entries already there (a test runner's
globals, for one). Re-copy `audit.yml` and `dependabot.yml`, set `.github/TEMPLATE_VERSION` to
`airlock@v15`, and bump `packageManager` and regenerate the lockfile in one commit. Repos that stay
on TypeScript 6 follow the bullet above.

## v14 - 2026-12-15

- **auto-merge.yml:** the PR's CI is read again just before each merge call, fresh or retried, after
  the last check of main's build. A re-run or a new run for the same head that is queued, running or
  red stops the call: a fresh merge returns the record to idle, and a retry keeps its attempt for the
  next sweep's full check
- **auto-merge.yml:** the merge call pins the PR head but not main, so the check that the landed
  commit's one parent is the verified base now covers both lanes. A Dependabot merge on any other
  parent pauses merges as a `dependabot-parent` incident; the audit lane keeps `audit-parent` and its
  one `audit.yml` dispatch

**Adopter action:** re-copy `auto-merge.yml` and `tests/workflow-guards.test.ts`, and set
`.github/TEMPLATE_VERSION` to `airlock@v14`; nothing else changes.

## v13 - 2026-12-12

- **auto-merge.yml (new):** the unattended merge leaves `ci.yml` for a workflow that always runs main's
  own copy, woken when CI completes and on a schedule. It merges one PR at a time, only onto a main
  tip whose exact commit has a green build, writes each merge to one record issue before calling
  GitHub, and then builds exactly the commit that landed. The record is anchored by the
  `AIRLOCK_RECORD_ISSUE` repository variable, never by a label. Anything it cannot settle pauses
  unattended merges through an `airlock-paused` issue, which the owner closes to resume. Dependabot
  PRs merge only when they touch `package.json` and `pnpm-lock.yaml` alone and every update is minor
  or patch, read from the commit itself; `dependabot/fetch-metadata` is no longer used. Every
  `.github` change, Dependabot's action bumps included, waits for the owner
- **ci.yml:** no job holds a write permission, and pull-request CI runs only for PRs targeting main.
  A `workflow_dispatch` with input `landed` builds exactly that commit on main, titled
  `main-build <sha>`. `audit-pr-guard` requires base main and a one-commit PR on its base, and checks
  file modes and bytes from git objects rather than the working tree
- **audit.yml:** runs only on main
- **dependabot.yml:** the npm cooldown gains `default-days: 7` beside the semver windows
- **TEMPLATE_VERSION:** `airlock@v13`; the marker had stayed at v10 through v11 and v12
- **Node 26:** `engines.node` is `>=26 <27` and `@types/node` is on the 26 line, so CI (through
  `node-version-file`) and Vercel both build on Node 26 LTS. The Dependabot `@types/node` major ignore
  now holds the 26 line
- **pnpm 12.27.0:** `packageManager` bumped from 12.6.0, with `pnpm-lock.yaml` regenerated in the same
  commit for its `packageManagerDependencies` record, as in v9
- **Actions and linters:** `pnpm/action-setup` v6.1.1, `actions/setup-node` v7.2.0,
  `peter-evans/create-pull-request` v8.1.3, `step-security/harden-runner` v2.24.0 and zizmor v1.33.1
  (its SHA-256 changes with it)
- **Dependencies:** next 16.5.0, posthog-js 1.457, Biome 2.6.10, Playwright 1.65, Tailwind 4.3.5,
  postcss 8.5.34 and vitest 5.1. TypeScript stays on 6: the move to the native TypeScript 7
  compiler is a change of its own

**Adopter action:** copy `auto-merge.yml`, re-copy `ci.yml`, `audit.yml`, `dependabot.yml` and the
tests, and remove `dependabot/fetch-metadata` from the allowed actions. The merger's first run opens
its record issue and stops red, naming it: set the repository variable `AIRLOCK_RECORD_ISSUE` to that
number. Required status checks stay
`build` and `preview-e2e`. Move `engines.node`, `@types/node` and the Dependabot ignore comment to
Node 26 together, and bump `packageManager` and regenerate the lockfile in one commit.

## v12 - 2026-10-24

- **dependabot.yml:** version updates for npm and github-actions run monthly instead of daily. Each
  Dependabot PR costs a CI run, so this cuts Actions minutes on every site that copies the template.
  Security updates follow advisories, not the schedule. Adopters: change both `interval`s to `monthly`

## v11 - 2026-10-09

- **ci.yml:** `preview-e2e` installs the Playwright headless shell with `--only-shell` and no longer
  runs `--with-deps`: the `ubuntu-24.04` image already has the libraries and the apt step occasionally
  hung. Its egress allowlist drops the apt sources. A new step logs the runner image so a
  missing-library failure traces to one. Timeouts follow
  measured runs: `build` 8 minutes, `preview-e2e` 10, and the Vercel preview wait 300 seconds.
- **audit.yml + audit-pr-guard:** a new `Align overlapping override targets` step runs
  `.github/scripts/align-overrides.mjs` between the fix and the reconcile. `audit --fix=override` adds
  overlapping selectors for one package, pnpm applies a weaker one, and the locked vulnerable version
  survives the reconcile. The step raises each added selector to the highest target within its major.
- **Adopter action:** re-copy `ci.yml`, `audit.yml`, `.github/scripts/align-overrides.mjs`,
  `biome.json`, `tests/align-overrides.test.ts` and `tests/workflow-guards.test.ts`. If your e2e needs system
  libraries the image lacks, restore `--with-deps`, its apt hosts and drop the guard for it.

## v10 - 2026-09-27

- **Audit lane:** a new `audit-pr-guard` job, which the audit merge now waits for. The file-scope check
  let `pnpm-workspace.yaml` and `pnpm-lock.yaml` change what pnpm installs, and checking the shape of
  those changes cannot prove `audit --fix` made them. So the guard reruns `audit.yml`'s regeneration
  from main and requires the PR's two files to match byte for byte; a test keeps both copies of the
  regeneration identical. It then runs pnpm's release-age check with `trustLockfile` off, so a pin
  inside the quarantine merges unattended only if `audit --fix` excluded it.
- **ci.yml:** actionlint and zizmor run in the build job, pinned by SHA-256. Every job blocks egress to
  an observed allowlist, runners are pinned to the `ubuntu-24.04` OS release because those lists include
  its apt sources (the image itself still updates weekly), and `next build` runs with telemetry off. The Dependabot merge keys on the PR author,
  not the spoofable `github.actor`.
- **biome.json:** the TypeScript override's globs are `**/`: in Biome 2 `*.ts` matched root files only.
  `noUnreachable` stays on, since tsc skips unreachable code unless `allowUnreachableCode` is false.

**Adopter action:** re-copy both workflows, `biome.json` and the tests (which now need the `yaml`
devDependency). In the same commit, fix any `useConst`, `noVar` or `noArguments` errors the wider globs
expose (`biome check --write` is safe for these). Extend the egress allowlists with any host your build
or tests reach, and keep the `main` ruleset free of bypass actors.

## v9 - 2026-09-24

- **package.json + pnpm-lock.yaml:** `packageManager` bumped `pnpm@12.4.1` -> `pnpm@12.6.0`. Setting
  `minimumReleaseAge` explicitly turns on `minimumReleaseAgeStrict`, and pnpm 12.3 to 12.4.1 refuse
  `pnpm update --no-save` under strict mode. Dependabot always updates the lockfile with `--no-save`,
  so every npm update job failed with `ERR_PNPM_STRICT_MIN_RELEASE_AGE_REQUIRES_SAVE`. pnpm 12.4.2
  fixed it; strict mode and the quarantine stay on. The lockfile delta is pnpm's own
  `packageManagerDependencies` record only.

**Adopter action:** bump `packageManager` to `pnpm@12.6.0` and regenerate `pnpm-lock.yaml` in the
same commit. A pin bump alone fails `--frozen-lockfile`.

## v8 - 2026-09-13

- **package.json:** `packageManager` bumped `pnpm@11.21.0` -> `pnpm@12.4.1`, a major. `engines.node`
  is unchanged at `">=24 <25"`: pnpm 12 WIDENS its own requirement to `>=18`, so the pin stays valid.
  Of pnpm 12's breaking changes, three miss this template entirely (no `engineStrict`, no
  `--frozen-lockfile false`, no git-protocol dependencies); the two that could bite are the new strict
  validation of `pnpm-workspace.yaml` keys and the `packageManager` lockfile record below. Every
  setting this template uses (`allowBuilds`, `minimumReleaseAge`, `trustLockfile`,
  `minimumReleaseAgeExclude`, `overrides`, `auditConfig.ignoreGhsas`) survives that validation.
- **pnpm-lock.yaml:** regenerated IN THE SAME COMMIT as the pin bump, which is mandatory rather than
  tidy. pnpm records the pinned pnpm version inside the lockfile under
  `importers..packageManagerDependencies`, so the moment `packageManager` changes, every
  `pnpm install --frozen-lockfile` fails with `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`
  ("Cannot update packageManagerDependencies"). Splitting the bump and the regen across two commits
  leaves the intermediate commit unbuildable. The delta is additive only (158 lines, nothing removed):
  the `@pnpm/exe.*` platform binaries for 12.4.1, emitted as a leading YAML document ahead of the
  project lockfile. `lockfileVersion` stays `'9.0'`, so this is a prepend, not a rewrite.
- **ci.yml + audit.yml:** `pnpm/action-setup` bumped `v6.0.10` -> `v6.1.0` (all three call sites).
  This is a hard prerequisite, not a routine action bump: v6.0.10 cannot install pnpm 12, and v6.1.0
  exists solely to add support for it. Dependabot had not proposed it, so it is applied by hand.
- **Audit lane verified unchanged under 12:** `--config.minimumReleaseAgeStrict=false` is still
  accepted, `pnpm audit --fix=override` still writes overrides, and `pnpm audit --json`'s
  `{advisories, metadata}` shape is intact, so `audit.yml` and `tests/workflow-guards.test.ts` hold
  as written.

**Adopter action:** bump `packageManager` to `pnpm@12.4.1` and regenerate `pnpm-lock.yaml` in the
SAME commit, and bump `pnpm/action-setup` to v6.1.0 in every workflow that installs pnpm — the two
changes are a single atomic unit and CI breaks if either ships alone. Then verify a
`--frozen-lockfile` install + build. Check any `.npmrc` or `pnpm-workspace.yaml` key this template
does not carry against pnpm 12's strict validation, which now hard-fails an unrecognised setting when
`packageManager` pins a version the running pnpm satisfies.

## v7 - 2026-08-14

- **tests/workflow-guards.test.ts:** new. Both v6 defects were shell and control-flow errors that read
  as correct, so they are covered by execution rather than review. The audit-PR file-scope guard is
  extracted from the shipped `ci.yml` (not copied, which would rot) and run under `bash -e` against a
  stubbed `gh`: a dependency-only diff passes; an unexpected file, an API error, an empty file list and
  an error following allowed output all fail. The audit job is asserted to allow exactly one
  `continue-on-error` step, and to run `pnpm audit --no-optional` (pinned exactly, so a trailing
  `|| true` cannot slip past) between reconciliation and the change gate. Verified against the v5
  workflows, where five of the assertions fail, and by mutation: appending `|| true` to the gate,
  moving the gate before reconciliation, and reattaching `|| true` to the guard's fetch each kill
  exactly one test.

**Adopter action:** copy `tests/workflow-guards.test.ts` if the repo already has a Vitest lane, where
it runs in the existing build gate and verifies that repo's own copy of the workflows. A repo without
one needs the `vitest` devDependency, a config covering `tests/**/*.test.ts`, a `test` script and a
`pnpm test` step in `ci.yml` before the file does anything, so weigh that against skipping it: the v6
workflows are complete on their own, and this release does not change them.

## v6 - 2026-08-14

- **audit.yml:** a mandatory `pnpm audit --no-optional` now runs after lockfile reconciliation and
  before the change gate. `Re-apply audit fixes` is `continue-on-error` and the regeneration resets
  `pnpm-workspace.yaml` to base first, so a failed or partial fix previously opened an
  auto-mergeable PR whose entire content was the removal of live overrides. The job now fails closed
  instead. Advisories listed in `auditConfig.ignoreGhsas` do not trip it.
- **ci.yml:** the audit-PR file-scope guard fetches the changed-file list before filtering it.
  `gh pr diff ... | grep ... || true` swallowed API failures, and the default `run` shell sets no
  `pipefail`, so an unreachable API read as "no unexpected files" and the PR merged unattended. An
  empty file list is now rejected too.
- **README:** documents the fail-closed audit step, including that a new advisory with no published
  fix turns the daily job red until it is added to `auditConfig.ignoreGhsas` or a patch ships.

**Adopter action:** re-copy `.github/workflows/audit.yml` and `.github/workflows/ci.yml`. No
dependency or config changes.

## v5 - 2026-08-12

- **package.json:** `packageManager` bumped `pnpm@11.18.0` -> `pnpm@11.21.0` (current `latest`). The
  11.19–11.21 minors are lockfile-neutral for this template: the changes touching areas it uses
  (`minimumReleaseAge` correctness and resolution performance, lockfile determinism) are fixes in its
  favour; the one behaviour change (11.20's registry-qualified lockfile keys) applies only to repos
  using named registries, which this template does not. Lockfile format is unchanged (`9.0`); a
  `--frozen-lockfile` install stays valid, no regeneration needed.
- **README:** a subtle note that a private-repo variant of this template is maintained separately.

**Adopter action:** bump the `packageManager` pin to `pnpm@11.21.0` and verify a `--frozen-lockfile`
install + build. No workflow changes.

## v4 - 2026-07-31

- **audit.yml:** `step-security/harden-runner` egress promoted from audit to **block** on the
  PAT-holding audit job, completing the follow-up v3 flagged. The allowlist is the endpoint set six
  daily runs converged on: `github.com`, `api.github.com`, `registry.npmjs.org`. This job holds the
  write PAT, so a call to anything else now fails the run instead of being logged.
- **package.json:** `packageManager` bumped `pnpm@11.17.0` -> `pnpm@11.18.0` (current `latest`; 11.19
  is intentionally skipped until it carries the dist-tag). No change to the audit pipeline behaviour.

**Adopter action:** re-copy `.github/workflows/audit.yml` and bump the `packageManager` pin to
`pnpm@11.18.0`.

## v3 - 2026-07-28

- **audit.yml / ci.yml:** `step-security/harden-runner` added to every job. Block-mode egress
  allowlists on both auto-merge jobs; audit mode on the PAT-holding audit job, build and preview-e2e,
  to observe the real endpoint set before blocking (the audit job is promoted to block first in a
  later version). Validated against Aikido's GitHub Actions security checklist; the remaining items
  are repository settings, documented in the README.
- **README:** new "Repo settings the template cannot carry" (four Settings > Actions checkboxes,
  including turning off "Allow GitHub Actions to create and approve pull requests", which this design
  uniquely permits) and "Threat model, honestly" (single-owner assumption, PAT scoping,
  frozen-lockfile versus exact pins, provenance watch item).
- **Site:** settings note in the copy list and a sixth failure-mode card.

**Adopter action:** re-copy both workflow files, then apply the four repo settings from the README.
They are not carried by files and "Use this template" does not set them.

## v2 - 2026-07-27

- **audit.yml:** the PR body now reports the full advisory set the regenerated overrides address,
  captured against the natural post-reset state. Previously it captured against the committed lockfile
  (already fixed), so prune-only PRs carried an empty advisory section. The pure-prune and
  audit-did-not-complete cases now get their own distinct messages.
- **README:** documents the live-file adoption step (copy `pnpm-workspace.yaml`, not just the base, or
  the first CI install runs with no `trustLockfile`/`allowBuilds`), the overlapping-overrides
  behaviour of `--fix=override`, and the `--no-optional` audit scope.

**Adopter action:** re-copy `.github/workflows/audit.yml`, and make sure the live `pnpm-workspace.yaml`
is committed alongside `pnpm-workspace.base.yaml`.

## v1 - 2026-07-26

Initial release: two-pass audit regenerator, Vercel-preview-gated unattended auto-merge, Dependabot
with cooldown, SHA-pinned actions, and the pnpm 11 supply-chain settings. The unattended audit to
auto-merge round-trip was verified live before tagging.
