#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertFakeOnPath,
  makeFakeExecutable,
  prependFakeBin,
} from './lib/fake-executable.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goldband-fake-exe-'));

function fake(directory, name, script) {
  const bin = path.join(tmp, directory);
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, name);
  fs.writeFileSync(file, script);
  makeFakeExecutable(file);
  return { bin, file };
}

function run(label, test) {
  test();
  console.log(`ok - ${label}`);
}

try {
  run('a fake first on PATH is the program that runs', () => {
    const shell = fake('shell', 'goldband-probe', '#!/bin/sh\necho "sh:$1"\n');
    const node = fake(
      'node',
      'goldband-node-probe',
      '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n',
    );
    const PATH = prependFakeBin(
      shell.bin,
      prependFakeBin(node.bin, process.env.PATH),
    );
    const env = { ...process.env, PATH };
    const viaShell = spawnSync('goldband-probe', ['a b'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(viaShell.stdout.trim(), 'sh:a b', viaShell.stderr);
    // Arguments with quotes and cmd.exe metacharacters arrive unchanged.
    const argument = '{"a":"b & c | d"}';
    const viaNode = spawnSync('goldband-node-probe', [argument], {
      encoding: 'utf8',
      env,
    });
    assert.deepEqual(JSON.parse(viaNode.stdout), [argument], viaNode.stderr);
  });

  run('a fake shadowed by an earlier directory is refused', () => {
    const first = fake('first', 'goldband-shadow', '#!/bin/sh\necho first\n');
    const second = fake(
      'second',
      'goldband-shadow',
      '#!/bin/sh\necho second\n',
    );
    const PATH = [first.bin, second.bin].join(path.delimiter);
    assert.throws(
      () => assertFakeOnPath(second.file, PATH),
      /fake goldband-shadow is not the program on PATH/,
    );
    assertFakeOnPath(first.file, PATH);
  });

  run('a fake whose directory is not on PATH is refused', () => {
    const lost = fake('lost', 'goldband-lost', '#!/bin/sh\n');
    assert.throws(
      () => assertFakeOnPath(lost.file, path.join(tmp, 'elsewhere')),
      /found in no directory/,
    );
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
