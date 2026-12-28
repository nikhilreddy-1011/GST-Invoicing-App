// Makes release/gst-invoicing-<version>.zip from the last commit, after the tests pass.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const name = `gst-invoicing-${version}`;
const target = `release/${name}.zip`;

if (execFileSync('git', ['status', '--porcelain']).toString().trim()) {
  console.error('Commit your changes first. The release is made from the last commit.');
  process.exit(1);
}
execFileSync(process.execPath, ['--test', 'tests/*.test.js'], { stdio: 'inherit' });
mkdirSync('release', { recursive: true });
execFileSync('git', ['archive', '--format=zip', `--prefix=${name}/`, `--output=${target}`, 'HEAD']);
console.log(`Created ${target}`);
