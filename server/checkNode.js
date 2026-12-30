// Imported before anything else. The database library ends the process without a message on older
// versions of Node.js 22, so the version is checked first and explained.
import { pathToFileURL } from 'node:url';

export const OLDEST = [22, 14];

/** What is wrong with a version such as 'v22.13.1', or '' when the app runs on it. */
export function nodeProblem(version) {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  if (major > OLDEST[0] || (major === OLDEST[0] && minor >= OLDEST[1])) return '';
  return `This app needs Node.js ${OLDEST.join('.')} or newer. You have ${version}. Install the current version 22 from https://nodejs.org/ and open a new terminal.`;
}

const problem = nodeProblem(process.version);
if (problem) {
  console.error(problem);
  process.exit(1);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`Node.js ${process.version} is fine.`);
