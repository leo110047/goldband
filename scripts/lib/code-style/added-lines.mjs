import { config, run, ToolError } from './config.mjs';

// Every added-line rule reads the raw staged text: `--text` keeps `-diff`
// paths readable, and `--no-ext-diff`/`--no-textconv` keep a repository's
// diff drivers from rewriting or hiding it. A Git failure is a check failure,
// never an empty change.
const DIFF_ARGS = [
  'diff',
  '--cached',
  '--unified=0',
  '--text',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
];

// The diff holds the removed and the added text; both are bounded by the
// largest file limit the gate reads.
const DIFF_MAX_BUFFER =
  4 *
  Math.max(
    config.maxTextBytes,
    config.maxGeneratedTextBytes,
    config.maxBinaryBytes,
  );

// The index does not change during one run; several rules read each file.
const cache = new Map();

export function getAddedLines(file) {
  return stagedChange(file).added;
}

// Each hunk keeps its removed text beside its added lines, for rules that
// compare a line with the line it replaced.
export function getChangedHunks(file) {
  return stagedChange(file).hunks;
}

function stagedChange(file) {
  if (!cache.has(file)) cache.set(file, readStagedChange(file));
  return cache.get(file);
}

function readStagedChange(file) {
  const result = run('git', [...DIFF_ARGS, '--', `:(top,literal)${file}`], {
    maxBuffer: DIFF_MAX_BUFFER,
  });
  if (result.error || result.status !== 0) {
    throw new ToolError(
      `check failed: cannot read staged added lines of ${file}`,
      result.error?.message || result.stderr?.trim(),
    );
  }
  const state = { added: [], hunks: [], newLine: null };
  for (const rawLine of result.stdout.split('\n')) {
    updateChangeState(state, rawLine);
  }
  return { added: state.added, hunks: state.hunks };
}

// With `--unified=0` a hunk holds only removed lines, added lines, and
// "\ No newline" markers. File headers precede the first hunk, so an added
// line whose text starts with "++" is still an added line.
function updateChangeState(state, rawLine) {
  const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  if (hunk) {
    state.newLine = Number(hunk[1]);
    state.hunks.push({ removed: [], added: [] });
    return;
  }
  if (state.newLine === null) return;
  const current = state.hunks.at(-1);
  if (rawLine.startsWith('-')) {
    current.removed.push(rawLine.slice(1));
    return;
  }
  if (!rawLine.startsWith('+')) return;
  const source = { line: state.newLine, text: rawLine.slice(1) };
  state.added.push(source);
  current.added.push(source);
  state.newLine += 1;
}
