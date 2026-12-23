# Airlock

The golden pnpm 12 + Dependabot + audit-fix CI template for solo Next.js on Vercel.

Airlock is a CI-green reference that wires together pnpm 12 supply-chain defaults, a regenerating
(not appending) audit-fix pipeline, Dependabot cooldown, and SHA-matched unattended auto-merge. It is
a live repository, not a snapshot: its own workflows run daily and its own Dependabot keeps the action
SHAs current, so the reference stays current instead of drifting out of date.

This repo is the source of truth. The version other repos copy is recorded in
[`.github/TEMPLATE_VERSION`](.github/TEMPLATE_VERSION), and the running site displays it.

## The gap it fills

Every individual setting here is documented somewhere. What is not documented is the integration,
where the pieces interact badly. These are the failure modes you only find by running the whole thing
unattended:

- **Strict `minimumReleaseAge` breaks audit regeneration.** Setting the value explicitly turns on
  strict resolution, which fails any mutating re-resolve of a package under 24 hours old
  (`ERR_PNPM_NO_MATURE_MATCHING_VERSION`). The audit regen exempts strict per-command; nothing else
  does.
- **`trustLockfile` is required, not optional.** Without it every cold-store CI runner re-checks the
  age of each committed pin and goes red for roughly a day after any dependency change, blocking
  unrelated PRs and auto-merge.
- **`audit --fix=override` leaves the lockfile stale.** It writes overrides to
  `pnpm-workspace.yaml` but not `pnpm-lock.yaml`, so the PR fails with
  `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`. The workflow regenerates the lockfile in a second pass.
- **The two-pass ordering is load-bearing.** Applying the fix before the natural re-resolve finds
  nothing, then silently re-resolves back to vulnerable versions. Reset to base, re-resolve, then
  re-fix, raise pnpm, align, reconcile, in that order.
- **Overlapping selectors must be aligned before the reconcile.** pnpm applies a weaker selector's
  target (`smol-toml@<1.6.1: ^1.6.1` beside `smol-toml@<=1.8.0: ^1.9.0`), the locked vulnerable version
  satisfies it and the reconcile keeps it. `.github/scripts/align-overrides.mjs` raises every selector
  the fix added to the highest target within the same package and major (all 0.x targets share one
  group), and, across majors, to any higher target whose vulnerable range holds a version the
  selector's own caret range allows. Base entries are left alone.
- **Dependabot does not bump the pnpm pin itself.** The `packageManager` field is left untouched
  ([dependabot-core#4830](https://github.com/dependabot/dependabot-core/issues/4830) is still open),
  so the one dependency the whole pipeline runs on is the one nothing auto-maintains. The audit job
  emits a loud warning when pnpm falls behind, and the bump stays by hand with one exception: an
  advisory against pnpm, which no override can fix. `.github/scripts/raise-pnpm.mjs` then raises the
  pin to the first fixed version in the same major, once it has cleared the release-age wait. That PR
  waits for the owner to merge it, along with any other fixes from the same run. A fix in another
  major is left alone, because a pnpm major needs a migration checklist.
- **`--fix=override` emits one override per advisory, so selectors can overlap.** This repo's own live
  `pnpm-workspace.yaml` has carried overlapping `postcss` overrides (one version matching more than one
  selector) as a live example. It looks like a corrupted config but is not: the daily regeneration
  rebuilds the managed set from the base every run, so it never accumulates beyond the advisories
  currently open.

## Threat model

This template assumes a **single trusted owner**. That assumption shapes several decisions below, so
it is stated up front:

- **No CODEOWNERS or required review on `.github/workflows/`.** This public repo enforces branch
  protection (a ruleset requiring a PR plus green `build` and `preview-e2e` checks), but it does not
  require review and sets no CODEOWNERS, so nothing gates a change to the workflow files themselves
  beyond your own account. The real control at this layer is account security (passkeys, 2FA) and PAT
  hygiene, not a review process. If you bring on a second maintainer, add required reviews and
  CODEOWNERS and this caveat stops applying.
- **`AUTOMATION_TOKEN` is a repo-level secret**, readable by any workflow in this repo and not gated
  behind a GitHub Environment (an Environment cannot scope a secret to a specific workflow file, which
  is the protection that would matter here). Compensating controls: the PAT is fine-grained,
  single-repo, Contents and Pull requests only, and the audit job that holds it runs no package
  manager: pnpm runs in a separate job with no secrets, whose files the token's job copies without
  running them. The one repo script it runs is main's own check of `package.json`, which passes no
  change but a higher pnpm pin in the same major, past the release-age wait. An audit PR merges
  unattended only if it touches nothing but `pnpm-workspace.yaml` and `pnpm-lock.yaml`, main's own run
  of the audit regeneration produces both byte for byte, and no pin is inside the quarantine window
  unless `audit --fix` excluded it. A PR that also raises the pnpm pin in `package.json` must match
  that regeneration in all three files, and waits for the owner. The PR's files are compared, never
  trusted. That constrains only `auto-merge.yml`.
  The token itself has Contents write, which is enough to merge any PR through the API once
  the ruleset's required checks pass, and those checks verify function, not safety. So a stolen token
  can land code on `main` that builds and passes E2E, and its PRs run in CI and in Vercel preview
  builds before that. Under the current ruleset nothing stops that merge. A required review from a
  second account would, at the cost of unattended merges, and so would a newly required, trusted check
  the token's PRs cannot pass. Until then, tight scoping and prompt revocation of the PAT are the
  controls that matter.
- **The merger limits only itself.** `auto-merge.yml` merges one PR at a time, onto a main whose tip
  has a green build, and never a change under `.github`: action-pin and workflow PRs wait for the
  owner. The owner, and `AUTOMATION_TOKEN` acting as the owner, can still merge anything that passes
  the required checks.
- **The `audit.yml` branch condition is an accident guard only.** It runs both jobs on `main` alone, but
  a branch whose own copy drops the condition still runs with `AUTOMATION_TOKEN`. An Environment that
  holds the token for `main` only would stop that; it is a repository setting for the owner to decide.
- **Keep the `main` ruleset free of bypass actors.** `AUTOMATION_TOKEN` acts as the owner, so any bypass
  the owner's role holds (Admin included) is the token's too, and a pull-request bypass lets it merge
  through the API without even the required checks. Removing the bypass restores those checks for the
  token; it does not stop the token merging a PR that passes them.
- **Skipped jobs satisfy required checks.** `preview-e2e` is skipped for fork PRs, and GitHub counts a
  skipped check as passing, so a fork PR is mergeable by hand on `build` alone. Auto-merge never
  applies to forks; this matters only when you merge one yourself.
- **Exact version pinning: checklists ask for it, this repo floats ranges.** `package.json` uses `^`
  ranges, but every CI install is `--frozen-lockfile`, so nothing resolves at run time. The risk that
  exact pinning addresses belongs to lockfile-less workflows. Range floors plus lockfile plus cooldown
  is the deliberate design.
- **`patrickedqvist/wait-for-vercel-preview`** is the one single-maintainer community action in the
  set. SHA-pinning removes the tag-repointing vector and, as a bundled Node action, it pulls no
  transitive actions at run time. Re-vet the diff when bumping its pin; it is the dependency here
  most worth close scrutiny.
- **Provenance attestations are not enforced.** npm has `npm audit signatures`; pnpm has no
  equivalent first-class verification today. Tracked as a watch item, not a control.

## Comparison with Renovate

Renovate covers the Dependabot half of this well: automerge, minimum release age, and lockfile
maintenance. Airlock's novel half is pnpm-specific: the `audit --fix=override` regeneration
pipeline, the strict / `trustLockfile` / regen interaction, and override provenance via a committed
base template. If that half is not your problem, Renovate may be the better fit. If it is, this is the
part that is hard to assemble from the docs alone.

## How to adopt

### Starting fresh

Click **Use this template** on GitHub. You get a copy of this whole demo; keep the automation surface
below and swap in your own app (`app/`, `lib/`, `components/`).

### Into an existing repo

Copy these files:

- `.github/workflows/audit.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/auto-merge.yml`, the only workflow that merges
- `.github/scripts/align-overrides.mjs` and `.github/scripts/raise-pnpm.mjs`, which `audit.yml` and
  `ci.yml` run
- `.github/dependabot.yml`
- `.github/TEMPLATE_VERSION`
- `biome.json`. Its TypeScript override uses `**/` globs: Biome 2 resolves globs against the config, so
  a bare `*.ts` matches root files only
- `tests/workflow-guards.test.ts`, `tests/align-overrides.test.ts`, `tests/raise-pnpm.test.ts` and
  `tests/biome-config.test.ts`, if you have a unit-test lane. They assert your copies of the
  workflows, the scripts and `biome.json`
  still behave, including that the audit PR guard reproduces `audit.yml` step for step, so they are
  only worth copying alongside them. They need the `vitest` and `yaml` devDependencies, a config whose `include` covers `tests/**/*.test.ts`, a `test`
  script, and a `pnpm test` step in `ci.yml`'s build job. Repos with no unit-test lane must add those
  first, or skip the tests: the workflows are complete without them
- `pnpm-workspace.base.yaml` **and** the live `pnpm-workspace.yaml` (see step 4: the live file must
  exist from day one, or your first CI install runs with no `trustLockfile`/`allowBuilds`)
- the `packageManager`, `engines` and lint/check/test script pins from `package.json`
- the `PLAYWRIGHT_BASE_URL` pattern from `playwright.config.ts`

Then:

1. Provision a fine-grained PAT for the repo owner with **Contents: read/write AND Pull requests:
   read/write** (both are mandatory; PRs-only fails the branch push with a 403). Store it as the
   repo secret `AUTOMATION_TOKEN`.
2. Set the repo variable `AUTOMATION_AUTHOR` to `NAME <ID+USERNAME@users.noreply.github.com>` for the
   owner account, so Vercel's author allowlist still builds the preview.
3. Set `.github/TEMPLATE_VERSION` to the tag you copied, for example `airlock@v5`. When re-syncing
   later, [`CHANGELOG.md`](CHANGELOG.md) lists what changed per tag and any action required.
4. Create the live workspace file from the base and commit both: `cp pnpm-workspace.base.yaml
   pnpm-workspace.yaml`. It must exist from day one, or your first `pnpm install --frozen-lockfile` in
   CI runs with no `trustLockfile` (the ~24h cold-store red) and no `allowBuilds` protection. The audit
   job regenerates it thereafter.
5. Adapt the values marked for first use (below).
6. After the first sweep, which runs when CI first finishes on `main`, set the repo variable
   `AIRLOCK_RECORD_ISSUE` to the number of the merge record issue it opened. Until then every sweep
   stops red and names that issue; it never opens a second one.

### Repo settings the template cannot carry

Template files cannot express repository settings, so "Use this template" does not copy these. All
four live under **Settings > Actions > General** and take two minutes total:

1. **Workflow permissions: read repository contents (read-only).** Every workflow declares explicit
   `permissions:` blocks, so this default never applies to them. It exists to protect the workflow
   you add next year without one.
2. **Untick "Allow GitHub Actions to create and approve pull requests."** Airlock needs neither: the
   audit PR is created by the `AUTOMATION_TOKEN` PAT, not `GITHUB_TOKEN`, and auto-merge is a merge,
   not an approval. Most auto-merge setups have to leave this on; this design is shaped so you can
   turn it off.
3. **Fork pull request workflows: require approval for all outside collaborators.** On a public repo,
   fork PRs trigger the build job (read-only and secretless: `pull_request` never exposes secrets to
   forks, the preview job is guarded and the merger never considers a fork PR). This setting is about
   runner-minute abuse and probing, not secrets.
4. **Allow select actions**, restricted to the exact list this template uses: `actions/*`,
   `pnpm/action-setup`, `peter-evans/create-pull-request`, `patrickedqvist/wait-for-vercel-preview`,
   `step-security/harden-runner`. A malicious marketplace
   action then cannot be adopted here without an explicit settings change.

### Adapt on first use

- **`AUTOMATION_AUTHOR`** repo variable: the owner's git identity
- **TypeScript**: the template is on TypeScript 7. Astro sites, and any repo with a tool that needs the
  TypeScript 5 or 6 JS API, keep TypeScript 6 and a Dependabot ignore for its majors, recorded as a
  deviation
- **`allowBuilds`** in `pnpm-workspace.base.yaml`: derived from your own dependency build scripts
  (pnpm scaffolds placeholders on first install; resolve each)
- **`overrides` / `minimumReleaseAgeExclude`**: generated by your own audit runs
- **CSP and security headers** in `next.config.ts`: match your app's origins
- **Egress allowlists** in `ci.yml`: every job blocks non-allowlisted egress, and the lists are what
  this app's runs reach. If your build or tests call other hosts (web fonts, a CMS, error reporting),
  run the job with `egress-policy: audit` once, read the resolved domains from the harden-runner
  post-step log, and add them. Previews hosted anywhere but `*.vercel.app` need that entry changed.
  `ubuntu-24.04` pins the OS release, not the image, which GitHub updates weekly: if a job later fails
  on egress, its harden-runner log names the new host
- **PostHog keys/host** (`NEXT_PUBLIC_POSTHOG_KEY`, `NEXT_PUBLIC_POSTHOG_HOST`) or drop PostHog
  entirely. Analytics is gated on Vercel's auto-injected `NEXT_PUBLIC_VERCEL_ENV`, so it needs no env
  setup to stay off in preview and local
- **App specifics**: ports, routes, Playwright projects, domain

Node needs no edit: the workflows read `engines.node` from `package.json` via
`node-version-file`, and pnpm derives from `packageManager`.

## How it works

- **`.github/workflows/audit.yml`** runs daily, in two jobs. `regenerate`, which references no secret,
  resets `pnpm-workspace.yaml` to `pnpm-workspace.base.yaml`, re-resolves the lockfile, re-applies
  `pnpm audit --fix=override`, raises the pnpm pin past any advisory against pnpm, aligns overlapping
  override targets, reconciles the lockfile and, if something changed, uploads the result.
  `open-pr` then takes exactly `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and the PR body
  from that upload and opens the PR. The fix step is `continue-on-error`, so a mandatory `pnpm audit`
  runs after reconciliation and fails the run before any PR is opened: a failed fix must never ship a
  PR that prunes live overrides. A new advisory with no published fix therefore turns the job red
  until you add it to `auditConfig.ignoreGhsas` or a patched release lands. `open-pr` also fails
  loudly if the automation identity or token is missing, on days with no change too, and `regenerate`
  warns when the pinned pnpm falls behind the registry.
  The audit runs with `--no-optional`, a deliberate scope choice: optional dependencies (where
  platform binaries like sharp's prebuilt artifacts live) are outside the audit lane and are covered
  by Dependabot version updates instead.
- **`.github/workflows/ci.yml`** runs a local build gate (workflow lint with actionlint and zizmor,
  Biome, unit tests, build, type-check) and a preview-e2e gate that waits for the Vercel preview and
  runs Playwright against it. Every job is read-only. It builds PRs into `main`, pushes to `main`, and,
  on dispatch, one exact `main` commit: that run is titled `main-build <sha>` and asserts it checked
  out that commit before the gate. Audit PRs also run `audit-pr-guard`, which requires one commit on
  the base changing only the workspace file, the lockfile and `package.json`, reruns the audit
  regeneration from main, and refuses the PR unless all three match byte for byte.
- **`.github/workflows/auto-merge.yml`** is the only merger. A sweep runs when CI finishes on a push
  to `main`, on a Dependabot or audit-fix PR, or when the owner runs CI by hand from the Actions tab,
  and on its daily 07:00 UTC schedule, which GitHub can start hours late. A build that a sweep
  dispatches can finish without waking another sweep: a later sweep checks its result. Each sweep
  merges at most one Dependabot minor or patch PR or audit-fix PR:
  - An open `airlock-paused` issue stops it.
  - The merge record, an issue opened by `github-actions[bot]` and named by the `AIRLOCK_RECORD_ISSUE`
    repo variable, is edited in place. It records each merge before the merge call and holds it until
    it is resolved: on main's first-parent history and exactly built green. A merged answer is kept as
    the receipt; a lost answer is resolved from the PR itself.
  - The tip gate needs a green build of main's tip from main's own CI. When there is none, the sweep
    dispatches an exact build, `main-build <sha>`, and stops. The record reserves each dispatch first,
    so one commit gets at most three, half an hour apart, and a reserved commit stays pending until its
    own run appears. Every dispatch run on `main` is read, never bounded by a commit's date, which the
    pusher sets. The API lists at most 1,000 runs, so a listing of 1,000 or more holds the gate as
    pending, with a warning naming that ceiling, until the owner deletes old runs. The same check runs
    again just before each merge call.
  - A candidate needs green `build` and `preview-e2e` (and `audit-pr-guard`) at its exact head, only
    its lane's files changed, and its lane's provenance. Its CI is read again just before each merge
    call. The merge call pins that head but not main, so a main that moves in between is caught after
    landing, for either lane, as a merged commit whose parent is not the checked tip, and pauses
    merges.
  - Anything it cannot resolve opens an `airlock-paused` issue that says what happened. The owner
    fixes main and closes the issue to resume unattended merges; a close by anyone else does not count.
    A merge whose issue the owner closed counts as resolved. When an audit fix lands on a parent other
    than the one it was checked against, the sweep also dispatches `audit.yml` once, best effort and
    never retried, so the regeneration can propose a correction.
- **`pnpm-workspace.base.yaml`** is the hand-maintained source of truth. Edit it, never the live
  `pnpm-workspace.yaml`, which the audit job regenerates.

## Development

```sh
pnpm install
cp .env.example .env.local   # optional: analytics runs only on the Vercel production deployment
pnpm dev                     # http://localhost:3000
pnpm check && pnpm test && pnpm build && pnpm test:e2e
```

## Maintenance

Airlock is dogfooded: it runs the same automation it documents, so keeping it green keeps the pattern
proven. Two rules:

- **A red CI on Airlock is worth fixing first.** A broken reference spreads breakage to everyone who
  copies from it.
- **Never move a published tag; always cut a new one.** Repos that adopt Airlock diff against tags via
  their `.github/TEMPLATE_VERSION`, and that diffing assumes tags are immutable.
- **Bump the workflow linters by hand.** actionlint and zizmor are release downloads pinned by SHA-256
  in `ci.yml`, not actions, so they need no allowlist entry but Dependabot cannot see them. Change the
  version and its checksum together.

## Security posture

The build and preview-e2e gates verify functionality, not safety: a competently compromised package
passes them fine. The real install-time protections are `allowBuilds` (deny-by-default), Dependabot
cooldown, SHA-matched merges, SHA-pinned actions, the `--lockfile-only` audit job that runs pnpm with
no secret, the audit PR content guard, and egress blocked to observed allowlists on every job. The
audit lane deliberately fast-tracks CVE fixes and so is the one lane where cooldown does not apply: a
fix version younger than the quarantine merges unattended only when `audit --fix` itself excluded it,
and the guard refuses any other young pin. An audit PR may change the workspace file, the lockfile
and, to raise the pnpm pin past an advisory, `package.json`; only the first two merge unattended, and
the pnpm raise never takes a version still inside the wait. The advisory checks cover the non-optional
dependency scope only.
This public repo enforces branch protection, so nothing reaches `main` except through a PR
that passes the gates. Your own project repos might not have branch protection enabled (for example a
private repo on a free plan), in which case the merger's checks protect only its own merges and
anyone with write access can still merge manually.

## Licence

MIT. Built by [Western Pixel](https://westernpixel.com).

---

<sub>A private-repo variant of this template is maintained separately, adapted for private single-owner
repos. [Get in touch](https://westernpixel.com) to learn more.</sub>
