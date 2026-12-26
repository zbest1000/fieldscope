// Works out and applies release versions, so nobody types or edits one.
//
//   node scripts/release-version.mjs next [patch|minor|major]   print the next version
//   node scripts/release-version.mjs stamp <version>            write it to every package.json
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.join(import.meta.dirname, '..');
const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// tags: every tag in the repository. headTags: those on the commit being released.
export function nextVersion({ packageVersion, tags = [], headTags = [], bump = 'patch' }) {
  const highest = (list) => list.map(parse).filter(Boolean).sort(compare).at(-1);
  // Re-running a release for the same commit completes it, not a second one.
  const here = highest(headTags);
  if (here) return here.join('.');

  const last = highest(tags);
  const wanted = parse(packageVersion);
  if (!wanted) throw new Error(`package.json version "${packageVersion}" is not x.y.z`);
  // The first release, or package.json was raised on purpose.
  if (!last || compare(wanted, last) > 0) return wanted.join('.');

  const [major, minor, patch] = last;
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`unknown bump "${bump}"`);
}

export function stamp(version, dir = root) {
  const clean = parse(version)?.join('.');
  if (!clean) throw new Error(`"${version}" is not a version such as 0.2.0`);
  for (const sub of ['.', 'server', 'client']) {
    const file = path.join(dir, sub, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    pkg.version = clean;
    fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  }
  return clean;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const [command, arg] = process.argv.slice(2);
  const tags = (...args) => execFileSync('git', ['tag', ...args], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  if (command === 'next') {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    console.log(nextVersion({ packageVersion: version, tags: tags(), headTags: tags('--points-at', 'HEAD'), bump: arg || 'patch' }));
  } else if (command === 'stamp') {
    console.log(stamp(arg ?? ''));
  } else {
    console.error('usage: release-version.mjs next [patch|minor|major] | stamp <version>');
    process.exit(1);
  }
}
