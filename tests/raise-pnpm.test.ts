import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { raisePnpm, refuseManifest } from "../.github/scripts/raise-pnpm.mjs";

const HEAD = "allowBuilds:\n  sharp: false\n\nminimumReleaseAge: 1440\n\n# Committed pins are not re-checked.\n";
const TAIL = "trustLockfile: true\n";
const BASE = `${HEAD}${TAIL}`;
const workspace = (...lines: string[]) =>
  lines.length ? `${HEAD}overrides:\n${lines.map((l) => `  ${l}`).join("\n")}\n\n${TAIL}` : BASE;
const LINE = "pnpm@>=12.0.0 <12.10.0: ^12.10.0";
const manifest = (pin = "pnpm@12.6.0") => `{\n  "name": "x",\n  "packageManager": "${pin}"\n}\n`;

// pnpm keeps its own record in a document before the project's.
const RECORD =
  "---\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm:\n        version: 12.6.0\n\npackages:\n\n  pnpm@12.6.0:\n    hasBin: true\n";
const project = (name: string) =>
  `---\noverrides:\n  ${LINE}\n\npackages:\n\n  ${name}:\n    engines: {node: '>=22'}\n`;
const LOCK = RECORD + project("foo@1.0.0");

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const OLD = { "12.10.0": minutesAgo(10_000), "12.11.0": minutesAgo(10_000) };

type Files = { workspace?: string; base?: string; manifest?: string; lockfile?: string };
async function raise(files: Files = {}, times: unknown = OLD) {
  const fetchTimes = vi.fn(async () => times);
  const result = await raisePnpm(
    { workspace: workspace(LINE), base: BASE, manifest: manifest(), lockfile: LOCK, ...files },
    { fetchTimes, now: NOW },
  );
  return { result, fetchTimes };
}

const skipped = async (reason: RegExp, ...args: Parameters<typeof raise>) => {
  const { result } = await raise(...args);
  expect(result).toEqual({ status: "skipped", reason: expect.stringMatching(reason) });
};

describe("raisePnpm", () => {
  it("raises the pin to the fix and leaves the workspace file as base writes it", async () => {
    const { result } = await raise();
    expect(result).toMatchObject({
      status: "raise",
      from: "12.6.0",
      to: "12.10.0",
      manifest: manifest("pnpm@12.10.0"),
      workspace: BASE,
    });
  });

  it("does nothing, and makes no request, without a pnpm line", async () => {
    for (const lines of [
      [],
      ["foo@<1.0.0: ^1.0.0"],
      ["pnpm-something@<12.10.0: ^12.10.0", '"@scope/pnpm@<12.10.0": ^12.10.0'],
    ]) {
      const { result, fetchTimes } = await raise({ workspace: workspace(...lines) });
      expect(result).toEqual({ status: "none" });
      expect(fetchTimes).not.toHaveBeenCalled();
    }
  });

  it("leaves a pnpm line the base file holds", async () => {
    const { result, fetchTimes } = await raise({ base: workspace(LINE) });
    expect(result).toEqual({ status: "none" });
    expect(fetchTimes).not.toHaveBeenCalled();
  });

  it("takes the highest of several targets and removes only the pnpm lines", async () => {
    const lines = ["foo@<1.0.0: ^1.0.0", '"pnpm@<12.11.0": "^12.11.0"', "pnpm-x@<2.0.0: ^2.0.0", LINE];
    const { result } = await raise({ workspace: workspace(...lines) });
    expect(result).toMatchObject({ to: "12.11.0", workspace: workspace(lines[0], lines[2]) });
  });

  it("changes nothing unless every pnpm target is a plain caret", async () => {
    for (const target of ["12.10.0", ">=12.10.0", "^12.11.0-rc.1", "~12.10.0"]) {
      await skipped(/plain caret/, { workspace: workspace(LINE, `pnpm@<12.11.0: '${target}'`) });
    }
  });

  it("changes nothing unless packageManager is exactly pnpm@X.Y.Z", async () => {
    for (const pin of ["pnpm@12.6.0+sha512.abc", "pnpm@12.6.0-rc.1", "yarn@4.0.0", "pnpm@12", "pnpm@latest"]) {
      await skipped(/exactly pnpm@X\.Y\.Z/, { manifest: manifest(pin) });
    }
    await skipped(/exactly pnpm@X\.Y\.Z/, { manifest: '{ "name": "x" }\n' });
    await skipped(/exactly pnpm@X\.Y\.Z/, { manifest: '{ "config": { "packageManager": "pnpm@12.6.0" } }\n' });
    await skipped(/not valid JSON/, { manifest: "{\n" });
  });

  it("stays in the pin's major, even when only the raised pin needs another", async () => {
    await skipped(/another major/, { workspace: workspace("pnpm@<13.0.1: ^13.0.1") });
    await skipped(/another major/, { workspace: workspace(LINE, "pnpm@>=12.10.0 <13.0.1: ^13.0.1") });
  });

  it("does nothing, and makes no request, when no selector covers the pin", async () => {
    for (const pin of ["pnpm@11.21.0", "pnpm@12.10.0", "pnpm@12.30.1"]) {
      const { result, fetchTimes } = await raise({ manifest: manifest(pin) });
      expect(result, pin).toEqual({ status: "none" });
      expect(fetchTimes).not.toHaveBeenCalled();
    }
  });

  it("follows a line that covers only the raised pin, and keeps one that covers neither", async () => {
    const other = "pnpm@<11.9.0: ^11.9.0";
    const { result } = await raise({ workspace: workspace(other, LINE, "pnpm@>=12.9.0 <12.11.0: ^12.11.0") });
    expect(result).toMatchObject({ to: "12.11.0", workspace: workspace(other) });
  });

  it("keeps the override when the project also depends on pnpm", async () => {
    for (const name of ["pnpm@12.6.0", "'pnpm@11.2.0'"]) {
      const { result } = await raise({ lockfile: RECORD + project(name) });
      expect(result).toMatchObject({ to: "12.10.0", workspace: workspace(LINE) });
    }
  });

  it("takes a fix below a range whose own fix is in the next major", async () => {
    const other = "pnpm@>=12.11.0 <13.0.1: ^13.0.1";
    const { result } = await raise({ workspace: workspace(LINE, other) });
    expect(result).toMatchObject({ to: "12.10.0", workspace: workspace(other) });
  });

  it("changes nothing on a selector it cannot read or a target it cannot trust", async () => {
    await skipped(/cannot be read/, { workspace: workspace("pnpm@12.x: ^12.10.0") });
    await skipped(/not above/, { workspace: workspace("pnpm@<=12.10.0: ^12.10.0") });
  });

  it("takes a version exactly at the age limit and refuses one a minute inside it", async () => {
    const at = await raise({}, { "12.10.0": minutesAgo(1440) });
    expect(at.result.status).toBe("raise");
    await skipped(/release-age wait/, {}, { "12.10.0": minutesAgo(1439) });
  });

  it("reads the wait from the base file, defaulting to a day", async () => {
    const times = { "12.10.0": minutesAgo(2000) };
    await skipped(/release-age wait/, { base: "minimumReleaseAge: 4320 # three days\n" }, times);
    expect((await raise({ base: "trustLockfile: true\n" }, times)).result.status).toBe("raise");
    await skipped(/release-age wait/, { base: "trustLockfile: true\n" }, { "12.10.0": minutesAgo(1439) });
    for (const value of ["1.5", '"1440"', "soon", ""]) {
      await skipped(/whole number/, { base: `minimumReleaseAge: ${value}\n` });
    }
    for (const base of [
      '"minimumReleaseAge": 4320\n',
      "'minimumReleaseAge': 4320\n",
      "? minimumReleaseAge\n: 4320\n",
      "{ minimumReleaseAge: 4320 }\n",
      "minimumReleaseAge:\n  4320\n",
      "minimumReleaseAge: 1440\nminimumReleaseAge: 4320\n",
    ]) {
      await skipped(/whole number/, { base }, times);
    }
    for (const base of [
      '"minimumRelease\\u0041ge": 4320\n',
      '  "minimumRelease\\u0041ge": 4320\n',
      '? "minimumRelease\\u0041ge"\n: 4320\n',
      '{ "minimumRelease\\u0041ge": 4320 }\n',
      'trustLockfile: true\n"minimumRelease\\u0041ge": 4320\n',
      'trustLockfile: true\r"minimumRelease\\u0041ge": 4320\n',
      "<<: *shared\n",
    ]) {
      await skipped(/plain keys/, { base }, times);
    }
    const list = "packages:\n- apps/*\n\nallowBuilds:\n  '@scope/a': false\r\n";
    expect((await raise({ base: list }, times)).result.status).toBe("raise");
    const near = "# minimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - foo\n";
    expect((await raise({ base: near }, times)).result.status).toBe("raise");
  });

  it("changes nothing without a readable publish time", async () => {
    for (const times of [null, {}, { "12.10.0": "yesterday" }, { "12.10.0": 0 }]) {
      await skipped(/no publish time/, {}, times);
    }
    const fetchTimes = async () => {
      throw new Error("timeout");
    };
    const files = { workspace: workspace(LINE), base: BASE, manifest: manifest(), lockfile: LOCK };
    expect(await raisePnpm(files, { fetchTimes, now: NOW })).toEqual({
      status: "skipped",
      reason: "the registry request failed",
    });
  });

  it("edits only the top-level packageManager value", async () => {
    const before =
      '{"config":{"packageManager":"pnpm@12.6.0"},\n\t"packageManager" :  "pnpm@12.6.0",\n  "list": ["packageManager"]}';
    const { result } = await raise({ manifest: before });
    expect(result).toMatchObject({ manifest: before.replace(':  "pnpm@12.6.0"', ':  "pnpm@12.10.0"') });
  });

  it("keeps CRLF line endings in both files", async () => {
    const crlf = (text: string) => text.replaceAll("\n", "\r\n");
    const { result } = await raise({ workspace: crlf(workspace(LINE)), manifest: crlf(manifest()) });
    expect(result).toMatchObject({ workspace: crlf(BASE), manifest: crlf(manifest("pnpm@12.10.0")) });
  });

  it("removes an overrides block at the end of the file with the blank line before it", async () => {
    const { result } = await raise({ workspace: `${BASE}\noverrides:\n  ${LINE}\n` });
    expect(result).toMatchObject({ workspace: BASE });
  });
});

describe("refuseManifest", () => {
  const nested = (pin: string) => `{"config":{"packageManager":"pnpm@12.6.0"},"packageManager":"${pin}"}\n`;
  const refuse = (before: string, after: string, times: unknown = OLD, base = BASE) =>
    refuseManifest({ before, after, base }, { fetchTimes: async () => times, now: NOW });

  it("passes no change without a request, and exactly what a raise writes", async () => {
    const fetchTimes = vi.fn();
    expect(await refuseManifest({ before: "{", after: "{", base: BASE }, { fetchTimes })).toBeNull();
    expect(fetchTimes).not.toHaveBeenCalled();
    expect(await refuse(manifest(), manifest("pnpm@12.10.0"))).toBeNull();
    expect(await refuse(nested("pnpm@12.6.0"), nested("pnpm@12.10.0"))).toBeNull();
  });

  it("refuses any other change", async () => {
    expect(await refuse(manifest(), manifest("pnpm@12.10.0").replace('"x"', '"y"'))).toMatch(/more than the pin/);
    expect(await refuse(manifest(), manifest().replace('"x"', '"y"'))).toMatch(/not higher/);
    expect(await refuse(manifest(), manifest("pnpm@12.5.9"))).toMatch(/not higher/);
    expect(await refuse(manifest(), manifest("pnpm@13.0.0"))).toMatch(/not higher/);
    expect(await refuse(manifest(), "null")).toMatch(/exactly/);
    expect(await refuse(manifest("pnpm@12.6.0+sha512.a"), manifest("pnpm@12.10.0"))).toMatch(/exactly/);
  });

  it("refuses a pin the registry does not date past the wait", async () => {
    const after = manifest("pnpm@12.10.0");
    expect(await refuse(manifest(), after, { "12.10.0": minutesAgo(1439) })).toMatch(/release-age wait/);
    expect(await refuse(manifest(), after, {})).toMatch(/no publish time/);
    expect(await refuse(manifest(), after, OLD, '"minimumReleaseAge": 1440\n')).toMatch(/plain keys/);
  });
});

describe("raise-pnpm.mjs run in a directory", () => {
  const script = join(__dirname, "..", ".github", "scripts", "raise-pnpm.mjs");
  const run = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "airlock-pnpm-"));
    try {
      for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
      const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
      const after = Object.fromEntries(Object.keys(files).map((name) => [name, readFileSync(join(dir, name), "utf8")]));
      return { code: result.status, output: result.stdout, after };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const files = (lines: string[], pin?: string) => ({
    "package.json": manifest(pin),
    "pnpm-workspace.base.yaml": BASE,
    "pnpm-workspace.yaml": workspace(...lines),
    "pnpm-lock.yaml": LOCK,
  });

  // Neither case reaches the registry.
  it("is silent without a pnpm line, and warns once when it declines one, writing nothing", () => {
    const quiet = files([]);
    expect(run(quiet)).toEqual({ code: 0, output: "", after: quiet });
    const declined = files([LINE], "pnpm@12.6.0+sha512.abc");
    const result = run(declined);
    expect(result).toMatchObject({ code: 0, after: declined });
    expect(result.output.match(/::warning::/g)).toHaveLength(1);
  });
});
