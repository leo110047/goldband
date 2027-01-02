#!/usr/bin/env node

// Raised-bound advisory: a staged line that differs from the line it replaced
// only by a larger number, on a line naming a timeout, limit, cap, or retry
// count, is advised and never blocks.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoRoot = process.cwd();
const checker = path.join(repoRoot, 'scripts', 'check-code-style.mjs');
const RULE = 'raised-bound';

const tests = [
  ['a raised timeout is advisory and keeps exit 0', testRaisedTimeoutAdvises],
  ['camelCase and separated numbers are read', testIdentifierAndSeparators],
  ['a number with a unit suffix is read', testUnitSuffix],
  ['a line added beside the bound does not hide it', testAddedNeighbour],
  ['a lowered bound is silent', testLoweredBoundSilent],
  ['a raised number on an unrelated line is silent', testUnrelatedLineSilent],
  ['a new bound with no replaced line is silent', testNewBoundSilent],
  ['a line whose text also changed is silent', testChangedTextSilent],
  ['mixed raised and lowered numbers are silent', testMixedDirectionSilent],
];

for (const [name, test] of tests) {
  test();
  console.log(`ok - ${name}`);
}

function testRaisedTimeoutAdvises() {
  const result = stagedChange(
    'const header = 1;\nconst REQUEST_TIMEOUT_MS = 5000;\n',
    'const header = 1;\nconst REQUEST_TIMEOUT_MS = 30000;\n',
  );
  assertEqual(result.status, 0, result.stdout + result.stderr);
  const [issue, ...rest] = advisories(result);
  assertEqual(rest.length, 0, result.stdout);
  assertEqual(issue.file, 'src/client.js');
  assertEqual(issue.line, 2);
  assertIncludes(issue.message, '5000 -> 30000');
  assertEqual(JSON.parse(result.stdout).violations.length, 0, result.stdout);
}

function testIdentifierAndSeparators() {
  const result = stagedChange(
    'export const options = { maxRetries: 3, hostTimeoutMs: 5_000 };\n',
    'export const options = { maxRetries: 3, hostTimeoutMs: 60_000 };\n',
  );
  assertEqual(advisories(result).length, 1, result.stdout);
  assertIncludes(advisories(result)[0].message, '5000 -> 60000');
}

function testUnitSuffix() {
  const raised = stagedChange(
    "export const timeout = '30s';\n",
    "export const timeout = '300s';\n",
  );
  assertEqual(advisories(raised).length, 1, raised.stdout);
  assertIncludes(advisories(raised)[0].message, '30 -> 300');
  const otherUnit = stagedChange(
    "export const timeout = '30s';\n",
    "export const timeout = '500ms';\n",
  );
  assertEqual(advisories(otherUnit).length, 0, otherUnit.stdout);
}

function testAddedNeighbour() {
  const result = stagedChange(
    'const REQUEST_TIMEOUT_MS = 5000;\n',
    '// CI is slow\nconst REQUEST_TIMEOUT_MS = 30000;\n',
  );
  assertEqual(advisories(result).length, 1, result.stdout);
  assertEqual(advisories(result)[0].line, 2);
  assertIncludes(advisories(result)[0].message, '5000 -> 30000');
}

function testLoweredBoundSilent() {
  const result = stagedChange(
    'const REQUEST_TIMEOUT_MS = 30000;\n',
    'const REQUEST_TIMEOUT_MS = 5000;\n',
  );
  assertEqual(advisories(result).length, 0, result.stdout);
}

function testUnrelatedLineSilent() {
  const result = stagedChange(
    'const columnWidth = 80;\n',
    'const columnWidth = 120;\n',
  );
  assertEqual(advisories(result).length, 0, result.stdout);
}

function testNewBoundSilent() {
  const result = stagedChange(
    'const header = 1;\n',
    'const header = 1;\nconst REQUEST_TIMEOUT_MS = 30000;\n',
  );
  assertEqual(advisories(result).length, 0, result.stdout);
}

function testChangedTextSilent() {
  const result = stagedChange(
    'const REQUEST_TIMEOUT_MS = 5000;\n',
    'const UPLOAD_TIMEOUT_MS = 30000;\n',
  );
  assertEqual(advisories(result).length, 0, result.stdout);
}

function testMixedDirectionSilent() {
  const result = stagedChange(
    'const RETRY_LIMIT_MS = 2 * 60;\n',
    'const RETRY_LIMIT_MS = 4 * 30;\n',
  );
  assertEqual(advisories(result).length, 0, result.stdout);
}

function stagedChange(before, after) {
  const dir = createRepo();
  write(dir, 'src/client.js', before);
  git(dir, ['commit', '--quiet', '-m', 'base']);
  write(dir, 'src/client.js', after);
  return run(process.execPath, [checker, '--staged', '--format', 'json'], {
    cwd: dir,
  });
}

function advisories(result) {
  return JSON.parse(result.stdout).advisories.filter(
    (item) => item.rule === RULE,
  );
}

function write(dir, file, content) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ['add', file]);
}

function createRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goldband-bound-test-'));
  git(dir, ['init', '--quiet']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'core.hooksPath', path.join(dir, '.no-hooks')]);
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

function git(cwd, args) {
  const result = run('git', args, { cwd });
  assertEqual(result.status, 0, result.stderr);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    env: process.env,
  });
}

function assertEqual(actual, expected, message = '') {
  if (actual === expected) return;
  throw new Error(`expected ${expected}, got ${actual}\n${message}`);
}

function assertIncludes(value, expected) {
  if (value.includes(expected)) return;
  throw new Error(`expected output to include ${expected}\n${value}`);
}
