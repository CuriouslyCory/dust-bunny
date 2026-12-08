import { parse } from '@babel/parser';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const baselineFile = new URL('./comment-baseline.json', import.meta.url);
const [mode, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || ![undefined, '--prune'].includes(mode)) {
  throw new Error('Usage: pnpm lint:comments [--prune]');
}

const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0');
const current = {};
let added = false;
const remaining = new Set(Object.keys(baseline));
let removed = 0;

for (const path of [...new Set(paths)].sort()) {
  if (!/\.[cm]?ts$|\.tsx$/.test(path)) continue;
  const file = root + path;
  if (!existsSync(file)) continue;
  remaining.delete(path);

  const plugins = [['typescript', { dts: /\.d\.[cm]?ts$/.test(path) }]];
  if (path.endsWith('.tsx')) plugins.push('jsx');
  let comments;
  try {
    ({ comments } = parse(readFileSync(file, 'utf8'), {
      sourceType: 'unambiguous',
      attachComment: false,
      plugins,
    }));
  } catch (error) {
    throw new Error(`Comment lint could not parse ${path}: ${error.message}`, { cause: error });
  }

  const available = new Map();
  for (const fingerprint of baseline[path] ?? []) {
    available.set(fingerprint, (available.get(fingerprint) ?? 0) + 1);
  }

  const fingerprints = [];
  for (const comment of comments) {
    const value = comment.value.replaceAll('\r\n', '\n');
    const fingerprint = createHash('sha256').update(`${comment.type}:${value}`).digest('hex').slice(0, 20);
    const count = available.get(fingerprint) ?? 0;
    if (!count) {
      console.error(`${path}:${comment.loc.start.line}: new comment`);
      added = true;
      continue;
    }
    available.set(fingerprint, count - 1);
    fingerprints.push(fingerprint);
  }
  if (fingerprints.length) current[path] = fingerprints.sort();
  for (const count of available.values()) removed += count;
}

for (const path of remaining) removed += baseline[path].length;

if (added) {
  console.error('Remove new comments or record the decision in docs/adr/.');
  process.exitCode = 1;
} else if (removed && mode === '--prune') {
  const lines = Object.entries(current).map(([path, hashes]) => `  ${JSON.stringify(path)}: ${JSON.stringify(hashes)}`);
  writeFileSync(baselineFile, `{\n${lines.join(',\n')}\n}\n`);
  console.log(`Removed ${removed} comments from the baseline.`);
} else if (removed) {
  console.error(`Prune ${removed} removed comments from the baseline with pnpm lint:comments --prune.`);
  process.exitCode = 1;
}
