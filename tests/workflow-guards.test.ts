import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The defects these tests cover are shell and control flow, invisible to review but caught by execution.
// Scripts are extracted from the shipped workflows rather than copied, so a copy cannot rot, and every
// extractor asserts a marker so a renamed step cannot pass vacuously.

const workflow = (name: string) => readFileSync(join(__dirname, "..", ".github", "workflows", name), "utf8");

const scratch: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A minimal child environment, so nothing from the runner running these tests leaks in. */
const childEnv = (env: Record<string, string>) => env as NodeJS.ProcessEnv;

type Step = { name: string; body: string };

function steps(source: string): Step[] {
  const lines = source.split("\n");
  const starts = lines.flatMap((line, i) => (/^\s*- name: /.test(line) ? [i] : []));
  return starts.map((start, i) => ({
    name: lines[start].replace(/^\s*- name: /, "").trim(),
    body: lines.slice(start, starts[i + 1] ?? lines.length).join("\n"),
  }));
}

function extractRunBlock(source: string, stepName: string): string {
  const step = steps(source).find((s) => s.name === stepName);
  if (!step) throw new Error(`Step not found: ${stepName}`);

  const lines = step.body.split("\n");
  const runAt = lines.findIndex((line) => /^\s*run: \|\s*$/.test(line));
  if (runAt === -1) throw new Error(`Step has no block run: ${stepName}`);

  const body = lines.slice(runAt + 1);
  const indent = body.find((line) => line.trim() !== "")?.search(/\S/) ?? 0;
  const script: string[] = [];
  for (const line of body) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    script.push(line.slice(indent));
  }
  return script.join("\n").trimEnd();
}

/** Runs a script the way GitHub runs a default `run:` step: bash -e, no pipefail. */
function runScript(
  script: string,
  options: { cwd?: string; env?: Record<string, string>; bin?: Record<string, string> } = {},
) {
  const dir = tempDir("airlock-run-");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(options.bin ?? {})) writeFileSync(join(bin, name), body, { mode: 0o755 });
  writeFileSync(join(dir, "step.sh"), script);
  const result = spawnSync("bash", ["-e", join(dir, "step.sh")], {
    cwd: options.cwd ?? dir,
    env: childEnv({ PATH: `${bin}:${process.env.PATH}`, HOME: dir, LC_ALL: "C", RUNNER_TEMP: dir, ...options.env }),
    encoding: "utf8",
  });
  return { code: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

describe("audit job fail-closed ordering", () => {
  const auditSteps = steps(workflow("audit.yml"));
  const names = auditSteps.map((s) => s.name);

  // The regeneration resets pnpm-workspace.yaml to base before re-applying fixes, so any step allowed
  // to fail silently between the reset and the change gate can ship a PR that only prunes overrides.
  it("allows exactly one step to fail silently", async () => {
    const failOpen = auditSteps.filter((s) => /^\s*continue-on-error:\s*true/m.test(s.body)).map((s) => s.name);
    expect(failOpen).toEqual(["Re-apply audit fixes"]);
  });

  // The gate audits the lockfile, so it has to run after reconciliation: audit the pre-reconcile
  // lockfile and it can pass while the lockfile the PR actually commits is still vulnerable.
  it("verifies advisories after reconciliation and before the change gate", async () => {
    const fix = names.indexOf("Re-apply audit fixes");
    const align = names.indexOf("Align overlapping override targets");
    expect(align).toBeGreaterThan(fix);
    expect(names.indexOf("Reconcile lockfile with regenerated overrides")).toBeGreaterThan(align);
    const reconcile = names.indexOf("Reconcile lockfile with regenerated overrides");
    const gate = names.indexOf("Fail closed if advisories remain");
    const change = names.indexOf("Check for changes");
    expect(fix).toBeGreaterThan(-1);
    expect(reconcile).toBeGreaterThan(fix);
    expect(gate).toBeGreaterThan(reconcile);
    expect(change).toBeGreaterThan(gate);
  });

  it("runs a real audit at the gate, not another fix", async () => {
    // Pinned to the exact command: anything looser accepts a trailing `|| true`, which would restore
    // the fail-open this gate exists to close. Matched on the run: line so comments cannot satisfy it.
    const gate = auditSteps.find((s) => s.name === "Fail closed if advisories remain");
    expect(gate?.body).toMatch(/^\s*run: pnpm audit --no-optional$/m);
    expect(gate?.body).not.toMatch(/^\s*continue-on-error:/m);
  });
});

/** Runs a workflow step's script in a scratch dir under bash -e, with a recording stub for pnpm. */
function runStep(script: string, files: Record<string, string>, keep: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "airlock-step-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const bin = join(dir, ".bin");
    mkdirSync(bin);
    const record = `{ echo "$*"; grep '^trustLockfile' pnpm-workspace.yaml || echo unset; } > pnpm-called\n`;
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n${record}`, { mode: 0o755 });
    let code = 0;
    try {
      execFileSync("bash", ["-e", "-c", script], {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        stdio: "pipe",
      });
    } catch (error) {
      code = (error as { status: number | null }).status ?? 1;
    }
    const read = (path: string) => {
      try {
        return readFileSync(join(dir, path), "utf8");
      } catch {
        return undefined;
      }
    };
    return { code, files: Object.fromEntries(keep.map((path) => [path, read(path)])) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type WorkflowStep = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
  with?: Record<string, string | number>;
};
type Job = {
  "runs-on": string;
  "timeout-minutes"?: number;
  if?: string;
  needs?: string[];
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  steps: WorkflowStep[];
};
type Workflow = {
  on: Record<string, Record<string, unknown> | null>;
  "run-name"?: string;
  permissions?: Record<string, string>;
  concurrency?: Record<string, unknown>;
  jobs: Record<string, Job>;
};
const parsed = (name: string) => parse(workflow(name)) as Workflow;
const jobs = (name: string) => parsed(name).jobs;

describe("ci.yml", () => {
  const ci = parsed("ci.yml");
  const build = ci.jobs.build;
  const runSteps = build.steps.filter((s) => !s.uses?.startsWith("step-security/harden-runner@"));
  const at = (name: string) => build.steps.findIndex((s) => s.name === name);

  // A skipped build on a title edit would count as a passing required check.
  it("builds PRs into main, main's pushes and exact dispatches, and never on edited", async () => {
    expect(ci.on.pull_request).toEqual({ branches: ["main"], types: ["opened", "synchronize", "reopened"] });
    expect(ci.on.push).toEqual({ branches: ["main"] });
    expect(ci.on.workflow_dispatch).toEqual({
      inputs: { landed: expect.objectContaining({ required: false, type: "string" }) },
    });
    expect(ci["run-name"]).toBe("${{ inputs.landed && format('main-build {0}', inputs.landed) || '' }}");
    expect(ci.concurrency).toEqual({
      group: "ci-${{ github.event.pull_request.number || inputs.landed || github.sha }}",
      "cancel-in-progress": true,
    });
  });

  it("has no merge job and writes nothing in any job", async () => {
    expect(Object.keys(ci.jobs)).toEqual(["build", "preview-e2e", "audit-pr-guard"]);
    const grants = [ci.permissions ?? {}, ...Object.values(ci.jobs).map((job) => job.permissions ?? {})];
    for (const grant of grants) {
      for (const [scope, level] of Object.entries(grant)) expect(level, scope).not.toBe("write");
    }
    expect(grants.some((grant) => Object.keys(grant).length > 0)).toBe(true);
  });

  it("checks out exactly the landed commit and asserts it before the gate", async () => {
    expect(runSteps[0].name).toBe("Assert the dispatched build targets main");
    expect(runSteps[0].if).toBe("inputs.landed != ''");
    const checkout = at("Checkout code");
    expect(build.steps[checkout].with?.ref).toBe("${{ inputs.landed }}");
    const assert = at("Assert the exact landed commit is checked out");
    expect(assert).toBe(checkout + 1);
    expect(build.steps[assert].if).toBe("inputs.landed != ''");
    expect(build.steps[assert].env?.LANDED).toBe("${{ inputs.landed }}");
    expect(at("Install dependencies")).toBeGreaterThan(assert);
  });

  // Extracted inside each test, so a removed step fails its own tests rather than the whole file.
  const targets = () => extractRunBlock(workflow("ci.yml"), "Assert the dispatched build targets main");
  const exact = () => extractRunBlock(workflow("ci.yml"), "Assert the exact landed commit is checked out");
  const landed = "a".repeat(40);

  it("extracted the real dispatch assertions", async () => {
    expect(targets()).toContain("refs/heads/main");
    expect(exact()).toContain("git rev-parse HEAD");
  });

  it("refuses a landed build off main or with a malformed commit", async () => {
    const script = targets();
    expect(runScript(script, { env: { REF: "refs/heads/main", LANDED: landed } }).code).toBe(0);
    expect(runScript(script, { env: { REF: "refs/heads/other", LANDED: landed } }).code).not.toBe(0);
    expect(runScript(script, { env: { REF: "refs/heads/main", LANDED: "main" } }).code).not.toBe(0);
    expect(runScript(script, { env: { REF: "refs/heads/main", LANDED: `${landed}\n` } }).code).not.toBe(0);
  });

  it("refuses a checkout that is not the landed commit", async () => {
    const git = (out: string) => ({ git: `#!/bin/sh\necho ${out}\n` });
    const script = exact();
    expect(runScript(script, { env: { LANDED: landed }, bin: git(landed) }).code).toBe(0);
    expect(runScript(script, { env: { LANDED: landed }, bin: git("b".repeat(40)) }).code).not.toBe(0);
  });
});

describe("audit-pr-guard trust boundaries", () => {
  const ci = jobs("ci.yml");
  const guard = ci["audit-pr-guard"];
  const audit = jobs("audit.yml").regenerate;
  const index = (name: string) => guard.steps.findIndex((s) => s.name === name);
  const REGENERATION = [
    "Reset managed config to base",
    "Natural re-resolve (prunes stale overrides)",
    "Re-apply audit fixes",
    "Raise pnpm past its own advisories",
    "Align overlapping override targets",
    "Reconcile lockfile with regenerated overrides",
    "Fail closed if advisories remain",
  ];

  // github.actor is whoever triggered the run, so it is spoofable and changes when a person reopens a PR.
  it("runs only for the owner's audit branch into main from this repository", async () => {
    expect(guard.if).toContain("github.head_ref == 'automated/audit-fix'");
    expect(guard.if).toContain("github.event.pull_request.base.ref == 'main'");
    expect(guard.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(guard.if).toContain("github.event.pull_request.user.login == github.repository_owner");
    expect(guard.if).not.toContain("github.actor");
  });

  // The guard's authority is that the PR equals what the audit job produces, so both must run the same
  // regeneration: a drifted copy would reproduce something else and block every genuine PR.
  it("reproduces audit.yml's regeneration step for step", async () => {
    const pick = (job: Job) =>
      REGENERATION.map((name) => {
        const step = job.steps.find((s) => s.name === name);
        return { name, run: step?.run, continueOnError: step?.["continue-on-error"] ?? false };
      });
    expect(pick(guard).every((step) => step.run)).toBe(true);
    expect(pick(guard)).toEqual(pick(audit));
    const order = REGENERATION.map(index);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(guard.steps.filter((s) => s["continue-on-error"]).map((s) => s.name)).toEqual(["Re-apply audit fixes"]);
  });

  // Every regeneration input comes from main; the PR is read only as git objects, by the two checks.
  it("regenerates from main and reads the PR only through its own checks", async () => {
    const [main, pr] = guard.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(main.with?.ref).toBe("${{ github.event.pull_request.base.sha }}");
    expect(main.with?.path).toBeUndefined();
    expect(pr.with?.path).toBe("pr");
    expect(pr.with?.["fetch-depth"]).toBe(2);
    expect(String(pr.with?.["sparse-checkout"]).trim().split("\n")).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    const readers = guard.steps.filter((s) => /\bpr\//.test(s.run ?? "") || s.run?.includes("git -C pr"));
    expect(readers.map((s) => s.name)).toEqual([
      "Require the PR to be one commit changing only the dependency files",
      "Require the PR to match main's regeneration",
    ]);
    const scope = index("Require the PR to be one commit changing only the dependency files");
    expect(scope).toBeGreaterThan(guard.steps.indexOf(pr));
    expect(index("Require the PR to match main's regeneration")).toBeGreaterThan(scope);
    expect(index("Require the PR to match main's regeneration")).toBeGreaterThan(
      index("Fail closed if advisories remain"),
    );
    expect(index("Refuse pins inside the quarantine window")).toBeGreaterThan(
      index("Require the PR to match main's regeneration"),
    );
  });

  it("installs the Playwright shell without apt", async () => {
    const install = ci["preview-e2e"].steps.find((s) => s.name === "Install Playwright (Chromium)");
    expect(install?.run).toContain("--only-shell");
    expect(install?.run).not.toContain("--with-deps");
  });

  // ubuntu-latest can move to a new OS release, and so to new apt sources, without a reviewed edit.
  it("pins every runner to an OS release", async () => {
    const all = [
      ...Object.entries(ci),
      ...Object.entries(jobs("audit.yml")),
      ...Object.entries(jobs("auto-merge.yml")),
    ];
    for (const [name, job] of all) expect(job["runs-on"], name).not.toMatch(/-latest$/);
  });
});

/** A real repository at `pr/`: base, then head, each a map of path to content (null: absent). */
function gitFixture(
  base: Record<string, string>,
  head: Record<string, string | null>,
  extra?: (git: Git, repo: string) => void,
) {
  const dir = tempDir("airlock-git-");
  const repo = join(dir, "pr");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git: Git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], { env: childEnv(env), encoding: "utf8" }).trim();
  mkdirSync(repo);
  git("init", "-q");
  const write = (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(repo, path), { force: true });
      else writeFileSync(join(repo, path), content);
    }
    git("add", "-A");
  };
  write(base);
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  write(head);
  extra?.(git, repo);
  git("commit", "-qm", "head", "--allow-empty");
  return { dir, repo, git, base: baseSha, head: git("rev-parse", "HEAD") };
}
type Git = (...args: string[]) => string;

describe("audit-pr-guard git checks", () => {
  const scope = extractRunBlock(
    workflow("ci.yml"),
    "Require the PR to be one commit changing only the dependency files",
  );
  const compare = extractRunBlock(workflow("ci.yml"), "Require the PR to match main's regeneration");
  const quarantine = extractRunBlock(workflow("ci.yml"), "Refuse pins inside the quarantine window");
  const BASE = {
    "package.json": "{}\n",
    "pnpm-lock.yaml": "lock: 1\n",
    "pnpm-workspace.yaml": "trustLockfile: true\n",
  };
  const REGEN = {
    "package.json": "{}\n",
    "pnpm-lock.yaml": "lock: 2\n",
    "pnpm-workspace.yaml": "trustLockfile: true\noverrides: {}\n",
  };
  const RAISED = { ...REGEN, "package.json": '{"packageManager":"pnpm@12.10.0"}\n' };
  const checkScope = (
    fixture: ReturnType<typeof gitFixture>,
    env: Partial<Record<"HEAD_SHA" | "BASE_SHA", string>> = {},
  ) => runScript(scope, { cwd: fixture.dir, env: { HEAD_SHA: fixture.head, BASE_SHA: fixture.base, ...env } }).code;

  it("extracted the real steps, not empty blocks", async () => {
    expect(scope).toContain("git -C pr diff-tree -r -z");
    expect(compare).toContain("git -C pr cat-file blob");
    expect(quarantine).toContain("pnpm install --frozen-lockfile --lockfile-only");
  });

  it("passes one commit on the base that changes only the dependency files", async () => {
    expect(checkScope(gitFixture(BASE, REGEN))).toBe(0);
    expect(checkScope(gitFixture(BASE, RAISED))).toBe(0);
  });

  it("fails when the checkout is not the event's head", async () => {
    expect(checkScope(gitFixture(BASE, REGEN), { HEAD_SHA: "c".repeat(40) })).not.toBe(0);
  });

  it("fails when the head's parent is not the event's base", async () => {
    const fixture = gitFixture(BASE, REGEN);
    expect(checkScope(fixture, { BASE_SHA: fixture.head })).not.toBe(0);
  });

  it("fails a merge commit, even with the base as one parent", async () => {
    const fixture = gitFixture(BASE, REGEN);
    const side = fixture.git("commit-tree", `${fixture.base}^{tree}`, "-p", fixture.base, "-m", "side");
    const merge = fixture.git("commit-tree", "HEAD^{tree}", "-p", fixture.base, "-p", side, "-m", "merge");
    fixture.git("reset", "-q", "--hard", merge);
    expect(checkScope({ ...fixture, head: merge })).not.toBe(0);
  });

  it("fails a changed file outside the dependency files", async () => {
    expect(checkScope(gitFixture(BASE, { ...REGEN, "next.config.ts": "export default {};\n" }))).not.toBe(0);
  });

  it("fails package.json as an executable at the head", async () => {
    const executable = gitFixture(BASE, RAISED, (git) => git("update-index", "--chmod=+x", "package.json"));
    expect(checkScope(executable)).not.toBe(0);
  });

  it("fails a dependency file that is not a 100644 blob at the head", async () => {
    const executable = gitFixture(BASE, REGEN, (git) => git("update-index", "--chmod=+x", "pnpm-lock.yaml"));
    expect(checkScope(executable)).not.toBe(0);
  });

  it("fails a dependency file that is not a 100644 blob at the base", async () => {
    // The head's parent is a commit where pnpm-workspace.yaml is a symlink.
    const fixture = gitFixture(BASE, REGEN, (git, repo) => {
      git("reset", "-q", "--hard", "HEAD");
      rmSync(join(repo, "pnpm-workspace.yaml"));
      symlinkSync("package.json", join(repo, "pnpm-workspace.yaml"));
      git("add", "-A");
      git("commit", "-qm", "link at base");
      writeFileSync(join(repo, ".base"), git("rev-parse", "HEAD"));
      rmSync(join(repo, "pnpm-workspace.yaml"));
      for (const [path, content] of Object.entries(REGEN)) writeFileSync(join(repo, path), content);
      git("add", "pnpm-lock.yaml", "pnpm-workspace.yaml");
    });
    const base = readFileSync(join(fixture.repo, ".base"), "utf8");
    expect(fixture.git("ls-tree", base, "pnpm-workspace.yaml")).toMatch(/^120000 blob /);
    expect(checkScope({ ...fixture, base })).not.toBe(0);
  });

  it("fails a dependency file the PR adds", async () => {
    const base = { "package.json": "{}\n", "pnpm-lock.yaml": "lock: 1\n" };
    expect(checkScope(gitFixture(base, REGEN))).not.toBe(0);
  });

  it("fails pnpm-workspace.yaml as an executable at the head, with the lockfile intact", async () => {
    const executable = gitFixture(BASE, REGEN, (git) => git("update-index", "--chmod=+x", "pnpm-workspace.yaml"));
    expect(checkScope(executable)).not.toBe(0);
  });

  // Each name joins or expands to the two allowed paths if the list is split on whitespace or globbed.
  it("compares whole paths: a name with spaces, a newline or a glob character fails", async () => {
    for (const name of ["pnpm-lock.yaml pnpm-workspace.yaml", "pnpm-lock.yaml\npnpm-workspace.yaml", "pnpm-*.yaml"]) {
      const fixture = gitFixture(BASE, { ...REGEN, [name]: "smuggled\n" });
      // The job's working directory is main's checkout, which holds both dependency files.
      for (const [path, content] of Object.entries(REGEN)) writeFileSync(join(fixture.dir, path), content);
      expect(fixture.git("ls-tree", "-z", "--name-only", "HEAD").split("\0")).toContain(name);
      expect(checkScope(fixture), JSON.stringify(name)).not.toBe(0);
    }
  });

  const regenerated = (fixture: ReturnType<typeof gitFixture>, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(fixture.dir, path), content);
    return runScript(compare, { cwd: fixture.dir }).code;
  };

  it("compares main's regeneration with the PR's committed bytes, not its working tree", async () => {
    const fixture = gitFixture(BASE, REGEN);
    writeFileSync(join(fixture.repo, "pnpm-lock.yaml"), "edited in the working tree only\n");
    expect(regenerated(fixture, REGEN)).toBe(0);
    const stale = gitFixture(BASE, { ...REGEN, "pnpm-lock.yaml": "lock: 3\n" });
    writeFileSync(join(stale.repo, "pnpm-lock.yaml"), REGEN["pnpm-lock.yaml"]);
    expect(regenerated(stale, REGEN)).not.toBe(0);
  });

  it("passes a package.json equal to main's regeneration and fails one a byte off", async () => {
    expect(regenerated(gitFixture(BASE, RAISED), RAISED)).toBe(0);
    const off = { ...RAISED, "package.json": '{"packageManager":"pnpm@12.10.1"}\n' };
    expect(regenerated(gitFixture(BASE, off), RAISED)).not.toBe(0);
  });

  it("fails a PR whose lockfile differs by a single edge", async () => {
    const fixture = gitFixture(BASE, { ...REGEN, "pnpm-lock.yaml": "lock: 2\n# postcss: react@19.3.0\n" });
    expect(regenerated(fixture, REGEN)).not.toBe(0);
  });

  it("fails a PR whose workspace file differs", async () => {
    const fixture = gitFixture(BASE, { ...REGEN, "pnpm-workspace.yaml": "trustLockfile: true\nallowBuilds: {}\n" });
    expect(regenerated(fixture, REGEN)).not.toBe(0);
  });

  it("fails when the PR's file is missing rather than treating it as a match", async () => {
    const fixture = gitFixture(BASE, { ...REGEN, "pnpm-workspace.yaml": null });
    expect(regenerated(fixture, REGEN)).not.toBe(0);
  });

  // trustLockfile is what lets CI skip the release-age check, so the check only runs if it is switched off.
  it("switches trustLockfile off before pnpm verifies release ages", async () => {
    for (const setting of ["trustLockfile: true\n", "trustLockfile: true # skip age re-checks on cold CI\n"]) {
      const run = runStep(quarantine, { "pnpm-workspace.yaml": setting }, ["pnpm-called"]);
      expect(run.code).toBe(0);
      expect(run.files["pnpm-called"]).toBe("install --frozen-lockfile --lockfile-only\ntrustLockfile: false\n");
    }
  });
});

describe("audit.yml's two jobs", () => {
  const audit = jobs("audit.yml");
  const open = audit["open-pr"];
  const actions = (job: Job) =>
    job.steps.flatMap((s) => (s.uses && !s.uses.startsWith("step-security/harden-runner@") ? [s.uses] : []));
  const step = (name: string) => open.steps.findIndex((s) => s.name === name);

  it("gives the job that runs pnpm no secret and no variable", async () => {
    const reference = /\b(secrets|vars)\s*[.[]|github\.token/;
    const { jobs: _, ...shared } = parsed("audit.yml");
    expect(JSON.stringify(audit.regenerate)).not.toMatch(reference);
    expect(JSON.stringify(shared)).not.toMatch(reference);
    expect(audit.regenerate.permissions).toEqual({ contents: "read" });
  });

  it("runs no package manager, and no repo script but the manifest check, in the job that holds the token", async () => {
    const holders = Object.keys(audit).filter((name) => JSON.stringify(audit[name]).includes("AUTOMATION_TOKEN"));
    expect(holders).toEqual(["open-pr"]);
    const check = /^node \.github\/scripts\/raise-pnpm\.mjs --check "\$dir\/package\.json"$/gm;
    expect(open.steps.filter((s) => s.run?.match(check)?.length === 1).map((s) => s.name)).toEqual([
      "Accept only the expected files",
    ]);
    for (const { run } of open.steps) {
      const rest = (run ?? "").replace(check, "");
      // The lookahead lets the dependency file names through.
      expect(rest).not.toMatch(/\b(pnpm|pnpx|npm|npx|node|corepack|yarn)\b(?![-.\w])/);
      expect(rest).not.toContain(".github/scripts");
    }
    expect(actions(open).map((uses) => uses.split("@")[0])).toEqual([
      "actions/checkout",
      "actions/download-artifact",
      "peter-evans/create-pull-request",
    ]);
  });

  it("opens the PR after every successful regeneration, and only on main", async () => {
    expect([open.needs].flat()).toEqual(["regenerate"]);
    for (const job of Object.values(audit)) expect(job.if).toBe("github.ref == 'refs/heads/main'");
  });

  // A revoked token has to fail on a day with no change too.
  it("asserts the token whether or not anything changed", async () => {
    const assertions = open.steps.filter((s) => s.name?.startsWith("Assert "));
    expect(assertions.map((s) => s.name)).toContain("Assert AUTOMATION_TOKEN is valid");
    for (const assertion of assertions) expect(assertion.if, assertion.name).toBeUndefined();
    const changed = "needs.regenerate.outputs.changed == 'true'";
    for (const gated of open.steps.slice(step("Checkout code"))) expect(gated.if, gated.name).toBe(changed);
    expect(audit.regenerate).toHaveProperty("outputs.changed", "${{ steps.changes.outputs.changed }}");
  });

  it("checks the download before the PR takes exactly the three files", async () => {
    const download = open.steps.findIndex((s) => s.uses?.startsWith("actions/download-artifact@"));
    const create = open.steps.findIndex((s) => s.uses?.startsWith("peter-evans/create-pull-request@"));
    expect(step("Accept only the expected files")).toBeGreaterThan(download);
    expect(create).toBeGreaterThan(step("Accept only the expected files"));
    expect(download).toBeGreaterThan(step("Checkout code"));
    expect(String(open.steps[create].with?.["add-paths"]).trim().split("\n")).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
  });

  const DEPENDENCIES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];

  const pinned = (pin: string, build = "next build") =>
    `{\n  "scripts": { "build": "${build}" },\n  "packageManager": "${pin}"\n}\n\n`;
  const PINNED = pinned("pnpm@12.6.0");
  const RAISED = pinned("pnpm@12.10.0");
  const OLD = [PINNED, "old\n", "old\n"];

  /** The staging step's own output, altered by `tamper`, then the check over a checkout of old files. */
  function accept(tamper?: (dir: string) => void, times: unknown = { "12.10.0": "2026-01-01T00:00:00.000Z" }) {
    const root = tempDir("airlock-artifact-");
    const [source, checkout, temp] = ["source", "checkout", "temp"].map((name) => join(root, name));
    for (const dir of [source, checkout, temp]) mkdirSync(dir);
    for (const name of DEPENDENCIES) {
      const manifest = name === "package.json";
      writeFileSync(join(source, name), manifest ? RAISED : `new ${name} $(touch ran)\n`);
      writeFileSync(join(checkout, name), manifest ? PINNED : "old\n", { mode: 0o640 });
    }
    writeFileSync(join(temp, "pr-body.md"), "body\n");
    // The real check runs, with only the registry's answer replaced.
    cpSync(join(__dirname, "..", ".github", "scripts"), join(checkout, ".github", "scripts"), { recursive: true });
    writeFileSync(join(checkout, "pnpm-workspace.base.yaml"), "minimumReleaseAge: 1440\n");
    const stub = join(root, "registry.mjs");
    writeFileSync(
      stub,
      `globalThis.fetch = async () => ({ ok: true, json: async () => ({ time: ${JSON.stringify(times)} }) });\n`,
    );
    const env = { RUNNER_TEMP: temp, NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` };
    const run = (name: string, cwd: string) => runScript(extractRunBlock(workflow("audit.yml"), name), { cwd, env });
    expect(run("Stage the PR files", source).code).toBe(0);
    tamper?.(join(temp, "audit-pr"));
    const { code, output } = run("Accept only the expected files", checkout);
    const files = DEPENDENCIES.map((name) => readFileSync(join(checkout, name), "utf8"));
    const modes = DEPENDENCIES.map((name) => statSync(join(checkout, name)).mode & 0o777);
    return { code, output, files, modes, ran: existsSync(join(checkout, "ran")) };
  }

  it("copies the three files over the checkout's, keeping their mode", async () => {
    const result = accept();
    expect(result.code).toBe(0);
    expect(result.files).toEqual([
      RAISED,
      "new pnpm-lock.yaml $(touch ran)\n",
      "new pnpm-workspace.yaml $(touch ran)\n",
    ]);
    expect(result.modes).toEqual([0o640, 0o640, 0o640]);
    expect(result.ran).toBe(false);
    expect(result.output).not.toContain("new ");
  });

  const manifest = (text: string) => (dir: string) => writeFileSync(join(dir, "package.json"), text);

  it("accepts an unchanged package.json", async () => {
    const result = accept(manifest(PINNED));
    expect(result.code).toBe(0);
    expect(result.files[0]).toBe(PINNED);
  });

  it("refuses a pin still inside the release-age wait, or one the registry does not date", async () => {
    for (const times of [{ "12.10.0": new Date().toISOString() }, {}]) {
      const result = accept(undefined, times);
      expect(result.code).not.toBe(0);
      expect(result.files).toEqual(OLD);
    }
  });

  const at = (dir: string, name: string) => join(dir, name);
  it.each<[string, (dir: string) => void]>([
    ["a missing file", (dir) => rmSync(at(dir, "pnpm-lock.yaml"))],
    ["an extra file", (dir) => writeFileSync(at(dir, "next.config.ts"), "x\n")],
    ["a hidden extra file", (dir) => writeFileSync(at(dir, ".npmrc"), "x\n")],
    [
      "a symlink",
      (dir) => {
        rmSync(at(dir, "package.json"));
        symlinkSync(at(dir, "pr-body.md"), at(dir, "package.json"));
      },
    ],
    [
      "a directory in place of a file",
      (dir) => {
        rmSync(at(dir, "package.json"));
        mkdirSync(at(dir, "package.json"));
      },
    ],
    ["an empty file", (dir) => writeFileSync(at(dir, "pnpm-workspace.yaml"), "")],
    ["a changed script with the pin as it was", manifest(pinned("pnpm@12.6.0", "touch ran"))],
    ["a changed script beside a raised pin", manifest(pinned("pnpm@12.10.0", "touch ran"))],
    ["a package.json that differs only in its final newline", manifest(RAISED.trimEnd())],
    ["a lower pin", manifest(pinned("pnpm@12.5.9"))],
    ["a pin in another major", manifest(pinned("pnpm@13.0.0"))],
    ["a pin with a hash", manifest(pinned("pnpm@12.10.0+sha512.abc"))],
    ["another package manager", manifest(pinned("yarn@12.10.0"))],
    ["a package.json that is not JSON", manifest("{")],
  ])("refuses %s and writes nothing", async (_, tamper) => {
    const result = accept(tamper);
    expect(result.code).not.toBe(0);
    expect(result.files).toEqual(OLD);
  });
});

describe("audit.yml and dependabot.yml", () => {
  it("gives every npm update a default cooldown", async () => {
    const config = parse(readFileSync(join(__dirname, "..", ".github", "dependabot.yml"), "utf8")) as {
      updates: { "package-ecosystem": string; cooldown?: Record<string, number> }[];
    };
    const npm = config.updates.find((u) => u["package-ecosystem"] === "npm");
    expect(npm?.cooldown?.["default-days"]).toBe(7);
  });
});

// ---- The merger: auto-merge.yml, run step by step against a stubbed `gh api` and the real jq.

const merger = parsed("auto-merge.yml");
const sweepJob = merger.jobs.sweep;

describe("auto-merge.yml structure", () => {
  const source = workflow("auto-merge.yml");

  it("wakes on CI completion and a schedule, with nothing granted at the top", async () => {
    expect(merger.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"] });
    expect(merger.on.schedule).toHaveLength(1);
    expect(Object.keys(merger.on).sort()).toEqual(["schedule", "workflow_run"]);
    expect(merger.permissions).toEqual({});
    expect(merger.concurrency).toEqual({ group: "auto-merge", "cancel-in-progress": false });
    expect(Object.keys(merger.jobs)).toEqual(["sweep"]);
    expect(sweepJob.permissions).toEqual({
      contents: "write",
      "pull-requests": "read",
      actions: "write",
      issues: "write",
    });
    expect(sweepJob["timeout-minutes"]).toBeLessThanOrEqual(15);
  });

  it("filters wake-ups to main's builds and the bot branches", async () => {
    for (const part of [
      "github.event_name == 'schedule'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.event == 'workflow_dispatch'",
      "startsWith(github.event.workflow_run.head_branch, 'dependabot/')",
      "github.event.workflow_run.head_branch == 'automated/audit-fix'",
    ]) {
      expect(sweepJob.if).toContain(part);
    }
  });

  it("runs no checkout and no action but harden-runner, first", async () => {
    sweepJob.steps.forEach((step, i) => {
      if (step.uses) {
        expect(step.uses).toMatch(/^step-security\/harden-runner@[0-9a-f]{40}$/);
        expect(i).toBe(0);
      }
    });
    expect(source).not.toContain("actions/checkout");
  });

  it("runs the sweep's steps in order, each reading event values only through env", async () => {
    const run = sweepJob.steps.filter((s) => s.run);
    expect(run.map((s) => s.name)).toEqual([
      "Write the helpers",
      "Pause check",
      "Find or open the merge record",
      "Resolve the merge record",
      "Tip gate",
      "Find candidates",
      "Check each candidate",
      "Merge",
    ]);
    for (const step of run) expect(step.run).not.toContain("${{");
    const record = run.find((s) => s.id === "record");
    expect(record?.env).toEqual({ AIRLOCK_RECORD_ISSUE: "${{ vars.AIRLOCK_RECORD_ISSUE }}" });
  });

  // The default shell has no pipefail: a failed gh piped into jq reads as an empty, passing answer.
  it("never pipes an API call and never uses gh's own jq", async () => {
    const calls = source.split("\n").filter((line) => /\bgh api\b|\bapi(_status)? (GET|POST|PATCH|PUT)\b/.test(line));
    expect(calls.length).toBeGreaterThan(20);
    for (const line of calls) {
      expect(line.replace(/\|\|/g, ""), line).not.toContain("|");
      expect(line).not.toMatch(/--jq|\s-q\s/);
    }
  });
});

type Answer = { status: number | "none"; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
type Fields = Record<string, string>;
type Json = Record<string, unknown>;

// Routes on method and endpoint to fixture files, logs every call, and keeps the record issue's body.
const GH_STUB = String.raw`#!/usr/bin/env bash
fix="$GH_FIXTURE"
[ "$1" = api ] || { echo "stub: only gh api is stubbed" >&2; exit 2; }
shift
method=GET include=no paginate=no endpoint='' fields='' new_body='' record_post=no
while [ $# -gt 0 ]; do
  case "$1" in
    -i | --include) include=yes ;;
    --paginate) paginate=yes ;;
    -X | --method) method="$2"; shift ;;
    -f | -F | --raw-field | --field)
      fields="$fields $(printf '%s' "$2" | tr '\n' '|')"
      case "$2" in
        body=*) new_body="$(printf '%s' "$2" | sed '1s/^body=//')" ;;
      esac
      shift
      ;;
    -*) echo "stub: unsupported flag $1" >&2; exit 2 ;;
    *) [ -z "$endpoint" ] || { echo "stub: two endpoints" >&2; exit 2; }; endpoint="$1" ;;
  esac
  shift
done
case "$new_body" in '<!-- airlock-record -->'*) record_post=yes ;; esac
key="$method $endpoint"
printf '%s%s\n' "$key" "$fields" >> "$fix/calls.log"
record() { jq -n --rawfile body "$fix/record.body" '{number: 7, state: "open", user: {login: "github-actions[bot]"}, body: $body}'; }
reply() {
  [ "$include" = no ] || printf 'HTTP/2.0 %s Stub\r\nContent-Type: application/json\r\n\r\n' "$1"
  printf '%s\n' "$2"
  [ "$1" -lt 400 ] || exit 1
  exit 0
}
if [ "$key" = 'PATCH repos/o/r/issues/7' ] || { [ "$key" = 'POST repos/o/r/issues' ] && [ "$record_post" = yes ]; }; then
  printf '%s' "$new_body" > "$fix/record.body"
  reply 200 "$(record)"
fi
name="$(printf '%s' "$key" | tr '/ ' '~_')"
count=$(( $(cat "$fix/counts/$name" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$fix/counts/$name"
file="$fix/routes/$name.$count"
[ -e "$file" ] || file="$fix/routes/$name"
if [ -e "$file" ]; then
  # A route's lines are its pages: without --paginate, only the first is served.
  {
    IFS= read -r status
    if [ "$paginate" = yes ]; then body="$(cat)"; else IFS= read -r body || true; fi
  } < "$file"
  if [ -d "$fix/on/$name" ]; then
    for next in "$fix/on/$name"/*; do
      route="$(basename "$next")"
      rm -f "$fix/routes/$route".* "$fix/counts/$route"
      mv "$next" "$fix/routes/$route"
    done
    rmdir "$fix/on/$name"
  fi
  [ "$status" != none ] || { echo "stub: no answer" >&2; exit 1; }
  reply "$status" "$body"
fi
[ "$key" != 'GET repos/o/r/issues/7' ] || [ ! -e "$fix/record.body" ] || reply 200 "$(record)"
touch "$fix/unrouted"
echo "stub: no route for $key" >&2
exit 1
`;

const sha = (label: string) => createHash("sha1").update(label).digest("hex");
const T = sha("tip");
const H = sha("head");
const L = sha("landed");
const X = sha("elsewhere");

// Every fixture commit carries this committer date; the pusher sets it, so no listing may depend on it.
const COMMITTED = "2026-11-20T09:00:00Z";

const E = {
  paused: "repos/o/r/issues?labels=airlock-paused&state=open&per_page=100",
  botIssues: "repos/o/r/issues?creator=github-actions%5Bbot%5D&state=all&per_page=100",
  tip: "repos/o/r/commits/main",
  commit: (s: string) => `repos/o/r/commits/${s}`,
  workflow: "repos/o/r/actions/workflows/ci.yml",
  pushRuns: (s: string) => `repos/o/r/actions/workflows/11/runs?head_sha=${s}&event=push&branch=main&per_page=100`,
  dispatchRuns: "repos/o/r/actions/workflows/11/runs?event=workflow_dispatch&branch=main&per_page=100",
  jobs: (id: number, attempt = 1) => `repos/o/r/actions/runs/${id}/attempts/${attempt}/jobs`,
  pulls: "repos/o/r/pulls?state=open&base=main&sort=created&direction=asc&per_page=100",
  pr: (n: number) => `repos/o/r/pulls/${n}`,
  prRuns: (s: string) => `repos/o/r/actions/workflows/11/runs?head_sha=${s}&event=pull_request`,
  events: (n: number) => `repos/o/r/issues/${n}/events?per_page=100`,
  compare: (b: string, h: string) => `repos/o/r/compare/${b}...${h}`,
  tree: (s: string) => `repos/o/r/git/trees/${s}`,
  prCommits: (n: number) => `repos/o/r/pulls/${n}/commits`,
  merge: (n: number) => `repos/o/r/pulls/${n}/merge`,
  dispatch: "repos/o/r/actions/workflows/ci.yml/dispatches",
  auditDispatch: "repos/o/r/actions/workflows/audit.yml/dispatches",
  issues: "repos/o/r/issues",
  issue: (n: number) => `repos/o/r/issues/${n}`,
};

class World {
  routes = new Map<string, Answer[]>();
  triggers = new Map<string, Map<string, Answer>>();
  record: Fields | undefined = { state: "idle" };
  /** The AIRLOCK_RECORD_ISSUE repository variable; the stub serves the record as #7. */
  recordIssue = "7";
  /** GITHUB_RUN_ATTEMPT: a re-run keeps GITHUB_RUN_ID and raises this. */
  runAttempt = "1";
  on(key: string, ...answers: Answer[]) {
    this.routes.set(key, answers);
    return this;
  }
  get(endpoint: string, ...bodies: unknown[]) {
    return this.on(`GET ${endpoint}`, ...bodies.map(ok));
  }
  /** Once `trigger` is called, `key` answers `answer` from then on. */
  after(trigger: string, key: string, answer: Answer) {
    const set = this.triggers.get(trigger) ?? new Map<string, Answer>();
    set.set(key, answer);
    this.triggers.set(trigger, set);
    return this;
  }
}

type Lane = "dependabot" | "audit";
const commit = (s: string, ...parents: string[]) => ({
  sha: s,
  parents: parents.map((p) => ({ sha: p })),
  commit: { committer: { date: COMMITTED } },
});
const run = (fields: Json) => ({
  workflow_id: 11,
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  created_at: "2026-11-20T10:00:00Z",
  run_started_at: "2026-11-20T10:00:00Z",
  repository: { full_name: "o/r" },
  head_repository: { full_name: "o/r" },
  pull_requests: [],
  ...fields,
});
const pushRun = (s: string, fields: Json) =>
  run({ event: "push", head_sha: s, display_title: "chore: a commit", ...fields });
const dispatchRun = (s: string, fields: Json) =>
  run({ event: "workflow_dispatch", head_sha: T, display_title: `main-build ${s}`, ...fields });
const jobsOf = (...jobs: [string, string][]) => ({
  total_count: jobs.length,
  jobs: jobs.map(([name, conclusion]) => ({ name, status: "completed", conclusion })),
});
const at = (minutes: number) => `2026-11-20T10:${String(minutes).padStart(2, "0")}:00Z`;
const runs = (...list: Json[]) => ({ total_count: list.length, workflow_runs: list });

const pr = (lane: Lane, fields: Json = {}) => ({
  number: 5,
  state: "open",
  merged: false,
  merge_commit_sha: sha("test-merge"),
  created_at: "2026-11-19T09:00:00Z",
  user:
    lane === "dependabot"
      ? { login: "dependabot[bot]", type: "Bot", id: 49699333 }
      : { login: "o", type: "User", id: 1 },
  head: {
    sha: H,
    ref: lane === "dependabot" ? "dependabot/npm_and_yarn/npm-minor-patch-1a2b3c" : "automated/audit-fix",
    repo: { full_name: "o/r" },
  },
  base: { ref: "main", sha: T, repo: { full_name: "o/r" } },
  ...fields,
});
const prRun = (id: number, fields: Json = {}, number = 5, baseRef = "main") =>
  run({
    id,
    event: "pull_request",
    head_sha: H,
    head_branch: "dependabot/npm_and_yarn/npm-minor-patch-1a2b3c",
    display_title: "build(deps): bump the npm-minor-patch group",
    pull_requests: [
      {
        number,
        head: { ref: "x", sha: H },
        base: { ref: baseRef, sha: T, repo: { url: "https://api.github.com/repos/o/r" } },
      },
    ],
    ...fields,
  });
const entry = (name: string, ...types: string[]) =>
  [`- dependency-name: ${name}`, "  dependency-version: 1.2.3", "  dependency-type: direct:production"]
    .concat(
      types.map((type) => `  update-type: ${type}`),
      ["  dependency-group: npm-minor-patch"],
    )
    .join("\n");
const dependabotMessage = (...entries: string[]) =>
  [
    "build(deps): bump the npm-minor-patch group with 2 updates",
    "",
    "Bumps the npm-minor-patch group with 2 updates: next and react.",
    "",
    "---",
    "updated-dependencies:",
    ...entries,
    "...",
    "",
    "Signed-off-by: dependabot[bot] <support@github.com>",
  ].join("\n");
const PATCH = "version-update:semver-patch";
const MINOR = "version-update:semver-minor";
const headCommit = (lane: Lane, parent: string, fields: Json = {}, message?: string) => ({
  sha: H,
  parents: [{ sha: parent }],
  author: lane === "dependabot" ? { login: "dependabot[bot]", id: 49699333, type: "Bot" } : { login: "o", id: 1 },
  committer: lane === "dependabot" ? { login: "web-flow", id: 19864447 } : { login: "o", id: 1 },
  commit: {
    message:
      message ??
      (lane === "dependabot" ? dependabotMessage(entry("next", PATCH), entry("react", MINOR)) : "fix: audit"),
    verification: lane === "dependabot" ? { verified: true, reason: "valid" } : { verified: false, reason: "unsigned" },
  },
  ...fields,
});
const modified = (filename: string) => ({ filename, status: "modified" });
const tree = (modes: Fields = {}) => ({
  sha: sha("tree"),
  truncated: false,
  tree: ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
    .map((path) => ({ path, mode: modes[path] ?? "100644", type: "blob" }))
    .concat([{ path: "app", mode: "040000", type: "tree" }]),
});

/** Main's tip verified by its push run, and one eligible PR #5 at head H waiting in the given lane. */
function world(lane: Lane = "dependabot", tip = T) {
  const w = new World();
  w.get(E.paused, []);
  w.get(E.workflow, { id: 11, path: ".github/workflows/ci.yml" });
  w.get(E.tip, commit(tip, sha("before")));
  w.get(E.commit(tip), commit(tip, sha("before")));
  w.get(E.pushRuns(tip), runs(pushRun(tip, { id: 100 })));
  w.get(E.jobs(100), jobsOf(["build", "success"]));
  w.get(E.dispatchRuns, runs());
  w.get(E.pulls, [pr(lane), { ...pr(lane), number: 9, head: { ...pr(lane).head, ref: "feature/x" } }]);
  w.get(E.pr(5), pr(lane));
  w.get(E.prRuns(H), runs(prRun(200)));
  w.get(
    E.jobs(200),
    jobsOf(
      ["build", "success"],
      ["preview-e2e", "success"],
      ["audit-pr-guard", lane === "audit" ? "success" : "skipped"],
    ),
  );
  w.get(E.events(5), [{ event: "labeled", created_at: at(1) }]);
  const files = lane === "audit" ? ["pnpm-lock.yaml", "pnpm-workspace.yaml"] : ["package.json", "pnpm-lock.yaml"];
  w.get(E.compare(tip, H), { status: "ahead", merge_base_commit: { sha: tip }, files: files.map(modified) });
  w.get(E.tree(tip), tree());
  w.get(E.tree(H), tree());
  w.get(E.prCommits(5), [headCommit(lane, tip)]);
  // A merge lands L on main: from then on the PR reads merged and main's tip is L.
  w.on(`PUT ${E.merge(5)}`, ok({ merged: true, sha: L, message: "Pull Request successfully merged" }));
  w.after(`PUT ${E.merge(5)}`, `GET ${E.pr(5)}`, ok(pr(lane, { state: "closed", merged: true, merge_commit_sha: L })));
  w.after(`PUT ${E.merge(5)}`, `GET ${E.tip}`, ok(commit(L, tip)));
  w.get(E.commit(L), commit(L, tip));
  w.get(E.pushRuns(L), runs());
  w.on(`POST ${E.dispatch}`, { status: 204, body: "" });
  w.on(`POST ${E.auditDispatch}`, { status: 204, body: "" });
  w.get(E.botIssues, []);
  w.on(`POST ${E.issues}`, ok({ number: 77, state: "open" }));
  return w;
}

const RECORD_KEYS = [
  "state",
  "attempted",
  "pr",
  "head",
  "base",
  "lane",
  "landed",
  "receipt",
  "incident_id",
  "incident_issue",
  "build_sha",
  "build_dispatches",
  "build_dispatched_at",
  "last",
];
const MARKER = "<!-- airlock-record -->";
const recordBody = (fields: Fields) => {
  const all: Fields = { state: "idle", attempted: "no", ...fields };
  return [MARKER, "```", ...RECORD_KEYS.map((key) => (all[key] ? `${key}: ${all[key]}` : `${key}:`)), "```"].join("\n");
};
/** An API timestamp the given number of minutes before now. */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A build reservation dispatched the given number of minutes ago. */
const reserved = (s: string, dispatches: number, minutesAgo: number): Fields => ({
  build_sha: s,
  build_dispatches: String(dispatches),
  build_dispatched_at: ago(minutesAgo),
});
const blankRecord = Object.fromEntries(RECORD_KEYS.map((k) => [k, ""]));
const botIssue = (number: number, fields: Json = {}) => ({
  number,
  state: "open",
  title: "An issue",
  body: "",
  user: { login: "github-actions[bot]" },
  ...fields,
});
const merging = (fields: Fields = {}) => ({
  state: "merging",
  attempted: "yes",
  pr: "5",
  head: H,
  base: T,
  lane: "dependabot",
  ...fields,
});
const landedRecord = (fields: Fields = {}) => ({ ...merging(), state: "landed", landed: L, receipt: "pr", ...fields });
const incidentRecord = (fields: Fields = {}) => ({
  ...landedRecord(),
  state: "incident",
  incident_id: `${L}-build-red-41-1`,
  incident_issue: "77",
  ...fields,
});

const routeName = (key: string) => key.replace(/[/ ]/g, (c) => (c === "/" ? "~" : "_"));
const answerText = (a: Answer) => `${a.status}\n${typeof a.body === "string" ? a.body : JSON.stringify(a.body)}`;

type Sweep = {
  code: number;
  output: string;
  outputs: Record<string, Fields>;
  calls: string[];
  record: Fields;
  unrouted: boolean;
  dir: string;
};

/** Runs a script under bash -e without blocking, so sweeps can run concurrently. */
function bash(file: string, env: Record<string, string>) {
  return new Promise<{ status: number; output: string }>((resolve) => {
    const child = spawn("bash", ["-e", file], { env: childEnv(env) });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("close", (status) => resolve({ status: status ?? 1, output }));
  });
}

async function sweep(w: World, dir?: string): Promise<Sweep> {
  const root = dir ?? tempDir("airlock-sweep-");
  if (!dir) {
    for (const sub of ["bin", "runner"]) mkdirSync(join(root, sub));
    writeFileSync(join(root, "bin", "gh"), GH_STUB, { mode: 0o755 });
  }
  for (const sub of ["routes", "counts", "on"]) {
    rmSync(join(root, sub), { recursive: true, force: true });
    mkdirSync(join(root, sub));
  }
  for (const [key, answers] of w.routes) {
    answers.forEach((answer, i) => {
      const file = i === answers.length - 1 ? routeName(key) : `${routeName(key)}.${i + 1}`;
      writeFileSync(join(root, "routes", file), answerText(answer));
    });
  }
  for (const [trigger, set] of w.triggers) {
    mkdirSync(join(root, "on", routeName(trigger)));
    for (const [key, answer] of set)
      writeFileSync(join(root, "on", routeName(trigger), routeName(key)), answerText(answer));
  }
  if (w.record) writeFileSync(join(root, "record.body"), recordBody(w.record));
  writeFileSync(join(root, "calls.log"), "");
  rmSync(join(root, "unrouted"), { force: true });

  const outputs: Record<string, Fields> = {};
  const value = (expression: string) => {
    const step = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(expression);
    if (step) return outputs[step[1]]?.[step[2]] ?? "";
    const context: Fields = {
      "github.token": "token",
      "github.repository": "o/r",
      "github.repository_owner": "o",
      "vars.AIRLOCK_RECORD_ISSUE": w.recordIssue,
    };
    if (expression in context) return context[expression];
    throw new Error(`Unhandled expression: ${expression}`);
  };
  const expand = (env: Fields = {}) =>
    Object.fromEntries(
      Object.entries(env).map(([k, v]) => [k, String(v).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, e: string) => value(e))]),
    );
  let output = "";
  let code = 0;
  for (const step of sweepJob.steps) {
    if (!step.run) continue;
    if (step.if) {
      const gate = /^steps\.([\w-]+)\.outputs\.go == 'true'$/.exec(step.if.trim());
      if (!gate) throw new Error(`Unhandled condition: ${step.if}`);
      if (outputs[gate[1]]?.go !== "true") continue;
    }
    writeFileSync(join(root, "step.sh"), step.run);
    writeFileSync(join(root, "output"), "");
    const result = await bash(join(root, "step.sh"), {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      HOME: root,
      GH_FIXTURE: root,
      RUNNER_TEMP: join(root, "runner"),
      GITHUB_RUN_ID: "4242",
      GITHUB_RUN_ATTEMPT: w.runAttempt,
      GITHUB_OUTPUT: join(root, "output"),
      ...expand(sweepJob.env),
      ...expand(step.env),
    });
    output += `--- ${step.name}\n${result.output}`;
    const lines = readFileSync(join(root, "output"), "utf8").split("\n").filter(Boolean);
    outputs[step.id ?? ""] = Object.fromEntries(
      lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    if (result.status !== 0) {
      code = result.status ?? 1;
      break;
    }
  }
  const body = existsSync(join(root, "record.body")) ? readFileSync(join(root, "record.body"), "utf8") : "";
  const record = Object.fromEntries(
    body.split("\n").flatMap((line) => {
      const m = /^([a-z_]+):(?: (.*))?$/.exec(line);
      return m ? [[m[1], m[2] ?? ""]] : [];
    }),
  );
  return {
    code,
    output,
    outputs,
    calls: readFileSync(join(root, "calls.log"), "utf8").split("\n").filter(Boolean),
    record,
    unrouted: existsSync(join(root, "unrouted")),
    dir: root,
  };
}

const merges = (s: Sweep) => s.calls.filter((c) => c.startsWith("PUT "));
const ciDispatches = (s: Sweep) => s.calls.filter((c) => c.startsWith(`POST ${E.dispatch}`));
const auditDispatches = (s: Sweep) => s.calls.filter((c) => c.startsWith(`POST ${E.auditDispatch}`));
const pauseIssues = (s: Sweep) =>
  s.calls.filter((c) => c.startsWith(`POST ${E.issues} `) && c.includes("labels[]=airlock-paused"));
const dispatchOf = (s: string) => `POST ${E.dispatch} ref=main inputs[landed]=${s}`;
const mergeOf = (s: string) => `PUT ${E.merge(5)} sha=${s} merge_method=squash`;
const expectRouted = (s: Sweep) => expect(s.unrouted, s.output).toBe(false);

/** Not eligible: a notice, exit 0, the PR left open and no merge call. */
async function expectLeftOpen(w: World, reason: RegExp) {
  const s = await sweep(w);
  expect(s.code, s.output).toBe(0);
  expect(merges(s)).toEqual([]);
  expect(s.record.state).toBe("idle");
  expect(s.output).toMatch(reason);
  expectRouted(s);
}

describe("merger helpers", () => {
  const script = extractRunBlock(workflow("auto-merge.yml"), "Write the helpers");
  const heredoc = /<<'AIRLOCK'\n([\s\S]*?)\nAIRLOCK$/m.exec(script)?.[1] ?? "";
  const helperDir = tempDir("airlock-helpers-");
  writeFileSync(join(helperDir, "airlock.sh"), heredoc);
  const call = (code: string, env: Fields = {}) => runScript(`source ./airlock.sh\n${code}`, { env, cwd: helperDir });

  it("extracted the real helpers", async () => {
    expect(heredoc).toContain("airlock-helpers");
    expect(heredoc).toContain("merge_candidate()");
  });

  it("parses only a well-formed record", async () => {
    const parses = (body: string) =>
      call('record_parse "$BODY" || { echo "$RECORD_ERROR"; exit 1; }', { BODY: body }).code;
    expect(parses(recordBody({}))).toBe(0);
    expect(parses(recordBody(merging()))).toBe(0);
    expect(parses(`${recordBody(landedRecord())}\n\n`)).toBe(0);
    expect(parses(recordBody(reserved(T, 3, 5)))).toBe(0);
    expect(parses(recordBody({}).replace(`${MARKER}\n`, ""))).not.toBe(0);
    expect(parses(recordBody({}).replace("```\n", ""))).not.toBe(0);
    expect(parses(recordBody(landedRecord({ receipt: "" })))).not.toBe(0);
    expect(parses(recordBody(merging({ receipt: "pr" })))).not.toBe(0);
    expect(parses(recordBody({ ...reserved(T, 3, 5), build_dispatched_at: "" }))).not.toBe(0);
    expect(parses(recordBody(reserved(T, 4, 5)))).not.toBe(0);
    expect(parses(recordBody({}).replace("last:", "last:\nlast:"))).not.toBe(0);
    expect(parses(recordBody({}).replace("last:", "next:"))).not.toBe(0);
    expect(parses(recordBody({}).replace("last:\n", ""))).not.toBe(0);
    expect(parses(`${recordBody({})}\nnote`)).not.toBe(0);
    expect(parses(recordBody({ pr: "5" }))).not.toBe(0);
    expect(parses(recordBody(merging({ head: "main" })))).not.toBe(0);
    expect(parses(recordBody({ state: "done" }))).not.toBe(0);
  });

  it("writes a record that parses back to the same fields", async () => {
    const out = call(
      'R_state=landed R_attempted=yes R_pr=5 R_head="$H" R_base="$B" R_lane=audit R_landed="$L" R_receipt=pr R_last=; record_body',
      {
        H,
        B: T,
        L,
      },
    );
    expect(out.output.trimEnd()).toBe(recordBody(landedRecord({ lane: "audit" })));
  });

  it("passes only named entries with exactly one minor or patch update type", async () => {
    const updates = (message: string) => call('awk "$UPDATES_AWK" <<<"$MESSAGE"', { MESSAGE: message });
    expect(updates(dependabotMessage(entry("next", PATCH), entry("react", MINOR)))).toEqual({ code: 0, output: "" });
    const refused = (message: string, reason: RegExp) => {
      const out = updates(message);
      expect(out.code, message).not.toBe(0);
      expect(out.output).toMatch(reason);
    };
    refused(dependabotMessage(entry("next", PATCH, MINOR), entry("react")), /entry 1 has 2 update-type lines/);
    refused(dependabotMessage(entry("next", PATCH), entry("react")), /entry 2 has 0 update-type lines/);
    refused(dependabotMessage(entry("next", "")), /blank update-type/);
    refused(dependabotMessage(entry("", PATCH)), /blank dependency-name/);
    refused(dependabotMessage(entry("next", `${PATCH} junk`)), /entry 1 is version-update:semver-patch junk/);
    refused(dependabotMessage(entry("next", `${MINOR}x`)), /is version-update:semver-minorx/);
    refused(dependabotMessage(entry("next", "version-update:semver-")), /is version-update:semver-$/m);
    refused(dependabotMessage(), /lists nothing/);
    refused(dependabotMessage(entry("next", PATCH)).replace("\n...", ""), /missing or unterminated/);
    refused("chore: no metadata", /missing or unterminated/);
  });
});

describe("merger sweep", { timeout: 60_000, concurrent: true }, () => {
  it("merges an eligible Dependabot PR at exactly its head, recording first, then builds what landed", async () => {
    const s = await sweep(world());
    expect(s.code, s.output).toBe(0);
    expectRouted(s);
    expect(merges(s)).toEqual([mergeOf(H)]);
    expect(ciDispatches(s)).toEqual([dispatchOf(L)]);
    expect(s.record).toMatchObject({
      state: "landed",
      pr: "5",
      head: H,
      base: T,
      lane: "dependabot",
      landed: L,
      receipt: "response",
      build_sha: L,
      build_dispatches: "1",
    });
    const index = (match: (c: string) => boolean, from = 0) => s.calls.findIndex((c, i) => i >= from && match(c));
    const patch = (text: string) => (c: string) => c.startsWith(`PATCH ${E.issue(7)}`) && c.includes(text);
    const attempted = index(patch("state: merging|attempted: yes"));
    const reread = index((c) => c === `GET ${E.pr(5)}`, attempted);
    const tipReread = index((c) => c === `GET ${E.tip}`, attempted);
    const put = index((c) => c.startsWith("PUT "));
    expect(attempted).toBeGreaterThan(-1);
    expect(s.calls.filter(patch("state: merging"))).toHaveLength(1);
    expect(reread).toBeGreaterThan(attempted);
    expect(tipReread).toBeGreaterThan(attempted);
    expect(put).toBe(Math.max(reread, tipReread) + 1);
    // The receipt is persisted straight from the answer, before any follow-up read.
    expect(s.calls[put + 1]).toContain(
      `state: landed|attempted: yes|pr: 5|head: ${H}|base: ${T}|lane: dependabot|landed: ${L}|receipt: response`,
    );
    const placed = index((c) => c === `GET ${E.tip}`, put);
    expect(placed).toBeGreaterThan(put + 1);
    const reservation = index(patch(`build_sha: ${L}|build_dispatches: 1|`), placed);
    expect(reservation).toBeGreaterThan(placed);
    expect(s.calls.indexOf(dispatchOf(L))).toBe(reservation + 1);
  });

  it("merges an eligible audit PR, checking L's parent before the dispatch", async () => {
    const s = await sweep(world("audit"));
    expect(s.code, s.output).toBe(0);
    expectRouted(s);
    expect(merges(s)).toEqual([mergeOf(H)]);
    const put = s.calls.findIndex((c) => c.startsWith("PUT "));
    const parent = s.calls.findIndex((c, i) => i > put && c === `GET ${E.commit(L)}`);
    expect(parent).toBeGreaterThan(put);
    expect(s.calls.indexOf(dispatchOf(L))).toBeGreaterThan(parent);
  });

  it("stops at an open airlock-paused issue", async () => {
    const s = await sweep(world().get(E.paused, [{ number: 12, title: "Airlock paused" }]));
    expect(s.code).toBe(0);
    expect(s.calls).toEqual([`GET ${E.paused}`]);
    expect(s.output).toContain("#12");
  });

  it("stops at a pause issue on the second page, behind a page holding only labelled PRs", async () => {
    const labelled = { number: 30, title: "A labelled PR", pull_request: { url: "https://api.github.com/x" } };
    const pages = [JSON.stringify([labelled]), JSON.stringify([{ number: 12, title: "Airlock paused" }])];
    const s = await sweep(world().get(E.paused, pages.join("\n")));
    expect(s.code, s.output).toBe(0);
    expect(s.calls).toEqual([`GET ${E.paused}`]);
    expect(s.output).toContain("paused by #12.");
    expect(merges(s)).toEqual([]);
  });

  it("stops quietly when a page of airlock-paused issues fails", async () => {
    const s = await sweep(world().on(`GET ${E.paused}`, { status: 502, body: { message: "Bad gateway" } }));
    expect(s.code, s.output).toBe(0);
    expect(s.calls).toEqual([`GET ${E.paused}`]);
    expect(s.output).toContain("Could not list every airlock-paused issue");
  });

  describe("the merge record", () => {
    const recordPosts = (s: Sweep) => s.calls.filter((c) => c.startsWith(`POST ${E.issues} `) && c.includes(MARKER));
    const writes = (s: Sweep) => s.calls.filter((c) => /^(POST|PATCH|PUT) /.test(c));

    it("on first-time setup opens the record as idle, names it for the variable and stops red", async () => {
      const w = world();
      w.recordIssue = "";
      w.record = undefined;
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(recordPosts(s)).toHaveLength(1);
      expect(recordPosts(s)[0]).not.toContain("labels[]");
      expect(s.output).toContain(
        "::error::Opened the merge record #7: set the repository variable AIRLOCK_RECORD_ISSUE to 7",
      );
      expect(s.record).toMatchObject({ state: "idle", attempted: "no", pr: "" });
      expect(merges(s)).toEqual([]);
      expect(s.calls.some((c) => c.includes("labels=airlock-record"))).toBe(false);
    });

    it("on first-time setup reuses a record by the bot rather than opening another", async () => {
      const w = world().get(E.botIssues, [
        botIssue(3, { title: "Airlock paused: build-red", body: "The auto-merge workflow stopped." }),
        botIssue(9, { user: { login: "mallory" }, body: recordBody({}) }),
        botIssue(12, { body: recordBody({}) }),
        botIssue(15, { body: recordBody({}) }),
      ]);
      w.recordIssue = "";
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(writes(s)).toEqual([]);
      expect(s.output).toContain("set the repository variable AIRLOCK_RECORD_ISSUE to 12");
      const closed = world().get(E.botIssues, [botIssue(12, { state: "closed", body: recordBody({}) })]);
      closed.recordIssue = "";
      const again = await sweep(closed);
      expect(again.code).toBe(1);
      expect(writes(again)).toEqual([]);
      expect(again.output).toContain("#12 is closed: reopen it");
    });

    it("stops red, writing nothing, unless the named issue is the bot's open record", async () => {
      const record = botIssue(7, { body: recordBody({}) });
      for (const answer of [
        ok({ ...record, state: "closed" }),
        ok({ ...record, user: { login: "o" } }),
        ok({ ...record, pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" } }),
        ok({ ...record, body: recordBody({}).replace(`${MARKER}\n`, "") }),
        { status: 404, body: { message: "Not Found" } },
      ]) {
        const s = await sweep(world().on(`GET ${E.issue(7)}`, answer));
        expect(s.code, JSON.stringify(answer)).toBe(1);
        expect(writes(s)).toEqual([]);
      }
      const named = world();
      named.recordIssue = "seven";
      expect((await sweep(named)).code).toBe(1);
    });

    it("stops red on a body that does not parse", async () => {
      const w = world();
      w.record = { state: "idle", lane: "elsewhere" };
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(merges(s)).toEqual([]);
    });
  });

  describe("resolving merging", () => {
    const stopAfter = (w: World) => w.get(E.pulls, []);

    it("returns to idle when the attempt was never sent", async () => {
      const w = stopAfter(world());
      w.record = merging({ attempted: "no" });
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.record.state).toBe("idle");
      expect(merges(s)).toEqual([]);
    });

    it("moves to landed when the PR merged at H, and builds L", async () => {
      const w = world().get(E.pr(5), pr("dependabot", { state: "closed", merged: true, merge_commit_sha: L }));
      w.get(E.tip, commit(L, T));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.record).toMatchObject({ state: "landed", landed: L });
      expect(ciDispatches(s)).toEqual([dispatchOf(L)]);
      expect(merges(s)).toEqual([]);
    });

    it("retries an open PR and lands when a later read finds it merged", async () => {
      const w = world().on(`PUT ${E.merge(5)}`, { status: 405, body: { message: "Pull Request is not mergeable" } });
      w.record = merging();
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([mergeOf(H)]);
      expect(s.record).toMatchObject({ state: "landed", landed: L, receipt: "pr" });
    });

    it("re-classifies B, then re-reads the PR and tip right before the retried call", async () => {
      const w = world();
      w.record = merging();
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([mergeOf(H)]);
      expect(s.record).toMatchObject({ state: "landed", landed: L, receipt: "response" });
      const put = s.calls.findIndex((c) => c.startsWith("PUT "));
      expect(s.calls.slice(put - 2, put).sort()).toEqual([`GET ${E.pr(5)}`, `GET ${E.tip}`].sort());
      const classified = s.calls.indexOf(`GET ${E.pushRuns(T)}`);
      expect(classified).toBeGreaterThan(-1);
      expect(classified).toBeLessThan(s.calls.indexOf(`GET ${E.prCommits(5)}`));
    });

    it("keeps the attempt as it is, with no call, when B is no longer verified", async () => {
      const red = world().get(E.pushRuns(T), runs(pushRun(T, { id: 100, conclusion: "failure" })));
      red.get(E.jobs(100), jobsOf(["build", "failure"]));
      const pending = world().get(
        E.pushRuns(T),
        runs(pushRun(T, { id: 100, status: "in_progress", conclusion: null })),
      );
      for (const [w, code] of [
        [red, 1],
        [pending, 0],
      ] as const) {
        w.record = merging();
        const s = await sweep(w);
        expect(s.code, s.output).toBe(code);
        expect(merges(s)).toEqual([]);
        expect(ciDispatches(s)).toEqual([]);
        expect(s.record).toEqual({ ...blankRecord, ...merging() });
      }
    });

    it("dispatches B's exact build, keeping the attempt, when B's evidence is missing or incomplete, and waits on a failed listing", async () => {
      const missing = world().get(E.pushRuns(T), runs());
      const incomplete = world().get(E.pushRuns(T), runs(pushRun(T, { id: 100, conclusion: "timed_out" })));
      incomplete.get(E.jobs(100), jobsOf(["build", "failure"]));
      const failed = world().on(`GET ${E.pushRuns(T)}`, { status: 502, body: { message: "Bad gateway" } });
      for (const w of [missing, incomplete, failed]) {
        w.record = merging();
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(merges(s)).toEqual([]);
        expectRouted(s);
        if (w === failed) {
          expect(ciDispatches(s)).toEqual([]);
          expect(s.record).toEqual({ ...blankRecord, ...merging() });
          continue;
        }
        expect(ciDispatches(s)).toEqual([dispatchOf(T)]);
        expect(s.record).toEqual({
          ...blankRecord,
          ...merging(),
          build_sha: T,
          build_dispatches: "1",
          build_dispatched_at: s.record.build_dispatched_at,
        });
        expect(s.record.build_dispatched_at).not.toBe("");
      }
    });

    it("keeps the attempt as it is, with no call, when the last reads before the retry block it", async () => {
      const moved = pr("dependabot", { head: { ...pr("dependabot").head, sha: X } });
      const retarget = pr("dependabot", { base: { ...pr("dependabot").base, ref: "develop" } });
      const unread = { status: 502, body: { message: "Bad gateway" } } as Answer;
      const worlds = [
        world().get(E.pr(5), pr("dependabot"), pr("dependabot"), pr("dependabot"), moved),
        world().get(E.pr(5), pr("dependabot"), pr("dependabot"), pr("dependabot"), retarget),
        world().on(`GET ${E.pr(5)}`, ok(pr("dependabot")), ok(pr("dependabot")), ok(pr("dependabot")), unread),
        world().get(E.tip, commit(T, sha("before")), commit(X, T)),
      ];
      for (const w of worlds) {
        w.record = merging();
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(merges(s)).toEqual([]);
        expect(s.record).toMatchObject(merging());
        expect(s.calls.filter((c) => c.startsWith(`PATCH ${E.issue(7)}`))).toEqual([]);
      }
    });

    it("keeps the attempt as it is, with no call, when the PR's CI is re-run after the retry's checks", async () => {
      const w = world().after(
        `GET ${E.prCommits(5)}`,
        `GET ${E.prRuns(H)}`,
        ok(runs(prRun(200, { run_attempt: 2, status: "queued", conclusion: null }))),
      );
      w.record = merging();
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.output).toContain(`CI for ${H} is queued`);
      expect(s.record).toEqual({ ...blankRecord, ...merging() });
      expect(s.calls.filter((c) => c.startsWith(`PATCH ${E.issue(7)}`))).toEqual([]);
      expectRouted(s);
    });

    it("keeps merging when a retry answers 5xx", async () => {
      const w = world().on(`PUT ${E.merge(5)}`, { status: 502, body: { message: "Bad gateway" } });
      w.triggers.clear();
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(merges(s)).toEqual([mergeOf(H)]);
      expect(s.record).toMatchObject({ state: "merging", attempted: "yes", pr: "5", head: H });
    });

    it("keeps merging when a retry answers 405 and the PR is still open at H", async () => {
      const w = world().on(`PUT ${E.merge(5)}`, { status: 405, body: { message: "Pull Request is not mergeable" } });
      w.triggers.clear();
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "merging", attempted: "yes" });
    });

    it("becomes an incident, keeping the attempt, when the open PR is no longer eligible", async () => {
      const w = world().get(E.prRuns(H), runs(prRun(200), prRun(201, { created_at: at(30) })));
      w.get(E.jobs(201), jobsOf(["build", "failure"], ["preview-e2e", "skipped"]));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(merges(s)).toEqual([]);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(s.record).toMatchObject({ state: "incident", pr: "5", head: H, attempted: "yes", incident_issue: "77" });
      expect(s.record.incident_id).toBe(`${H}-retry-not-eligible-4242-1`);
    });

    it("becomes an incident when main moved past the recorded base", async () => {
      const w = world().get(E.tip, commit(X, T));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(merges(s)).toEqual([]);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${H}-retry-tip-moved-4242-1`, pr: "5" });
    });

    it("returns to idle when the PR closed unmerged or its head moved", async () => {
      for (const fields of [{ state: "closed" }, { head: { ...pr("dependabot").head, sha: X } }]) {
        const w = stopAfter(world().get(E.pr(5), pr("dependabot", fields)));
        w.record = merging();
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(s.record.state).toBe("idle");
        expect(merges(s)).toEqual([]);
      }
    });

    it("becomes an incident when the PR merged at another head", async () => {
      const merged = pr("dependabot", {
        state: "closed",
        merged: true,
        merge_commit_sha: L,
        head: { ...pr("dependabot").head, sha: X },
      });
      const w = world().get(E.pr(5), merged);
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record.incident_id).toBe(`${H}-merged-other-head-4242-1`);
    });

    it("keeps merging, quietly, when the PR cannot be read", async () => {
      const w = world().on(`GET ${E.pr(5)}`, { status: 502, body: { message: "Bad gateway" } });
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(0);
      expect(s.record.state).toBe("merging");
    });

    it("keeps merging, quietly, when the PR merged at H but its merge commit is unreadable", async () => {
      const w = world().get(E.pr(5), pr("dependabot", { state: "closed", merged: true, merge_commit_sha: null }));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(0);
      expect(s.record).toMatchObject({ state: "merging", landed: "" });
    });

    it("keeps merging, quietly, when the retry cannot be checked yet", async () => {
      const w = world().get(E.prRuns(H), runs(prRun(200, { status: "in_progress", conclusion: null })));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.record.state).toBe("merging");
    });

    it("finds a lost merge buried under owner commits and builds it", async () => {
      const w = world().get(E.pr(5), pr("dependabot", { state: "closed", merged: true, merge_commit_sha: L }));
      const chain = Array.from({ length: 40 }, (_, i) => sha(`owner-${i}`));
      chain.forEach((c, i) => w.get(E.commit(c), commit(c, i === 0 ? L : chain[i - 1])));
      w.get(E.tip, commit(chain[39], chain[38]));
      w.record = merging();
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expectRouted(s);
      expect(s.record).toMatchObject({ state: "landed", landed: L });
      expect(s.calls).toContain(`GET ${E.commit(chain[0])}`);
      expect(ciDispatches(s)).toEqual([dispatchOf(L)]);
    });
  });

  describe("resolving landed", () => {
    const landedWorld = (lane: Lane = "dependabot") => {
      const w = world(lane).get(E.tip, commit(L, T)).get(E.pulls, []);
      w.record = landedRecord({ lane });
      return w;
    };

    it("is an incident when L is not on main's first-parent line above B", async () => {
      const [c1, c2] = [sha("c1"), sha("c2")];
      const w = landedWorld()
        .get(E.tip, commit(c2, c1))
        .get(E.commit(c2), commit(c2, c1))
        .get(E.commit(c1), commit(c1, T));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-not-on-main-4242-1`, landed: L });
      expect(pauseIssues(s)).toHaveLength(1);
    });

    it("is an incident when L is reachable only through a second parent", async () => {
      const m = sha("merge");
      const w = landedWorld()
        .get(E.tip, commit(m, T, L))
        .get(E.commit(m), commit(m, T, L));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record.incident_id).toBe(`${L}-not-on-main-4242-1`);
    });

    it("keeps the record when the walk hits an API error", async () => {
      const [c1, c2] = [sha("c1"), sha("c2")];
      const w = landedWorld().get(E.tip, commit(c2, c1));
      w.on(`GET ${E.commit(c1)}`, { status: 502, body: { message: "Bad gateway" } });
      const s = await sweep(w);
      expect(s.code).toBe(0);
      expect(s.record.state).toBe("landed");
      expect(pauseIssues(s)).toEqual([]);
    });

    it("is an incident when the walk reaches its cap without L or B", async () => {
      const loop = sha("loop");
      const w = landedWorld().get(E.tip, commit(loop, loop)).get(E.commit(loop), commit(loop, loop));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-placement-cap-4242-1`, landed: L });
      expect(s.calls.filter((c) => c.startsWith("GET repos/o/r/commits/"))).toHaveLength(500);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(pauseIssues(s)[0]).toContain("not established within 500 first-parent commits");
    });

    it("checks a response receipt against the PR and never adopts the PR's other commit", async () => {
      const w = landedWorld().get(E.pr(5), pr("dependabot", { state: "closed", merged: true, merge_commit_sha: X }));
      w.record = landedRecord({ receipt: "response" });
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", landed: L, incident_id: `${L}-receipt-mismatch-4242-1` });
      expect(ciDispatches(s)).toEqual([]);
      const agrees = landedWorld().get(
        E.pr(5),
        pr("dependabot", { state: "closed", merged: true, merge_commit_sha: L }),
      );
      agrees.record = landedRecord({ receipt: "response" });
      const fine = await sweep(agrees);
      expect(fine.code, fine.output).toBe(0);
      expect(ciDispatches(fine)).toEqual([dispatchOf(L)]);
    });

    it("on an audit L with another parent, opens one pause issue, dispatches audit.yml once, keeps L", async () => {
      const w = landedWorld("audit").get(E.tip, commit(L, X)).get(E.commit(L), commit(L, X));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(auditDispatches(s)).toEqual([`POST ${E.auditDispatch} ref=main`]);
      expect(s.record).toMatchObject({ state: "incident", landed: L, incident_id: `${L}-audit-parent-4242-1` });
      expect(ciDispatches(s)).toEqual([]);
    });

    it("waits while L's build is pending", async () => {
      const s = await sweep(
        landedWorld().get(E.pushRuns(L), runs(pushRun(L, { id: 300, status: "in_progress", conclusion: null }))),
      );
      expect(s.code).toBe(0);
      expect(s.record.state).toBe("landed");
      expect(ciDispatches(s)).toEqual([]);
    });

    it("dispatches L's exact build when it is missing or incomplete", async () => {
      for (const list of [runs(), runs(pushRun(L, { id: 300, conclusion: "timed_out" }))]) {
        const w = landedWorld()
          .get(E.pushRuns(L), list)
          .get(E.jobs(300), jobsOf(["build", "failure"]));
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(ciDispatches(s)).toEqual([dispatchOf(L)]);
        expect(s.record).toMatchObject({ state: "landed", build_sha: L, build_dispatches: "1" });
      }
    });

    it("is an incident when a fourth exact build of L would be needed", async () => {
      const ended = [301, 302, 303].map((id, i) =>
        dispatchRun(L, { id, created_at: at(i + 1), conclusion: "timed_out" }),
      );
      const w = landedWorld().get(E.dispatchRuns, runs(...ended));
      for (const id of [301, 302, 303]) w.get(E.jobs(id), jobsOf(["build", "failure"]));
      w.record = landedRecord(reserved(L, 3, 45));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(ciDispatches(s)).toEqual([]);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-build-retries-4242-1` });
    });

    it("is an incident when L's build is red", async () => {
      const w = landedWorld().get(E.pushRuns(L), runs(pushRun(L, { id: 300, conclusion: "failure" })));
      w.get(E.jobs(300), jobsOf(["build", "failure"]));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-build-red-4242-1` });
    });

    it("returns to idle with last when L is verified, and carries on", async () => {
      const w = landedWorld().get(E.dispatchRuns, runs(dispatchRun(L, { id: 300 })));
      w.get(E.jobs(300), jobsOf(["build", "success"]));
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.record).toMatchObject({ state: "idle", last: `${L} verified merger`, landed: "" });
      expect(s.outputs.tip?.base).toBe(L);
    });
  });

  describe("incidents", () => {
    const greenL = (w: World) => {
      w.get(E.tip, commit(L, T)).get(E.dispatchRuns, runs(dispatchRun(L, { id: 300 })));
      return w.get(E.jobs(300), jobsOf(["build", "success"])).get(E.pulls, []);
    };

    it("an owner-acknowledged audit incident goes idle and is never detected again", async () => {
      const w = greenL(world("audit")).get(E.issue(77), { number: 77, state: "closed", closed_by: { login: "o" } });
      w.get(E.commit(L), commit(L, X));
      w.record = incidentRecord({ lane: "audit", incident_id: `${L}-audit-parent-41-1` });
      const first = await sweep(w);
      expect(first.code, first.output).toBe(0);
      expect(first.record).toMatchObject({ state: "idle", last: `${L} audit-parent owner:o` });
      const again = greenL(world("audit")).get(E.commit(L), commit(L, X));
      again.record = undefined;
      const second = await sweep(again, first.dir);
      expect(second.code, second.output).toBe(0);
      for (const s of [first, second]) {
        expect(pauseIssues(s)).toEqual([]);
        expect(auditDispatches(s)).toEqual([]);
      }
      expect(second.record.state).toBe("idle");
    });

    it("a broken L resumes once the owner lands a fix and closes the issue", async () => {
      const paused = world().get(E.paused, [{ number: 77, title: "Airlock paused" }]);
      paused.record = incidentRecord();
      const first = await sweep(paused);
      expect(first.code).toBe(0);
      expect(merges(first)).toEqual([]);
      const fix = sha("fix");
      const fixed = world("dependabot", fix).get(E.issue(77), {
        number: 77,
        state: "closed",
        closed_by: { login: "o" },
      });
      fixed.record = undefined;
      const second = await sweep(fixed, first.dir);
      expect(second.code, second.output).toBe(0);
      expect(merges(second)).toEqual([mergeOf(H)]);
      expect(second.record).toMatchObject({ state: "landed", base: fix, last: `${L} build-red owner:o` });
    });

    it("stays red while the incident issue is open", async () => {
      const w = world().get(E.issue(77), { number: 77, state: "open" });
      w.record = incidentRecord();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record.state).toBe("incident");
    });

    it("stays red when someone other than the owner closed the issue", async () => {
      const w = world().get(E.issue(77), { number: 77, state: "closed", closed_by: { login: "mallory" } });
      w.record = incidentRecord();
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record.state).toBe("incident");
      expect(merges(s)).toEqual([]);
    });

    it("reuses a pause issue whose number was lost, by the incident id in its title", async () => {
      const title = `Airlock paused: build-red (${L}-build-red-41-1)`;
      const w = world()
        .get(E.botIssues, [botIssue(78, { title })])
        .get(E.issue(78), { number: 78, state: "open" });
      w.record = incidentRecord({ incident_issue: "" });
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(pauseIssues(s)).toEqual([]);
      expect(s.record).toMatchObject({ state: "incident", incident_issue: "78" });
      expect(s.calls.some((c) => c.includes("labels=airlock-paused&state=all"))).toBe(false);
    });

    it("opens the pause issue when no issue by the bot carries the incident id", async () => {
      const title = `Airlock paused: build-red (${L}-build-red-41-1)`;
      const other = botIssue(70, { title: `Airlock paused: build-red (${X}-build-red-3-1)`, state: "closed" });
      const w = world().get(E.botIssues, [other, botIssue(71, { title, user: { login: "mallory" } })]);
      w.record = incidentRecord({ incident_issue: "" });
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(pauseIssues(s)[0]).toContain(`${L}-build-red-41-1`);
      expect(s.record.incident_issue).toBe("77");
    });

    it("a re-run attempt entering the same incident opens its own issue, not the earlier attempt's closed one", async () => {
      const redL = () => {
        const w = world().get(E.tip, commit(L, T)).get(E.pulls, []);
        w.get(E.pushRuns(L), runs(pushRun(L, { id: 300, conclusion: "failure" })));
        w.get(E.jobs(300), jobsOf(["build", "failure"]));
        w.record = landedRecord();
        return w;
      };
      const first = await sweep(redL());
      const title = /title=(.*?) body=/.exec(pauseIssues(first)[0] ?? "")?.[1] ?? "";
      expect(title).toBe(`Airlock paused: build-red (${L}-build-red-4242-1)`);
      const rerun = redL().get(E.botIssues, [botIssue(60, { title, state: "closed" })]);
      rerun.get(E.issue(60), { number: 60, state: "closed", closed_by: { login: "o" } });
      rerun.runAttempt = "2";
      const s = await sweep(rerun);
      expect(s.code).toBe(1);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-build-red-4242-2`, incident_issue: "77" });
      expect(s.calls).not.toContain(`GET ${E.issue(60)}`);
      const persisted = s.calls.findIndex(
        (c) => c.startsWith(`PATCH ${E.issue(7)}`) && c.includes(`incident_id: ${L}-build-red-4242-2`),
      );
      expect(persisted).toBeGreaterThan(-1);
      expect(persisted).toBeLessThan(s.calls.indexOf(`GET ${E.botIssues}`));
    });

    it("matches the incident id as a whole title token, never inside a longer one", async () => {
      const longer = botIssue(60, { title: `Airlock paused: build-red (${L}-build-red-41-12)`, state: "closed" });
      const w = world().get(E.botIssues, [longer]);
      w.get(E.issue(60), { number: 60, state: "closed", closed_by: { login: "o" } });
      w.record = incidentRecord({ incident_issue: "" });
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(pauseIssues(s)).toHaveLength(1);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${L}-build-red-41-1`, incident_issue: "77" });
    });

    it("resolves on an owner-closed match found by its id", async () => {
      const title = `Airlock paused: build-red (${L}-build-red-41-1)`;
      const w = world()
        .get(E.botIssues, [botIssue(78, { title, state: "closed" })])
        .get(E.pulls, []);
      w.get(E.issue(78), { number: 78, state: "closed", closed_by: { login: "o" } });
      w.record = incidentRecord({ incident_issue: "" });
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.record).toMatchObject({ state: "idle", last: `${L} build-red owner:o` });
    });
  });

  describe("the merge call", () => {
    it("makes no call and returns to idle when the PR moved on the last read", async () => {
      const moved = pr("dependabot", { head: { ...pr("dependabot").head, sha: X } });
      const s = await sweep(world().get(E.pr(5), pr("dependabot"), pr("dependabot"), moved));
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.record.state).toBe("idle");
    });

    it("makes no call and returns to idle when main moved on the last read", async () => {
      const s = await sweep(world().get(E.tip, commit(T, sha("before")), commit(X, T)));
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.record.state).toBe("idle");
    });

    it("returns to idle on 405, 409 or 422 while the PR stays open at H", async () => {
      for (const status of [405, 409, 422]) {
        const w = world().on(`PUT ${E.merge(5)}`, { status, body: { message: "refused" } });
        w.triggers.clear();
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(merges(s)).toEqual([mergeOf(H)]);
        expect(s.record.state).toBe("idle");
      }
    });

    it("keeps merging and fails red on a 5xx or no answer", async () => {
      for (const answer of [
        { status: 500, body: { message: "Server error" } },
        { status: "none" as const, body: "" },
      ]) {
        const w = world().on(`PUT ${E.merge(5)}`, answer);
        w.triggers.clear();
        const s = await sweep(w);
        expect(s.code).toBe(1);
        expect(s.record).toMatchObject({ state: "merging", attempted: "yes", pr: "5", head: H, base: T });
        expect(ciDispatches(s)).toEqual([]);
      }
    });

    it("keeps merging on merged: false, even when L comes back with it", async () => {
      const open = world().on(`PUT ${E.merge(5)}`, ok({ merged: false, message: "not merged" }));
      open.triggers.clear();
      const merged = world().on(`PUT ${E.merge(5)}`, ok({ merged: false, sha: L }));
      merged.after(
        `PUT ${E.merge(5)}`,
        `GET ${E.pr(5)}`,
        ok(pr("dependabot", { state: "closed", merged: true, merge_commit_sha: null })),
      );
      for (const w of [open, merged]) {
        const s = await sweep(w);
        expect(s.code).toBe(1);
        expect(s.record).toMatchObject({ state: "merging", attempted: "yes", landed: "" });
      }
    });

    it("persists the receipt even when the PR cannot be re-read after the call", async () => {
      const w = world();
      w.after(`PUT ${E.merge(5)}`, `GET ${E.pr(5)}`, { status: 502, body: { message: "Bad gateway" } });
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.record).toMatchObject({ state: "landed", attempted: "yes", landed: L, receipt: "response" });
      expect(ciDispatches(s)).toEqual([]);
    });

    it("keeps merging when the PR cannot be re-read after a call that did not answer merged", async () => {
      const w = world().on(`PUT ${E.merge(5)}`, { status: 502, body: { message: "Bad gateway" } });
      w.triggers.clear();
      w.after(`PUT ${E.merge(5)}`, `GET ${E.pr(5)}`, { status: 502, body: { message: "Bad gateway" } });
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "merging", attempted: "yes", receipt: "" });
    });

    it("returns to idle, red, without a call when the last re-read fails", async () => {
      const w = world().on(
        `GET ${E.pr(5)}`,
        ok(pr("dependabot")),
        ok(pr("dependabot")),
        { status: 502, body: { message: "Bad gateway" } },
        ok(pr("dependabot")),
      );
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(merges(s)).toEqual([]);
      expect(s.record.state).toBe("idle");
    });

    it("keeps the answer's L as the receipt, and pauses, when the PR's merge commit disagrees", async () => {
      const s = await sweep(world().on(`PUT ${E.merge(5)}`, ok({ merged: true, sha: X })));
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({
        state: "incident",
        landed: X,
        receipt: "response",
        incident_id: `${X}-receipt-mismatch-4242-1`,
      });
      expect(pauseIssues(s)).toHaveLength(1);
      expect(ciDispatches(s)).toEqual([]);
    });

    it("catches an audit merge that landed on another parent", async () => {
      const w = world("audit");
      w.after(`PUT ${E.merge(5)}`, `GET ${E.tip}`, ok(commit(L, X)));
      w.get(E.commit(L), commit(L, X));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", landed: L, incident_id: `${L}-audit-parent-4242-1` });
      expect(auditDispatches(s)).toHaveLength(1);
      expect(ciDispatches(s)).toEqual([]);
    });

    it("re-classifies B after the candidate checks: a run for B starting meanwhile blocks the call", async () => {
      const rerun = ok(runs(pushRun(T, { id: 100, run_attempt: 2, status: "in_progress", conclusion: null })));
      const fresh = world().after(`GET ${E.prCommits(5)}`, `GET ${E.pushRuns(T)}`, rerun);
      const retry = world().after(`GET ${E.prCommits(5)}`, `GET ${E.pushRuns(T)}`, rerun);
      retry.record = merging();
      for (const w of [fresh, retry]) {
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(merges(s)).toEqual([]);
        expect(ciDispatches(s)).toEqual([]);
        expect(s.output).toContain(`The build of ${T} is pending`);
        const kept = w === retry ? merging() : { state: "idle", attempted: "no" };
        expect(s.record).toEqual({ ...blankRecord, ...kept });
        expectRouted(s);
      }
    });

    it("re-reads the PR's CI after the candidate checks: a re-run queued meanwhile blocks the call", async () => {
      const w = world().after(
        `GET ${E.prCommits(5)}`,
        `GET ${E.prRuns(H)}`,
        ok(runs(prRun(200, { run_attempt: 2, status: "queued", conclusion: null }))),
      );
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.output).toContain(`CI for ${H} is queued`);
      expect(s.record).toEqual({ ...blankRecord, state: "idle", attempted: "no" });
      expectRouted(s);
    });

    it("re-reads the PR's CI after the candidate checks: a re-run finished red meanwhile blocks the call", async () => {
      const w = world().after(
        `GET ${E.prCommits(5)}`,
        `GET ${E.prRuns(H)}`,
        ok(runs(prRun(200, { run_attempt: 2, conclusion: "failure" }))),
      );
      w.get(E.jobs(200, 2), jobsOf(["build", "failure"], ["preview-e2e", "skipped"]));
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(merges(s)).toEqual([]);
      expect(s.output).toContain(`PR #5's CI no longer passes at ${H} (build did not pass in run 200 attempt 2)`);
      expect(s.record).toEqual({ ...blankRecord, state: "idle", attempted: "no" });
      expectRouted(s);
    });

    it("catches a Dependabot merge that landed on another parent, with no audit.yml dispatch", async () => {
      const w = world();
      w.after(`PUT ${E.merge(5)}`, `GET ${E.tip}`, ok(commit(L, X)));
      w.get(E.commit(L), commit(L, X));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.record).toMatchObject({ state: "incident", landed: L, incident_id: `${L}-dependabot-parent-4242-1` });
      expect(pauseIssues(s)).toHaveLength(1);
      expect(pauseIssues(s)[0]).toContain(`landed as ${L} on a parent other than ${T}`);
      expect(auditDispatches(s)).toEqual([]);
      expect(ciDispatches(s)).toEqual([]);
    });

    it("on the fresh path, a B turned red stops red and a B gone missing is dispatched, with no call", async () => {
      const red = world().after(
        `GET ${E.prCommits(5)}`,
        `GET ${E.pushRuns(T)}`,
        ok(runs(pushRun(T, { id: 100, run_attempt: 2, conclusion: "failure" }))),
      );
      red.get(E.jobs(100, 2), jobsOf(["build", "failure"]));
      const missing = world().after(`GET ${E.prCommits(5)}`, `GET ${E.pushRuns(T)}`, ok(runs()));
      for (const [w, code] of [
        [red, 1],
        [missing, 0],
      ] as const) {
        const s = await sweep(w);
        expect(s.code, s.output).toBe(code);
        expect(merges(s)).toEqual([]);
        expect(s.record).toMatchObject({ state: "idle", attempted: "no", pr: "" });
        expect(ciDispatches(s)).toEqual(w === missing ? [dispatchOf(T)] : []);
      }
    });
  });

  describe("build classification and the tip gate", () => {
    const tipOnly = (...list: Json[]) =>
      world()
        .get(E.pushRuns(T), runs())
        .get(E.dispatchRuns, runs(...list))
        .get(E.pulls, []);
    const verified = (s: Sweep) => {
      expect(s.code, s.output).toBe(0);
      expect(s.outputs.tip?.base).toBe(T);
      expect(ciDispatches(s)).toEqual([]);
    };
    const dispatchedTip = (s: Sweep) => {
      expect(s.code, s.output).toBe(0);
      expect(ciDispatches(s)).toEqual([dispatchOf(T)]);
      expect(s.calls).not.toContain(`GET ${E.pulls}`);
    };

    it("passes a green tip", async () => {
      verified(await sweep(world().get(E.pulls, [])));
    });

    it("stops red on a red tip", async () => {
      const s = await sweep(world().get(E.pushRuns(T), runs(pushRun(T, { id: 100, conclusion: "failure" }))));
      expect(s.code).toBe(1);
      expect(s.calls).not.toContain(`GET ${E.pulls}`);
    });

    it("stops quietly while the tip builds", async () => {
      const s = await sweep(
        world().get(E.pushRuns(T), runs(pushRun(T, { id: 100, status: "in_progress", conclusion: null }))),
      );
      expect(s.code).toBe(0);
      expect(ciDispatches(s)).toEqual([]);
      expect(s.calls).not.toContain(`GET ${E.pulls}`);
    });

    it("dispatches a missing tip's exact build and stops", async () => {
      dispatchedTip(await sweep(world().get(E.pushRuns(T), runs())));
    });

    it("ignores a dispatch cancelled by a later-started push of the same commit", async () => {
      const push = pushRun(T, { id: 100, created_at: at(0), run_started_at: at(5) });
      const w = tipOnly(dispatchRun(T, { id: 101, created_at: at(1), run_started_at: at(1), conclusion: "cancelled" }));
      w.get(E.pushRuns(T), runs(push)).get(E.jobs(101), jobsOf(["build", "cancelled"]));
      verified(await sweep(w));
    });

    it("ignores a push cancelled by a later dispatch of the same commit", async () => {
      const push = pushRun(T, { id: 100, created_at: at(0), conclusion: "cancelled" });
      const w = tipOnly(dispatchRun(T, { id: 101, created_at: at(1), run_started_at: at(1) }));
      w.get(E.pushRuns(T), runs(push))
        .get(E.jobs(100), jobsOf(["build", "cancelled"]))
        .get(E.jobs(101), jobsOf(["build", "success"]));
      verified(await sweep(w));
    });

    it("ignores a startup failure and a superseded cancellation", async () => {
      const w = tipOnly(
        dispatchRun(T, { id: 101, created_at: at(1), run_started_at: at(1) }),
        dispatchRun(T, { id: 102, created_at: at(2), conclusion: "startup_failure" }),
      );
      w.get(E.pushRuns(T), runs(pushRun(T, { id: 100, created_at: at(0), conclusion: "cancelled" })));
      w.get(E.jobs(100), jobsOf(["build", "cancelled"])).get(E.jobs(101), jobsOf(["build", "success"]));
      verified(await sweep(w));
    });

    it("holds the gate on a newer timed-out run beside an older success", async () => {
      const w = tipOnly(dispatchRun(T, { id: 101, created_at: at(1), run_started_at: at(1), conclusion: "timed_out" }));
      w.get(E.pushRuns(T), runs(pushRun(T, { id: 100 }))).get(E.jobs(101), jobsOf(["build", "failure"]));
      dispatchedTip(await sweep(w));
    });

    it("becomes an incident when a fourth exact build of one commit would be needed", async () => {
      const ended = [101, 102, 103].map((id, i) =>
        dispatchRun(T, { id, created_at: at(i + 1), run_started_at: at(i + 1), conclusion: "timed_out" }),
      );
      const three = tipOnly(...ended);
      for (const id of [101, 102, 103]) three.get(E.jobs(id), jobsOf(["build", "failure"]));
      three.record = reserved(T, 3, 45);
      const s = await sweep(three);
      expect(s.code).toBe(1);
      expect(ciDispatches(s)).toEqual([]);
      expect(s.record).toMatchObject({ state: "incident", incident_id: `${T}-build-retries-4242-1` });
      const two = tipOnly(...ended.slice(0, 2));
      for (const id of [101, 102]) two.get(E.jobs(id), jobsOf(["build", "failure"]));
      two.record = reserved(T, 2, 45);
      const third = await sweep(two);
      dispatchedTip(third);
      expect(third.record).toMatchObject({ state: "idle", build_sha: T, build_dispatches: "3" });
    });

    it("treats a reservation under 30 minutes old as pending, and dispatches nothing", async () => {
      // The last world's own run is visible but ended without a result: still no second dispatch.
      const ended = dispatchRun(T, { id: 101, created_at: ago(19), run_started_at: ago(19), conclusion: "timed_out" });
      for (const [dispatches, list] of [
        [1, runs()],
        [3, runs()],
        [1, runs(ended)],
      ] as const) {
        const w = world().get(E.pushRuns(T), runs()).get(E.dispatchRuns, list).get(E.pulls, []);
        w.get(E.jobs(101), jobsOf(["build", "failure"]));
        const reservation = reserved(T, dispatches, 20);
        w.record = reservation;
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(ciDispatches(s)).toEqual([]);
        expect(s.outputs.tip?.base).toBeUndefined();
        expect(s.record).toMatchObject(reservation);
        expectRouted(s);
      }
    });

    it("holds a fresh reservation as pending until its own run appears, whatever older runs say", async () => {
      // world(): an older green push run of T.
      const older = dispatchRun(T, { id: 101, created_at: ago(20), run_started_at: ago(20) });
      for (const list of [runs(), runs(older)]) {
        const w = world().get(E.dispatchRuns, list).get(E.pulls, []);
        w.get(E.jobs(101), jobsOf(["build", "success"]));
        const reservation = reserved(T, 1, 10);
        w.record = reservation;
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(s.outputs.tip?.base).toBeUndefined();
        expect(ciDispatches(s)).toEqual([]);
        expect(s.record).toMatchObject(reservation);
        expectRouted(s);
      }
      const own = dispatchRun(T, { id: 102, created_at: ago(9), run_started_at: ago(9) });
      const arrived = tipOnly(own).get(E.jobs(102), jobsOf(["build", "success"]));
      arrived.record = reserved(T, 1, 10);
      verified(await sweep(arrived));
    });

    it("writes the reservation before dispatching, starting the count again for a new commit", async () => {
      const w = world().get(E.pushRuns(T), runs());
      w.record = reserved(X, 3, 45);
      const s = await sweep(w);
      dispatchedTip(s);
      expect(s.record).toMatchObject({ build_sha: T, build_dispatches: "1" });
      const write = s.calls.findIndex((c) => c.startsWith(`PATCH ${E.issue(7)}`) && c.includes(`build_sha: ${T}`));
      expect(write).toBeGreaterThan(-1);
      expect(s.calls.indexOf(dispatchOf(T))).toBe(write + 1);
      expect(Date.now() - Date.parse(s.record.build_dispatched_at)).toBeLessThan(5 * 60_000);
    });

    it("holds the gate as pending when a listing is short of its total or a page fails", async () => {
      const green = (w: World) => w.get(E.jobs(101), jobsOf(["build", "success"]));
      const short = { total_count: 2, workflow_runs: [dispatchRun(T, { id: 101 })] };
      const failed = { status: 502, body: { message: "Bad gateway" } } as Answer;
      for (const w of [
        green(world().get(E.dispatchRuns, short)),
        world().on(`GET ${E.dispatchRuns}`, failed),
        green(tipOnly(dispatchRun(T, { id: 101 }))).get(E.pushRuns(T), { total_count: 1, workflow_runs: [] }),
        world().on(`GET ${E.pushRuns(T)}`, failed),
        // Past 1000 the API stops paging, so such a total can never be read in full.
        world().get(E.dispatchRuns, {
          total_count: 1001,
          workflow_runs: Array.from({ length: 1001 }, (_, i) => ({ id: 5000 + i })),
        }),
      ]) {
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(s.outputs.tip?.base).toBeUndefined();
        expect(ciDispatches(s)).toEqual([]);
        expectRouted(s);
      }
    });

    it("holds the gate as pending at exactly 1000 runs, beside an otherwise green verdict", async () => {
      const others = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 5000 + i }));
      for (const w of [
        world().get(E.dispatchRuns, { total_count: 1000, workflow_runs: others(1000) }),
        world().get(E.pushRuns(T), { total_count: 1000, workflow_runs: [pushRun(T, { id: 100 }), ...others(999)] }),
      ]) {
        const s = await sweep(w);
        expect(s.code, s.output).toBe(0);
        expect(s.output).toContain("reached the API's 1,000-result ceiling (1000 runs)");
        expect(s.outputs.tip?.base).toBeUndefined();
        expect(ciDispatches(s)).toEqual([]);
        expect(merges(s)).toEqual([]);
      }
    });

    it("counts a red dispatch that the server created before the commit's own date", async () => {
      // The pusher sets the committer date, here past the dispatch, so it must never bound the listing.
      const dated = { ...commit(T, sha("before")), commit: { committer: { date: "2026-11-20T12:00:00Z" } } };
      const w = world().get(E.tip, dated).get(E.commit(T), dated);
      w.get(E.pushRuns(T), runs(pushRun(T, { id: 100, created_at: at(0) })));
      const red = dispatchRun(T, { id: 101, created_at: at(5), run_started_at: at(5), conclusion: "failure" });
      w.get(E.dispatchRuns, runs(red)).get(E.jobs(101), jobsOf(["build", "failure"]));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.output).toContain(`Main's tip ${T} is red`);
      expect(merges(s)).toEqual([]);
      expectRouted(s);
    });

    it("reads every page of the dispatch listing", async () => {
      const pages = [
        { total_count: 2, workflow_runs: [dispatchRun(X, { id: 102, created_at: at(2) })] },
        { total_count: 2, workflow_runs: [dispatchRun(T, { id: 101, created_at: at(1), conclusion: "failure" })] },
      ];
      const w = tipOnly().get(E.dispatchRuns, pages.map((p) => JSON.stringify(p)).join("\n"));
      w.get(E.jobs(101), jobsOf(["build", "failure"]));
      const s = await sweep(w);
      expect(s.code).toBe(1);
      expect(s.output).toContain(`Main's tip ${T} is red`);
      expect(s.calls).toContain(`GET ${E.dispatchRuns}`);
    });

    it("reads a re-run attempt that turned red to green", async () => {
      const w = world()
        .get(E.pushRuns(T), runs(pushRun(T, { id: 100, run_attempt: 2 })))
        .get(E.pulls, []);
      w.get(E.jobs(100, 2), jobsOf(["build", "success"])).get(E.jobs(100), jobsOf(["build", "failure"]));
      verified(await sweep(w));
    });

    it("is pending while any run is active, even beside a newer finished one", async () => {
      const w = tipOnly(dispatchRun(T, { id: 101, created_at: at(1) }));
      w.get(E.pushRuns(T), runs(pushRun(T, { id: 100, status: "in_progress", conclusion: null })));
      w.get(E.jobs(101), jobsOf(["build", "success"]));
      const s = await sweep(w);
      expect(s.code).toBe(0);
      expect(s.outputs.tip?.base).toBeUndefined();
      expect(ciDispatches(s)).toEqual([]);
    });

    it("is pending on a newer queued run with no jobs beside an older green one", async () => {
      const w = world()
        .get(E.dispatchRuns, runs(dispatchRun(T, { id: 101, created_at: at(1), status: "queued", conclusion: null })))
        .get(E.pulls, []);
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.outputs.tip?.base).toBeUndefined();
      expectRouted(s);
    });

    it("counts a dispatch run only when its title names the commit", async () => {
      dispatchedTip(await sweep(tipOnly(dispatchRun(X, { id: 101 })).get(E.jobs(101), jobsOf(["build", "success"]))));
    });

    it("ignores a run with no build job", async () => {
      dispatchedTip(await sweep(world().get(E.jobs(100), jobsOf())));
    });
  });

  describe("candidates", () => {
    it("reads every page of open PRs, oldest first, and reaches an eligible PR on the second page", async () => {
      const feature = { ...pr("dependabot"), number: 1, head: { ...pr("dependabot").head, ref: "feature/x" } };
      const newer = { ...pr("dependabot"), number: 3, created_at: "2026-11-19T12:00:00Z" };
      const w = world().get(E.pulls, [JSON.stringify([feature, newer]), JSON.stringify([pr("dependabot")])].join("\n"));
      const s = await sweep(w);
      expect(s.code, s.output).toBe(0);
      expect(s.outputs.candidates?.list).toBe("5 3");
      expect(merges(s)).toEqual([mergeOf(H)]);
      expectRouted(s);
    });

    it("stops quietly when a page of open PRs fails", async () => {
      const s = await sweep(world().on(`GET ${E.pulls}`, { status: 502, body: { message: "Bad gateway" } }));
      expect(s.code, s.output).toBe(0);
      expect(s.output).toContain("Could not list every open PR");
      expect(merges(s)).toEqual([]);
    });
  });

  describe("PR evidence", () => {
    it("leaves the PR open on a run for another PR or another base", async () => {
      await expectLeftOpen(world().get(E.prRuns(H), runs(prRun(200, {}, 6))), /not PR #5's/);
      await expectLeftOpen(world().get(E.prRuns(H), runs(prRun(200, {}, 5, "develop"))), /not PR #5's/);
    });

    it("lets a newer failed run hide an older green one", async () => {
      const w = world().get(E.prRuns(H), runs(prRun(200), prRun(201, { created_at: at(30), conclusion: "failure" })));
      await expectLeftOpen(
        w.get(E.jobs(201), jobsOf(["build", "failure"], ["preview-e2e", "skipped"])),
        /build did not pass/,
      );
    });

    it("needs a run created after the PR's last base change", async () => {
      const w = world().get(E.events(5), [
        { event: "base_ref_changed", created_at: at(30) },
        { event: "labeled", created_at: at(40) },
      ]);
      await expectLeftOpen(w, /predates the PR's last base change/);
    });

    it("reads jobs at the run's own attempt", async () => {
      const w = world().get(E.prRuns(H), runs(prRun(200, { run_attempt: 2, conclusion: "failure" })));
      w.get(E.jobs(200, 2), jobsOf(["build", "failure"], ["preview-e2e", "skipped"]));
      w.get("repos/o/r/actions/runs/200/jobs", jobsOf(["build", "success"], ["preview-e2e", "success"]));
      await expectLeftOpen(w, /build did not pass in run 200 attempt 2/);
    });

    it("refuses a skipped preview-e2e", async () => {
      await expectLeftOpen(
        world().get(E.jobs(200), jobsOf(["build", "success"], ["preview-e2e", "skipped"])),
        /preview-e2e did not pass/,
      );
    });

    it("leaves the PR open with no run or a run still in progress", async () => {
      await expectLeftOpen(world().get(E.prRuns(H), runs()), /no CI run/);
      await expectLeftOpen(
        world().get(E.prRuns(H), runs(prRun(200, { status: "in_progress", conclusion: null }))),
        /in_progress/,
      );
    });
  });

  describe("file scope", () => {
    const scoped = (files: Json[], lane: Lane = "dependabot") =>
      world(lane).get(E.compare(T, H), { status: "ahead", merge_base_commit: { sha: T }, files });

    it("refuses a .github file, an added file and a changed status", async () => {
      await expectLeftOpen(
        scoped([modified(".github/workflows/ci.yml"), modified("pnpm-lock.yaml")]),
        /outside the lane/,
      );
      await expectLeftOpen(scoped([{ filename: "pnpm-lock.yaml", status: "added" }]), /outside the lane/);
      await expectLeftOpen(scoped([{ filename: "pnpm-lock.yaml", status: "changed" }]), /outside the lane/);
      await expectLeftOpen(scoped([modified("package.json")], "audit"), /outside the lane/);
    });

    it("refuses a filename with a newline and a tab beside an allowed file, printing it as JSON", async () => {
      await expectLeftOpen(
        scoped([modified("package.json"), modified("\n\tpnpm-lock.yaml")]),
        /stays open: outside the lane or not a plain modification: "\\n\\tpnpm-lock\.yaml"$/m,
      );
    });

    it("refuses a 120000 entry at either end", async () => {
      await expectLeftOpen(world().get(E.tree(T), tree({ "pnpm-lock.yaml": "120000" })), /not a 100644 blob at/);
      await expectLeftOpen(world().get(E.tree(H), tree({ "package.json": "120000" })), /not a 100644 blob at/);
    });

    it("refuses a missing or possibly truncated file list", async () => {
      await expectLeftOpen(scoped(Array.from({ length: 300 }, () => modified("pnpm-lock.yaml"))), /may be truncated/);
      await expectLeftOpen(
        world().get(E.compare(T, H), { status: "ahead", merge_base_commit: { sha: T } }),
        /may be truncated/,
      );
    });
  });

  describe("Dependabot lane", () => {
    const withMessage = (message: string) => world().get(E.prCommits(5), [headCommit("dependabot", T, {}, message)]);

    it("refuses a major, and an entry with two types beside one with none", async () => {
      await expectLeftOpen(
        withMessage(dependabotMessage(entry("next", "version-update:semver-major"))),
        /semver-major/,
      );
      await expectLeftOpen(
        withMessage(dependabotMessage(entry("next", PATCH, MINOR), entry("react"))),
        /entry 1 has 2 update-type lines/,
      );
      await expectLeftOpen(withMessage(dependabotMessage(entry("next", PATCH, MINOR))), /2 update-type lines/);
    });

    it("refuses a blank update-type, a blank name and trailing junk after the type, with the reason", async () => {
      await expectLeftOpen(
        withMessage(dependabotMessage(entry("next", PATCH), entry("react", ""))),
        /entry 2 has a blank update-type/,
      );
      await expectLeftOpen(withMessage(dependabotMessage(entry("", PATCH))), /entry 1 has a blank dependency-name/);
      await expectLeftOpen(
        withMessage(dependabotMessage(entry("next", `${PATCH} version-update:semver-major`))),
        /entry 1 is version-update:semver-patch version-update:semver-major/,
      );
    });

    it("refuses an author that is not the Bot", async () => {
      const user = { login: "dependabot[bot]", type: "User", id: 49699333 };
      const w = world().get(E.pr(5), pr("dependabot", { user }));
      await expectLeftOpen(w, /not the Dependabot app/);
    });

    it("refuses two commits, a commit that is not H, and an unverified commit", async () => {
      const head = headCommit("dependabot", T);
      await expectLeftOpen(world().get(E.prCommits(5), [{ ...head, sha: X }, head]), /exactly one commit/);
      await expectLeftOpen(world().get(E.prCommits(5), [{ ...head, sha: X }]), /exactly one commit/);
      const unverified = { ...head, commit: { ...head.commit, verification: { verified: false, reason: "unsigned" } } };
      await expectLeftOpen(world().get(E.prCommits(5), [unverified]), /not a verified Dependabot commit/);
      await expectLeftOpen(
        world().get(E.prCommits(5), [{ ...head, committer: { login: "dependabot[bot]" } }]),
        /not a verified/,
      );
    });
  });

  describe("audit lane", () => {
    it("leaves a PR that also raises package.json to the owner", async () => {
      const files = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].map(modified);
      await expectLeftOpen(
        world("audit").get(E.compare(T, H), { status: "ahead", merge_base_commit: { sha: T }, files }),
        /outside the lane/,
      );
    });

    it("refuses a head whose parent is not main's tip, or a PR not the owner's", async () => {
      await expectLeftOpen(
        world("audit").get(E.prCommits(5), [headCommit("audit", X)]),
        /one parent is not main's tip/,
      );
      const user = { login: "mallory", type: "User", id: 2 };
      await expectLeftOpen(world("audit").get(E.pr(5), pr("audit", { user })), /not the owner's/);
    });
  });
});
