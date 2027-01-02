import { getChangedHunks } from './added-lines.mjs';
import { advisory } from './issues.mjs';

// A staged line that differs from the line it replaced only by a larger number,
// and that names a timeout, limit, cap, or retry count. The scan cannot tell a
// corrected boundary from a bound raised to hide slow or failing code, so it
// advises and never blocks.
const BOUND_WORD = /\b(?:timeouts?|limits?|caps?|retry|retries|attempts)\b/i;
const NUMBER = /\b\d[\d_]*(?:\.\d+)?\b/g;

export function checkRaisedBounds(file, issues) {
  for (const hunk of getChangedHunks(file)) {
    if (hunk.removed.length !== hunk.added.length) continue;
    hunk.added.forEach((source, index) => {
      const raised = raisedBound(hunk.removed[index], source.text);
      if (!raised) return;
      issues.push(
        advisory(
          'raised-bound',
          file,
          `timeout, limit, cap, or retry count raised (${raised}); a larger bound does not fix slow or failing code`,
          source.line,
        ),
      );
    });
  }
}

function raisedBound(before, after) {
  if (!BOUND_WORD.test(identifierWords(after))) return null;
  if (before.replace(NUMBER, '#') !== after.replace(NUMBER, '#')) return null;
  const oldValues = numbers(before);
  const newValues = numbers(after);
  const anyLower = newValues.some((value, index) => value < oldValues[index]);
  const firstHigher = newValues.findIndex(
    (value, index) => value > oldValues[index],
  );
  if (anyLower || firstHigher === -1) return null;
  return `${oldValues[firstHigher]} -> ${newValues[firstHigher]}`;
}

// `hostTimeoutMs` and `MAX_RETRIES` name their bound inside one identifier.
function identifierWords(text) {
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
}

function numbers(text) {
  return (text.match(NUMBER) || []).map((value) =>
    Number(value.replaceAll('_', '')),
  );
}
