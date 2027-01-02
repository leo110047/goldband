import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// True when Node was started with this module. Node resolves links in a module
// URL but not in argv, so both sides are compared as real paths; a script run
// through a linked checkout would otherwise do nothing and exit 0.
export function isEntryPoint(moduleUrl) {
  const started = process.argv[1];
  if (!started || !fs.existsSync(started)) return false;
  return (
    fs.realpathSync.native(started) ===
    fs.realpathSync.native(fileURLToPath(moduleUrl))
  );
}
