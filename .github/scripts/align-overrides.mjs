// Dependency-free: the audit jobs never populate node_modules, so no YAML or semver library is available.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ENTRY = /^(\s+(?:"([^"]+)"|'([^']+)'|([^\s"'#][^:]*?)):\s+(["']?))([^"'#\s]+)(\5[^\r\n]*?)(\r?)$/;
const CARET = /^\^(\d+)\.(\d+)\.(\d+)$/;
const COMPARATOR = /^(<=|>=|<|>|=)?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function overrideLines(lines) {
  const start = lines.findIndex((line) => /^overrides:\s*(#.*)?$/.test(line));
  if (start === -1) return [];
  const found = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[^\s#]/.test(lines[i])) break;
    found.push(i);
  }
  return found;
}

const keyOf = (match) => match[2] ?? match[3] ?? match[4];

/** The override entries of `lines` whose key the base file does not hold. */
export function generatedOverrides(lines, base) {
  const baseLines = base.split("\n");
  const managed = new Set();
  for (const i of overrideLines(baseLines)) {
    const match = ENTRY.exec(baseLines[i]);
    if (match) managed.add(keyOf(match));
  }
  const entries = [];
  for (const i of overrideLines(lines)) {
    const match = ENTRY.exec(lines[i]);
    if (!match) continue;
    const key = keyOf(match);
    if (managed.has(key)) continue;
    const at = key.indexOf("@", 1);
    const name = at === -1 ? key : key.slice(0, at);
    entries.push({ i, match, name, selector: at === -1 ? "" : key.slice(at + 1), target: match[6] });
  }
  return entries;
}

export function caretParts(target) {
  const caret = CARET.exec(target);
  return caret ? caret.slice(1).map(Number) : null;
}

export const compareParts = (a, b) => a.reduce((diff, part, i) => diff || part - b[i], 0);

// Semver precedence: a release sorts above its prereleases, and numeric identifiers below text ones.
function compareVersions(a, b) {
  const core = compareParts(a.parts, b.parts);
  if (core || (!a.pre.length && !b.pre.length)) return core;
  if (!a.pre.length || !b.pre.length) return a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [m, n] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (m && n) return Number(x) - Number(y);
    if (m !== n) return m ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

const ANY = { low: null, high: null };

// Of two bounds on the same side, the narrower one: `side` is 1 for a lower bound, -1 for an upper one.
function tighter(a, b, side) {
  if (!a || !b) return a ?? b;
  const diff = compareVersions(a.version, b.version) * side;
  if (diff) return diff > 0 ? a : b;
  return a.inclusive ? b : a;
}

function intersect(a, b) {
  const low = tighter(a.low, b.low, 1);
  const high = tighter(a.high, b.high, -1);
  if (!low || !high) return { low, high };
  const diff = compareVersions(low.version, high.version);
  return diff < 0 || (diff === 0 && low.inclusive && high.inclusive) ? { low, high } : null;
}

// npm's caret never admits a later version's prerelease, so an overlap of prereleases alone is none.
function holdsRelease({ low, high }) {
  const [major, minor, patch] = low.version.parts;
  const next = low.inclusive || low.version.pre.length ? patch : patch + 1;
  const diff = compareVersions({ parts: [major, minor, next], pre: [] }, high.version);
  return diff < 0 || (diff === 0 && high.inclusive);
}

/** A selector as a list of intervals, or null when any part of it does not parse. */
function parseSelector(selector) {
  const intervals = [];
  for (const set of selector.split("||")) {
    const comparators = set.trim().split(/\s+/);
    let interval = ANY;
    let empty = false;
    for (const comparator of comparators) {
      const match = COMPARATOR.exec(comparator);
      if (!match) return null;
      const [, operator = "=", major, minor, patch, pre] = match;
      const version = { parts: [major, minor, patch].map(Number), pre: pre ? pre.split(".") : [] };
      const bound = { version, inclusive: operator.includes("=") };
      const low = operator.startsWith("<") ? null : bound;
      const high = operator.startsWith(">") ? null : bound;
      const next = intersect(interval, { low, high });
      if (next) interval = next;
      else empty = true;
    }
    if (!empty) intervals.push(interval);
  }
  return intervals;
}

/** Whether a selector covers a release, or null when it does not parse. */
export function covers(selector, parts) {
  const bound = { version: { parts, pre: [] }, inclusive: true };
  return parseSelector(selector)?.some((range) => intersect(range, { low: bound, high: bound })) ?? null;
}

// npm's caret: the leftmost non-zero part is fixed. `-0` keeps the next release's prereleases out.
function caretInterval([major, minor, patch]) {
  const next = major ? [major + 1, 0, 0] : minor ? [0, minor + 1, 0] : [0, 0, patch + 1];
  return {
    low: { version: { parts: [major, minor, patch], pre: [] }, inclusive: true },
    high: { version: { parts: next, pre: ["0"] }, inclusive: false },
  };
}

// Only lines the fix added with a plain caret target move, and only upwards. A line rises to the highest
// target for its package and major (all 0.x targets share one group), and to any higher target whose
// vulnerable range holds a release the line's own caret range allows, whatever the major. Both rules
// repeat until nothing changes. A selector that does not parse never raises a line by its range.
export function alignOverridesCounted(workspace, base) {
  const lines = workspace.split("\n");
  const entries = generatedOverrides(lines, base).flatMap((entry) => {
    const parts = entry.selector && caretParts(entry.target);
    return parts ? [{ ...entry, parts, ranges: parseSelector(entry.selector) ?? [] }] : [];
  });

  let changed = true;
  const raise = (entry, to) => {
    if (compareParts(to.parts, entry.parts) <= 0) return;
    entry.parts = to.parts;
    entry.target = to.target;
    changed = true;
  };
  while (changed) {
    changed = false;
    for (const a of entries) {
      for (const b of entries) {
        if (a.name === b.name && a.parts[0] === b.parts[0]) raise(a, b);
      }
    }
    for (const a of entries) {
      for (const b of entries) {
        if (a.name !== b.name) continue;
        const shared = b.ranges.map((range) => intersect(caretInterval(a.parts), range));
        if (shared.some((range) => range && holdsRelease(range))) raise(a, b);
      }
    }
  }

  let raised = 0;
  for (const { i, match, target } of entries) {
    if (target === match[6]) continue;
    lines[i] = `${match[1]}${target}${match[7]}${match[8]}`;
    raised++;
  }
  return { text: lines.join("\n"), raised };
}

export const alignOverrides = (workspace, base) => alignOverridesCounted(workspace, base).text;

// import.meta.url is realpath'd, argv[1] is not: compare like with like on symlinked checkouts.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const base = readFileSync("pnpm-workspace.base.yaml", "utf8");
  const file = "pnpm-workspace.yaml";
  const { text, raised } = alignOverridesCounted(readFileSync(file, "utf8"), base);
  writeFileSync(file, text);
  console.log(`Aligned ${raised} override target(s)`);
}
