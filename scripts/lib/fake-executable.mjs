import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test fixtures that put a fake CLI on PATH. A fake is a shebang script;
// Windows cannot execute one, so there it also gets an `.exe` beside it that
// hands the script to the shebang's interpreter. A `.cmd` launcher cannot
// stand in: Node does not spawn one without a shell, and Bun refuses to pass it
// arguments that hold cmd.exe special characters, which JSON arguments do.

const fakes = new Set();

export function makeFakeExecutable(file) {
  fs.chmodSync(file, 0o755);
  fakes.add(file);
  if (process.platform !== 'win32') return;
  const launcher = windowsLauncher();
  fs.rmSync(`${file}.exe`, { force: true });
  try {
    fs.linkSync(launcher, `${file}.exe`);
  } catch {
    fs.copyFileSync(launcher, `${file}.exe`);
  }
}

// Puts the fakes first on PATH. A fake that would not be the program that runs
// fails here, before a test can start the real CLI of the same name.
export function prependFakeBin(fakeBin, previousPath) {
  const value = `${fakeBin}${path.delimiter}${previousPath ?? ''}`;
  for (const file of fakes) {
    if (sameDirectory(path.dirname(file), fakeBin)) {
      assertFakeOnPath(file, value);
    }
  }
  return value;
}

export function assertFakeOnPath(file, searchPath = process.env.PATH ?? '') {
  const name = path.basename(file);
  const found = firstDirectoryWith(name, searchPath);
  if (!found || !sameDirectory(found, path.dirname(file))) {
    throw new Error(
      `fake ${name} is not the program on PATH (found in ${found ?? 'no directory'})`,
    );
  }
}

const WINDOWS_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'];

function firstDirectoryWith(name, searchPath) {
  const names =
    process.platform === 'win32'
      ? WINDOWS_EXTENSIONS.map((extension) => `${name}${extension}`)
      : [name];
  return searchPath
    .split(path.delimiter)
    .filter(Boolean)
    .find((directory) =>
      names.some((candidate) => isProgram(path.join(directory, candidate))),
    );
}

function isProgram(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function sameDirectory(left, right) {
  const normalize = (value) =>
    process.platform === 'win32'
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

// The launcher runs the script named like itself without `.exe`.
const LAUNCHER_SOURCE = `
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const script = process.execPath.replace(/\\.exe$/i, '');
const shebang = readFileSync(script, 'utf8').split('\\n', 1)[0] ?? '';
const interpreter = /\\bnode\\b/.test(shebang)
  ? (Bun.which('node') ?? Bun.which('bun'))
  : Bun.which('bash');
if (!interpreter) {
  console.error('no interpreter for ' + script);
  process.exit(127);
}
const result = spawnSync(interpreter, [script, ...process.argv.slice(2)], {
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
`;

// Compiled once for each launcher source and reused across runs.
function windowsLauncher() {
  const sourceId = createHash('sha256')
    .update(LAUNCHER_SOURCE)
    .digest('hex')
    .slice(0, 12);
  const directory = path.join(
    os.tmpdir(),
    `goldband-fake-launcher-${sourceId}`,
  );
  const launcher = path.join(directory, 'launcher.exe');
  if (fs.existsSync(launcher)) return launcher;
  fs.mkdirSync(directory, { recursive: true });
  const source = path.join(directory, 'launcher.ts');
  const building = path.join(directory, `launcher.${process.pid}.exe`);
  fs.writeFileSync(source, LAUNCHER_SOURCE);
  const bun = process.versions.bun ? process.execPath : 'bun';
  const build = spawnSync(
    bun,
    ['build', '--compile', source, '--outfile', building],
    { encoding: 'utf8' },
  );
  if (build.status !== 0 || !fs.existsSync(building)) {
    throw new Error(
      `cannot build the fake executable launcher: ${build.error?.message ?? build.stderr}`,
    );
  }
  fs.renameSync(building, launcher);
  return launcher;
}
