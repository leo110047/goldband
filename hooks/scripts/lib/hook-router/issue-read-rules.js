const { inspectShellCommand } = require('./shell-policy');

// `gh issue view` and `gh pr view` return half of a thread unless both halves
// are requested: plain output has the body with only a comment count,
// `--comments` has the comments without the body, and `--json` returns only
// the listed fields. A read is whole when `--json` lists both `body` and
// `comments`, and it reads no thread text when it lists neither.
const THREAD_KINDS = new Set(['issue', 'pr']);
const VALUE_OPTIONS = new Set([
  '-R',
  '--repo',
  '-q',
  '--jq',
  '-t',
  '--template',
]);
// `--web` opens a browser and `--help` prints usage; neither prints the thread.
const NO_THREAD_OUTPUT = /^(?:--web|--help|-[cwh]*[wh][cwh]*)$/;

// Arguments after `gh <kind> view`. `--repo` is inherited from the kind
// command, so it may precede `view`.
function viewCall(words) {
  if (words[0] !== 'gh') return null;
  const names = [];
  let index = 1;
  for (; index < words.length && names.length < 2; index += 1) {
    const word = words[index];
    if (word === '-R' || word === '--repo') index += 1;
    else if (!word.startsWith('-')) names.push(word);
  }
  return THREAD_KINDS.has(names[0]) && names[1] === 'view'
    ? { kind: names[0], args: words.slice(index) }
    : null;
}

// One `--json` option at `index`: its literal field list and how many words
// it spans, or null for any other word.
function jsonOption(args, index) {
  const word = args[index];
  if (word.startsWith('--json='))
    return { list: word.slice('--json='.length), width: 1 };
  if (word === '--json') return { list: args[index + 1] || '', width: 2 };
  return null;
}

// The fields `--json` lists (null without `--json`), and whether the call
// prints the thread at all.
function jsonFields(args) {
  let fields = null;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (NO_THREAD_OUTPUT.test(word)) return { printsThread: false };
    const option = jsonOption(args, index);
    if (option) {
      fields = [...(fields || []), ...option.list.split(',')];
      index += option.width - 1;
    } else if (VALUE_OPTIONS.has(word)) index += 1;
  }
  return { printsThread: true, fields };
}

// Only a literal field list counts: one computed when the command runs is
// outside this static check.
function missingJsonHalf(fields) {
  if (fields.some((field) => field.includes('$'))) return null;
  const names = new Set(fields.map((field) => field.trim()));
  if (names.has('body') === names.has('comments')) return null;
  return names.has('body')
    ? '--json lists body without comments.'
    : '--json lists comments without body.';
}

function partialRead({ kind, args }) {
  const { printsThread, fields } = jsonFields(args);
  if (!printsThread) return null;
  const missing = fields
    ? missingJsonHalf(fields)
    : `gh ${kind} view prints half of the thread: the body with a comment count, or the comments without the body under --comments.`;
  if (!missing) return null;
  return `${missing} Read both together: gh ${kind} view <number> --json title,body,comments. For metadata alone, list neither field.`;
}

// The reason a `gh issue view` or `gh pr view` in the command reads half of a
// thread, or null. This guards a reading workflow, not a safety boundary, so a
// command the shared parser cannot analyze is not reported here.
function partialIssueRead(command) {
  const text = String(command || '');
  if (!text.includes('gh') || !text.includes('view')) return null;
  const { risk } = inspectShellCommand(
    text,
    (name) => name === 'gh',
    (words) => {
      const call = viewCall(words);
      return call ? partialRead(call) : null;
    },
  );
  return risk;
}

module.exports = { partialIssueRead };
