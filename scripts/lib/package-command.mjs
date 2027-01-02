import { spawnSync } from 'node:child_process';

const windows = process.platform === 'win32';
export const npmCommand = windows ? 'npm.cmd' : 'npm';
export const bunCommand = windows ? 'bun.exe' : 'bun';

// Node only runs the npm.cmd shim through a shell. Callers pass fixed
// arguments, so nothing here needs quoting.
export function runPackageCommand({ command, args, cwd }, stdio = 'inherit') {
  return spawnSync(command, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    stdio,
    shell: command === 'npm.cmd',
  });
}
