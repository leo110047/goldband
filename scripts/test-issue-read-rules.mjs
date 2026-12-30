#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  partialIssueRead,
} = require('../hooks/scripts/lib/hook-router/issue-read-rules.js');
const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-read-'));

const PARTIAL = [
  // Text output: the body alone, or the comments alone.
  'gh issue view 5',
  'gh issue view 5 --comments',
  'gh issue view 5 --repo owner/repo -c',
  'gh issue -R owner/repo view 5',
  'gh pr view 18',
  'gh pr view',
  'gh pr view 18 --comments | head -50',
  // --json lists one half.
  'gh issue view 5 --json title,body',
  'gh issue view 5 --json comments',
  'gh issue view 5 --json=body',
  'gh pr view 18 --json body --jq .body',
  // Not the first command, launched by path, wrapper, or another program.
  'cd /repo && gh issue view 5 --comments 2>&1 | cut -c1-200',
  'GH_PAGER=cat /opt/homebrew/bin/gh issue view 5',
  'env GH_PAGER=cat gh issue view 5',
  'echo start; gh issue view 5\necho done',
  'gh issue view 5 \\\n  --repo owner/repo',
  'xargs -n1 gh issue view < numbers.txt',
  // Nested command text.
  "bash -lc 'gh issue view 5 --comments'",
  'BODY="$(gh issue view 5 --json body --jq .body)"',
  'echo `gh issue view 5`',
  // One of several reads is partial.
  'gh issue view 5 --json title,body,comments && gh issue view 6',
];

const WHOLE_OR_UNRELATED = [
  'gh issue view 5 --json title,body,comments',
  'gh issue view 5 --repo owner/repo --json title,body,comments',
  'gh issue view 5 --json=title,body,comments',
  "gh issue view 5 --json 'title, body, comments'",
  'gh issue view 5 --json body --json comments',
  'gh pr view 18 --json title,body,comments,reviews | jq -r .body',
  "bash -lc 'gh issue view 5 --json title,body,comments'",
  // Neither half: metadata alone.
  'gh pr view 18 --json mergeable,mergeStateStatus --jq .mergeable',
  'gh issue view 5 --json title,state,labels',
  // A field list computed at run time is outside the static check.
  'gh issue view 5 --json "$FIELDS"',
  // No thread output.
  'gh issue view 5 --web',
  'gh pr view 18 -w',
  'gh issue view --help',
  'gh issue view -h',
  // Other gh commands, and command-shaped data.
  'gh issue list --state open',
  'gh pr checks 18 --watch',
  "gh issue comment 5 --body 'see gh issue view 5 --comments'",
  "gh pr create --title 'pr view' --body x",
  "git commit -m 'docs: gh issue view --comments prints comments only'",
  'echo gh issue view 5',
  "rg 'gh issue view' docs",
  "cat <<'EOF'\ngh issue view 5 --comments\nEOF",
  'node -e \'x = "$(gh issue view 5)"\'',
  'ls',
];

function runCodexRouter(command) {
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'codex', 'hooks', 'hook-router.js')],
    {
      cwd: root,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        GOLDBAND_DATA_DIR: temp,
        GOLDBAND_USAGE_FILE: path.join(temp, 'usage-events.jsonl'),
        GOLDBAND_STYLE_GATE_SCRIPT: path.join(temp, 'no-style-checker'),
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

try {
  for (const command of PARTIAL) {
    assert.match(
      partialIssueRead(command) || '',
      /Read both together: gh (?:issue|pr) view <number> --json title,body,comments\./,
      command,
    );
  }
  for (const command of WHOLE_OR_UNRELATED) {
    assert.equal(partialIssueRead(command), null, command);
  }

  assert.match(partialIssueRead('gh pr view 18'), /^gh pr view prints half/);
  assert.match(
    partialIssueRead('gh issue view 5 --json body'),
    /^--json lists body without comments\./,
  );
  assert.match(
    partialIssueRead('gh issue view 5 --json comments'),
    /^--json lists comments without body\./,
  );
  // A command the shared parser cannot analyze is left to Gate A.
  assert.equal(partialIssueRead("env -S 'gh issue view $N'"), null);
  assert.equal(partialIssueRead(undefined), null);

  const denied = runCodexRouter(
    'gh issue view 5 --comments',
  ).hookSpecificOutput;
  assert.equal(denied.hookEventName, 'PreToolUse');
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /--json title,body,comments/);
  assert.deepEqual(
    runCodexRouter('gh issue view 5 --json title,body,comments'),
    {},
  );
  const usage = fs.readFileSync(path.join(temp, 'usage-events.jsonl'), 'utf8');
  assert.match(usage, /partial-issue-read/);

  console.log(
    'ok - partial issue and pull request reads are named, whole reads and unrelated commands pass, Codex denies natively',
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
