// Git prints the common directory and the Git directory of a linked worktree,
// and an absolute core.hooksPath, as absolute paths. On Windows those start
// with a drive letter, not a slash.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoRoot = process.cwd();
const preCommitHook = path.join(repoRoot, 'git-hooks', 'pre-commit');
const MANAGED_MARKER = 'goldband-managed-worktree.json';
// A hook that runs this test exports its own GIT_INDEX_FILE, which would
// redirect every Git command in the fixture repositories.
const fixtureEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

const tests = [
  [
    'pre-commit runs the project hook from a linked worktree',
    testProjectHookFromLinkedWorktree,
  ],
  [
    'pre-commit runs the project hook from an absolute repository hook path',
    testProjectHookFromAbsoluteHooksPath,
  ],
  [
    'pre-commit blocks a managed linked worktree',
    testBlocksManagedLinkedWorktree,
  ],
];

for (const [name, test] of tests) {
  test();
  console.log(`ok - ${name}`);
}

function testProjectHookFromLinkedWorktree() {
  const dir = createRepo();
  const linked = createLinkedWorktree(dir);
  const log = path.join(dir, 'hook.log');
  writeLoggingHook(path.join(dir, '.git', 'hooks'), log);

  const result = runPreCommit(linked, dir);

  assertEqual(result.status, 0, result.stdout + result.stderr);
  assertEqual(readIfExists(log), 'project\n', result.stderr);
}

function testProjectHookFromAbsoluteHooksPath() {
  const dir = createRepo();
  const hooks = path.join(dir, 'team-hooks');
  const log = path.join(dir, 'hook.log');
  fs.mkdirSync(hooks);
  writeLoggingHook(hooks, log);
  git(dir, ['config', 'core.hooksPath', hooks]);

  const result = runPreCommit(dir, dir);

  assertEqual(result.status, 0, result.stdout + result.stderr);
  assertEqual(readIfExists(log), 'project\n', result.stderr);
}

function testBlocksManagedLinkedWorktree() {
  const dir = createRepo();
  const linked = createLinkedWorktree(dir);
  const gitDir = path.join(dir, '.git', 'worktrees', path.basename(linked));
  fs.writeFileSync(
    path.join(gitDir, MANAGED_MARKER),
    '{"schemaVersion":1,"leaseId":"fixture","manifestPath":"/fixture"}\n',
  );

  const result = runPreCommit(linked, dir);

  assertEqual(result.status, 1, result.stdout + result.stderr);
  if (!result.stderr.includes('managed worktrees cannot commit directly')) {
    throw new Error(`expected the managed worktree block\n${result.stderr}`);
  }
}

function createRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goldband-hook-paths-'));
  git(dir, ['init', '--quiet']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  return dir;
}

function createLinkedWorktree(repoDir) {
  const linked = `${repoDir}-linked`;
  git(repoDir, ['commit', '--allow-empty', '--no-verify', '-q', '-m', 'base']);
  git(repoDir, ['worktree', 'add', '--quiet', '-b', 'linked', linked]);
  return linked;
}

function writeLoggingHook(hooksDir, log) {
  const hook = path.join(hooksDir, 'pre-commit');
  const quoted = `'${log.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(
    hook,
    `#!/usr/bin/env bash\nprintf 'project\\n' >> ${quoted}\n`,
  );
  fs.chmodSync(hook, 0o755);
}

// The style gate itself is replaced by an empty script: only the chaining and
// the managed-worktree block are under test.
function runPreCommit(cwd, repoDir) {
  const gate = path.join(repoDir, 'goldband-gate.mjs');
  fs.writeFileSync(gate, '');
  const env = { ...fixtureEnv, GOLDBAND_STYLE_GATE_SCRIPT: gate };
  delete env.GOLDBAND_PROJECT_HOOK_RUNNING;
  delete env.GOLDBAND_STYLE_GATE;
  return spawnSync(bash(), [preCommitHook], { cwd, encoding: 'utf8', env });
}

function bash() {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    process.env.GOLDBAND_TEST_BASH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || 'bash';
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: fixtureEnv,
  });
  assertEqual(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function assertEqual(actual, expected, message = '') {
  if (actual === expected) return;
  throw new Error(`expected ${expected}, got ${actual}\n${message}`);
}
