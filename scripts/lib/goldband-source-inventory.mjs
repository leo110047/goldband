import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const GENERATED_RUNTIME_BINARY_SOURCES = new Map([
  ['goldband-global-discover', 'bin/goldband-global-discover.ts'],
  ['goldband-task-emission', 'scripts/task-emission-schema.ts'],
]);

export function discoverRuntimeBinaries(loopDir) {
  const binDir = path.join(loopDir, 'bin');
  if (!fs.existsSync(binDir)) return [];

  const isExecutable =
    process.platform === 'win32'
      ? indexExecutableTest(binDir)
      : (name) => statIsExecutable(path.join(binDir, name));
  const binaries = fs
    .readdirSync(binDir, { withFileTypes: true })
    .filter((entry) => !entry.name.endsWith('.ts'))
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) && isExecutable(entry.name),
    )
    .map((entry) => entry.name);

  for (const [binary, sourcePath] of GENERATED_RUNTIME_BINARY_SOURCES) {
    if (fs.existsSync(path.join(loopDir, sourcePath))) binaries.push(binary);
  }

  return [...new Set(binaries)].sort();
}

function statIsExecutable(file) {
  try {
    return Boolean(fs.statSync(file).mode & 0o111);
  } catch {
    return false;
  }
}

// Windows file systems carry no executable bit, so the Git index is the only
// record of it there. A directory outside a repository records none.
function indexExecutableTest(binDir) {
  const result = spawnSync('git', ['ls-files', '--stage', '-z', '--', '.'], {
    cwd: binDir,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/not a git repository/i.test(result.stderr)) return () => false;
    throw new Error(
      `cannot read executable modes of ${binDir}: ${result.stderr}`,
    );
  }
  const executables = new Set(
    result.stdout
      .split('\0')
      .filter((record) => record.startsWith('100755 '))
      .map((record) => record.slice(record.indexOf('\t') + 1)),
  );
  return (name) => executables.has(name);
}

export function discoverLegacyEntrypoints(loopDir) {
  if (!fs.existsSync(loopDir)) return ['plan'];

  const skills = fs
    .readdirSync(loopDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(loopDir, entry.name, 'SKILL.md')),
    )
    .map((entry) =>
      entry.name === 'goldband-upgrade' ? entry.name : `goldband-${entry.name}`,
    );

  return [...skills, 'plan'].sort();
}
