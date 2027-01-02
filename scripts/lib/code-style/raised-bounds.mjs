import { getChangedHunks } from './added-lines.mjs';
import { advisory } from './issues.mjs';

// A staged line that differs from the line it replaced only by a larger number,
// and that names a timeout, limit, cap, or retry count. The scan cannot tell a
// corrected boundary from a bound raised to hide slow or failing code, so it
// advises and never blocks.
const BOUND_WORD = /\b(?:timeouts?|limits?|caps?|retry|retries|attempts)\b/i;
// A unit may follow the digits (`30s`); it stays in the compared text, so only
// values in the same unit are compared.
const NUMBER = /\b\d[\d_]*(?:\.\d+)?(?=[a-zA-Z]*\b)/g;

export function checkRaisedBounds(file, issues) {
  for (const hunk of getChangedHunks(file)) {
    const replaced = removedBoundsByText(hunk.removed);
    for (const source of hunk.added) {
      const before = replaced.get(maskNumbers(source.text))?.shift();
      const raised = before && raisedBound(before, source.text);
      if (!raised) continue;
      issues.push(
        advisory(
          'raised-bound',
          file,
          `timeout, limit, cap, or retry count raised (${raised}); a larger bound does not fix slow or failing code`,
          source.line,
        ),
      );
    }
  }
}

// An added line replaced the removed line whose text is the same apart from its
// numbers, wherever other lines were added or removed in the hunk.
function removedBoundsByText(removed) {
  const byText = new Map();
  for (const line of removed) {
    if (!BOUND_WORD.test(identifierWords(line))) continue;
    const text = maskNumbers(line);
    if (!byText.has(text)) byText.set(text, []);
    byText.get(text).push(line);
  }
  return byText;
}

function raisedBound(before, after) {
  const oldValues = numbers(before);
  const newValues = numbers(after);
  const anyLower = newValues.some((value, index) => value < oldValues[index]);
  const firstHigher = newValues.findIndex(
    (value, index) => value > oldValues[index],
  );
  if (anyLower || firstHigher === -1) return null;
  return `${oldValues[firstHigher]} -> ${newValues[firstHigher]}`;
}

function maskNumbers(text) {
  return text.replace(NUMBER, '#');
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
