// A file saved in the wrong encoding still runs, but shows â€¦ instead of … on the screens.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { ROOT } from '../server/config.js';

it('Source files are plain UTF-8, without a byte order mark or wrongly saved characters', () => {
  const files = ['client/index.html', 'README.md', 'CHANGELOG.md'];
  for (const folder of ['client/src', 'server', 'shared', 'scripts', 'docs', '.github']) {
    for (const name of readdirSync(path.join(ROOT, folder), { recursive: true })) {
      if (/\.(jsx?|css|sql|md|html|ya?ml)$/.test(name)) files.push(path.join(folder, name));
    }
  }
  assert.ok(files.length > 100);
  for (const file of files) {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path.join(ROOT, file)));
    assert.ok(!text.startsWith('\uFEFF'), `${file} starts with a byte order mark`);
    // The first letters of UTF-8 text that was read as Windows-1252.
    assert.doesNotMatch(text, /[\u00C2\u00C3][\u0080-\u00BF]|\u00E2\u20AC|\u00E2\u201A/, file);
  }
});
