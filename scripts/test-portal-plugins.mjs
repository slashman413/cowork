#!/usr/bin/env node
// Run the server-side tests of every enabled Portal page plugin:
//   <portal-pages>/<id>/.server/**/*.test.mjs   (portal-pages = $COWORK_PORTAL_PAGES or ~/.cowork/portal-pages)
// Plugins live outside the repo and can't resolve the server's node_modules, so
// the absolute path of the server's express is passed in COWORK_EXPRESS for
// tests that need a real router. Names no plugin; usage: (cd server && npm run test:plugins)
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '..', 'server', 'package.json'));
const raw = process.env.COWORK_PORTAL_PAGES || path.join(os.homedir(), '.cowork', 'portal-pages');
const dir = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;

const tests = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory() && e.name !== 'node_modules') walk(p);
    else if (e.isFile() && e.name.endsWith('.test.mjs')) tests.push(p);
  }
};
let ids = [];
try { ids = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.endsWith('.disabled') && !e.name.startsWith('.')).map((e) => e.name); }
catch { console.log(`no portal-pages dir at ${dir}`); process.exit(0); }
for (const id of ids.sort()) {
  const server = path.join(dir, id, '.server');
  if (fs.existsSync(server)) walk(server);
}
if (!tests.length) { console.log(`no plugin backend tests under ${dir}/*/.server`); process.exit(0); }
console.log(`plugin backend tests (${dir}):\n  ${tests.map((t) => path.relative(dir, t)).join('\n  ')}`);
const r = spawnSync(process.execPath, ['--test', ...tests], {
  stdio: 'inherit',
  env: { ...process.env, COWORK_EXPRESS: require.resolve('express') },
});
process.exit(r.status ?? 1);
