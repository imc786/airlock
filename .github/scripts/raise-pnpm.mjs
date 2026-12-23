// Dependency-free: the audit jobs never populate node_modules. An override cannot move pnpm itself,
// because `packageManager` decides the version, so its advisories are fixed by raising that field.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { caretParts, compareParts, covers, generatedOverrides, overrideLines } from "./align-overrides.mjs";

const PIN = /^pnpm@(\d+)\.(\d+)\.(\d+)$/;
const STRING = /"(?:[^"\\]|\\.)*"/.source;

// The span of the top-level `packageManager` value, so that nothing else in the file is rewritten.
function pinSpan(manifest) {
  const tokens = new RegExp(`${STRING}|[{}[\\]]`, "g");
  const value = new RegExp(`\\s*:\\s*(${STRING})`, "y");
  let depth = 0;
  let span = null;
  for (let token = tokens.exec(manifest); token; token = tokens.exec(manifest)) {
    if (token[0] === "{" || token[0] === "[") depth++;
    else if (token[0] === "}" || token[0] === "]") depth--;
    else if (depth === 1 && JSON.parse(token[0]) === "packageManager") {
      value.lastIndex = tokens.lastIndex;
      const found = value.exec(manifest);
      if (found) span = { start: value.lastIndex - found[1].length, end: value.lastIndex, text: found[1] };
    }
  }
  return span;
}

/** pnpm's release-age wait in minutes, or null when the base file is written in any way this cannot read. */
export function releaseAge(base) {
  const lines = base.split(/\r?\n/).filter((line) => line.trim() && !/^\s*#/.test(line));
  // Quoted keys can hide the setting behind an escape, so every top-level line must be a plain key.
  const plain = /^(?:[A-Za-z][\w-]*[ \t]*:(?:\s|$)|-\s)/;
  if (base.includes("\r") && /\r(?!\n)/.test(base)) return null;
  if ((lines.length && /^\s/.test(lines[0])) || lines.some((line) => /^\S/.test(line) && !plain.test(line)))
    return null;
  const mentions = lines.filter((line) => /minimumReleaseAge(?![A-Za-z])/.test(line.replace(/\s#.*$/, "")));
  if (!mentions.length) return 1440;
  const setting = mentions.length === 1 && /^minimumReleaseAge[ \t]*:[ \t]*(\d+)\s*(\s#.*)?$/.exec(mentions[0]);
  return setting ? Number(setting[1]) : null;
}

// A project can also depend on pnpm. Its lockfile document is the one without pnpm's own record.
const isDependency = (lockfile) =>
  lockfile
    .split(/^---\r?$/m)
    .some((doc) => !/^\s+packageManagerDependencies:/m.test(doc) && /^ {2}["']?pnpm@\d[^:\s]*:\r?$/m.test(doc));

function withoutLines(workspace, drop) {
  const lines = workspace.split("\n").filter((_, i) => !drop.has(i));
  const block = overrideLines(lines);
  if (!block.some((i) => /^\s+\S/.test(lines[i]))) {
    const header = lines.findIndex((line) => /^overrides:\s*(#.*)?$/.test(line));
    const blank = (i) => /^\r?$/.test(lines[i] ?? "-");
    // The block goes with its own blank line, which at the end of a file is the one before it.
    if (blank(header + 1) && header + 2 < lines.length) lines.splice(header, 2);
    else if (header + 2 === lines.length && blank(header - 1)) lines.splice(header - 1, 2);
    else lines.splice(header, 1);
  }
  return lines.join("\n");
}

// The exact pnpm@X.Y.Z pin, or the reason it cannot be read and edited in place.
function readPin(manifest) {
  let pin;
  try {
    pin = JSON.parse(manifest)?.packageManager;
  } catch {
    return { reason: "package.json is not valid JSON" };
  }
  const match = typeof pin === "string" ? PIN.exec(pin) : null;
  if (!match) return { reason: "packageManager is not exactly pnpm@X.Y.Z" };
  const span = pinSpan(manifest);
  if (span?.text !== JSON.stringify(pin)) return { reason: "the packageManager value cannot be edited in place" };
  return { parts: match.slice(1).map(Number), span };
}

const withPin = (manifest, { start, end }, to) => `${manifest.slice(0, start)}"pnpm@${to}"${manifest.slice(end)}`;

/** What the files alone allow: nothing to do, a reason to change nothing, or the raise to make. */
export function planRaise({ workspace, base, manifest, lockfile }) {
  const entries = generatedOverrides(workspace.split("\n"), base).filter((entry) => entry.name === "pnpm");
  if (!entries.length) return { status: "none" };
  const skip = (reason) => ({ status: "skipped", reason });

  const pin = readPin(manifest);
  if (pin.reason) return skip(pin.reason);

  // Follow the lines whose range covers the pin, then the raised pin. Any other concerns a dependency.
  const from = pin.parts;
  const used = new Set();
  let target = from;
  for (;;) {
    const covering = entries.map((entry) => ({ entry, hit: covers(entry.selector, target) }));
    if (covering.some(({ hit }) => hit === null)) return skip("a pnpm override selector cannot be read");
    const hits = covering.filter(({ hit }) => hit).map(({ entry }) => entry);
    if (!hits.length) break;
    const targets = hits.map((entry) => caretParts(entry.target));
    if (targets.some((parts) => !parts)) return skip("a pnpm override target is not a plain caret");
    const next = targets.reduce((a, b) => (compareParts(b, a) > 0 ? b : a));
    if (next[0] !== from[0]) return skip("the pnpm fix is in another major, which needs the migration checklist");
    if (compareParts(next, target) <= 0) return skip("a pnpm override target is not above the versions it covers");
    for (const entry of hits) used.add(entry.i);
    target = next;
  }
  if (!used.size) return { status: "none" };

  const to = target.join(".");
  return {
    status: "raise",
    from: from.join("."),
    to,
    manifest: withPin(manifest, pin.span, to),
    workspace: isDependency(lockfile) ? workspace : withoutLines(workspace, used),
  };
}

// Why a version may not be used yet, or null. `fetchTimes` returns the registry's `time` map.
async function tooYoung(version, base, { fetchTimes, now = Date.now() }) {
  const age = releaseAge(base);
  if (age === null) return "minimumReleaseAge is not a plain whole number in a base file of plain keys";
  let published;
  try {
    published = (await fetchTimes())?.[version];
  } catch {
    return "the registry request failed";
  }
  const time = typeof published === "string" ? Date.parse(published) : Number.NaN;
  if (Number.isNaN(time)) return `the registry gives no publish time for pnpm ${version}`;
  return now - time < age * 60_000 ? `pnpm ${version} is still inside the release-age wait` : null;
}

// pnpm's own release-age check does not read packageManagerDependencies, so this is the only one.
export async function raisePnpm(files, options) {
  const plan = planRaise(files);
  if (plan.status !== "raise") return plan;
  const reason = await tooYoung(plan.to, files.base, options);
  return reason ? { status: "skipped", reason } : plan;
}

/** Why `after` is not `before` with, at most, a higher pin in the same major past the wait, or null. */
export async function refuseManifest({ before, after, base }, options) {
  if (before === after) return null;
  const [old, next] = [readPin(before), readPin(after)];
  if (old.reason ?? next.reason) return old.reason ?? next.reason;
  if (old.parts[0] !== next.parts[0] || compareParts(next.parts, old.parts) <= 0) {
    return "the pin is not higher in the same major";
  }
  const to = next.parts.join(".");
  if (withPin(before, old.span, to) !== after) return "package.json changes more than the pin";
  return tooYoung(to, base, options);
}

async function registryTimes() {
  const response = await fetch("https://registry.npmjs.org/pnpm", { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).time;
}

// import.meta.url is realpath'd, argv[1] is not: compare like with like on symlinked checkouts.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = (path) => readFileSync(path, "utf8");
  const [base, manifest] = [read("pnpm-workspace.base.yaml"), read("package.json")];
  const options = { fetchTimes: registryTimes };
  // `--check FILE` judges a proposed package.json against this checkout's and writes nothing.
  if (process.argv[2] === "--check") {
    const reason = await refuseManifest({ before: manifest, after: read(process.argv[3]), base }, options);
    if (reason) console.log(`::error::package.json refused: ${reason}.`);
    process.exit(reason ? 1 : 0);
  }
  const files = { workspace: read("pnpm-workspace.yaml"), base, manifest, lockfile: read("pnpm-lock.yaml") };
  const result = await raisePnpm(files, options);
  if (result.status === "raise") {
    writeFileSync("package.json", result.manifest);
    writeFileSync("pnpm-workspace.yaml", result.workspace);
    console.log(`Raised pnpm ${result.from} to ${result.to}`);
  } else if (result.status === "skipped") {
    console.log(`::warning::pnpm not raised: ${result.reason}.`);
  }
}
