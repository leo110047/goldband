import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const UNINSTALL = path.join(ROOT, 'bin', 'goldband-uninstall');

describe('goldband-uninstall', () => {
  test('syntax check passes', () => {
    const result = spawnSync('bash', ['-n', UNINSTALL], { stdio: 'pipe' });
    expect(result.status).toBe(0);
  });

  test('--help prints usage and exits 0', () => {
    const result = spawnSync('bash', [UNINSTALL, '--help'], { stdio: 'pipe' });
    expect(result.status).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain('goldband-uninstall');
    expect(output).toContain('--force');
    expect(output).toContain('--keep-state');
  });

  test('unknown flag exits with error', () => {
    const result = spawnSync('bash', [UNINSTALL, '--bogus'], {
      stdio: 'pipe',
      env: { ...process.env, HOME: '/nonexistent' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain('Unknown option');
  });

  describe('integration tests with mock layout', () => {
    let tmpDir: string;
    let mockHome: string;
    let mockGitRoot: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goldband-uninstall-test-'));
      mockHome = path.join(tmpDir, 'home');
      mockGitRoot = path.join(tmpDir, 'repo');

      // Create mock goldband install layout
      fs.mkdirSync(path.join(mockHome, '.claude', 'skills', 'goldband'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.claude', 'skills', 'goldband', 'SKILL.md'), 'test');

      // Create per-skill symlinks (both old unprefixed and new prefixed)
      fs.symlinkSync('goldband/review', path.join(mockHome, '.claude', 'skills', 'review'));
      fs.symlinkSync('goldband/ship', path.join(mockHome, '.claude', 'skills', 'goldband-ship'));

      // Create a non-goldband symlink (should NOT be removed)
      fs.mkdirSync(path.join(mockHome, '.claude', 'skills', 'other-tool'), { recursive: true });

      // Create state directory
      fs.mkdirSync(path.join(mockHome, '.goldband', 'projects'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.goldband', 'config.json'), '{}');

      // Create the Goldband-owned trusted Codex workflow runtime and exact rules.
      fs.mkdirSync(path.join(mockHome, '.codex', 'goldband', 'workflow-runtime'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.codex', 'goldband', 'workflow-runtime', 'launcher.js'), 'test');
	  fs.mkdirSync(path.join(mockHome, '.codex', 'rules'), { recursive: true });
      fs.writeFileSync(path.join(mockHome, '.codex', 'rules', 'goldband-workflows.rules'), 'test');

      // Create mock git repo
      fs.mkdirSync(mockGitRoot, { recursive: true });
      spawnSync('git', ['init', '-b', 'main'], { cwd: mockGitRoot, stdio: 'pipe' });
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('--force removes global Claude skills and state', () => {
      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: mockHome,
          GOLDBAND_DIR: path.join(mockHome, '.claude', 'skills', 'goldband'),
          GOLDBAND_STATE_DIR: path.join(mockHome, '.goldband'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      const output = result.stdout.toString();
      expect(output).toContain('goldband uninstalled');

      // Global skill dir should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'goldband'))).toBe(false);

      // Per-skill symlinks pointing into goldband/ should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'review'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'goldband-ship'))).toBe(false);

      // Non-goldband tool should still exist
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'other-tool'))).toBe(true);

      // State should be removed
      expect(fs.existsSync(path.join(mockHome, '.goldband'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.codex', 'goldband', 'workflow-runtime'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.codex', 'rules', 'goldband-workflows.rules'))).toBe(false);
    });

    test('--keep-state preserves state directory', () => {
      const result = spawnSync('bash', [UNINSTALL, '--force', '--keep-state'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: mockHome,
          GOLDBAND_DIR: path.join(mockHome, '.claude', 'skills', 'goldband'),
          GOLDBAND_STATE_DIR: path.join(mockHome, '.goldband'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);

      // Skills should be removed
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'goldband'))).toBe(false);

      // State should still exist
      expect(fs.existsSync(path.join(mockHome, '.goldband'))).toBe(true);
      expect(fs.existsSync(path.join(mockHome, '.goldband', 'config.json'))).toBe(true);
    });

    test.each([
      ['the home directory', () => mockHome],
      ['a parent of the home directory', () => path.dirname(mockHome)],
    ])('refuses a state directory that is %s', (_name, stateDir) => {
      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: mockHome,
          GOLDBAND_DIR: path.join(mockHome, '.claude', 'skills', 'goldband'),
          GOLDBAND_STATE_DIR: stateDir(),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(1);
      expect(result.stderr.toString()).toContain('refusing to remove state directory');
      // It stops before it removes anything.
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'goldband'))).toBe(true);
      expect(fs.existsSync(path.join(mockHome, '.goldband', 'config.json'))).toBe(true);
    });

    test('finishes for a home whose top directory is `//`', () => {
      // A UNC home walks up to `//`, which is its own parent, and never to `/`.
      const uncDirname =
        'dirname() { local up; up="$(command dirname "$1")"; case "$1:$up" in //:*|*:/) up=// ;; esac; printf "%s\\n" "$up"; }';
      const result = spawnSync(
        'bash',
        ['-c', `${uncDirname}; export -f dirname; exec bash "$0" --force`, UNINSTALL],
        {
          stdio: 'pipe',
          timeout: 20_000,
          env: {
            ...process.env,
            HOME: mockHome,
            GOLDBAND_DIR: path.join(mockHome, '.claude', 'skills', 'goldband'),
            GOLDBAND_STATE_DIR: path.join(mockHome, '.goldband'),
          },
          cwd: mockGitRoot,
        },
      );

      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(mockHome, '.goldband'))).toBe(false);
    }, 30_000);

    test('clean system outputs nothing to remove', () => {
      const cleanHome = path.join(tmpDir, 'clean-home');
      fs.mkdirSync(cleanHome, { recursive: true });

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: cleanHome,
          GOLDBAND_DIR: path.join(cleanHome, 'nonexistent'),
          GOLDBAND_STATE_DIR: path.join(cleanHome, '.goldband'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);
      expect(result.stdout.toString()).toContain('Nothing to remove');
    });

    test('upgrade path: prefixed install + uninstall cleans both old and new symlinks', () => {
      // Simulate legacy flat and prefixed workflow entries from old installers:
      // Both old unprefixed and new prefixed symlinks exist
      // (mockHome already has both 'review' and 'goldband-ship' symlinks)

      const result = spawnSync('bash', [UNINSTALL, '--force'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          HOME: mockHome,
          GOLDBAND_DIR: path.join(mockHome, '.claude', 'skills', 'goldband'),
          GOLDBAND_STATE_DIR: path.join(mockHome, '.goldband'),
        },
        cwd: mockGitRoot,
      });

      expect(result.status).toBe(0);

      // Both old (review) and new (goldband-ship) symlinks should be gone
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'review'))).toBe(false);
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'goldband-ship'))).toBe(false);

      // Non-goldband should survive
      expect(fs.existsSync(path.join(mockHome, '.claude', 'skills', 'other-tool'))).toBe(true);
    });
  });
});
