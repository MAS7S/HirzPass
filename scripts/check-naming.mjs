// Fails a pull request that carries the name of the AI tool or its company.
// Everything read here is untrusted: it is only compared, never run and never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Joined from pieces, so that neither name is written in this repository.
const blocked = new RegExp([['cla', 'ude'], ['anth', 'ropic']].map(parts => parts.join('')).join('|'), 'i');

export function findProblems({ branch, title, description, commits, files = [] }) {
  const problems = [];
  const check = (value, place) => { if (blocked.test(value ?? '')) problems.push(place); };
  check(branch, 'the branch name');
  check(title, 'the title');
  check(description, 'the description');
  // The name itself is not printed: it is untrusted too.
  if (files.some(file => blocked.test(file))) problems.push('the name or folder of a new file');
  for (const commit of commits) {
    const id = commit.id.slice(0, 10);
    check(commit.message, `the message or a co-author of commit ${id}`);
    check(commit.author, `the author of commit ${id}`);
    check(commit.committer, `the committer of commit ${id}`);
  }
  return problems;
}

// Commits that the pull request adds to its target branch, read from Git because the GitHub API
// stops at 250 commits.
export function newCommits(base, head, cwd) {
  const output = execFileSync('git', [
    'log', '-z', '--no-show-signature', '--encoding=UTF-8',
    '--format=%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B', '--end-of-options', `${base}..${head}`,
  ], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return output.split('\0').filter(Boolean).map(entry => {
    const [id, author, committer, ...message] = entry.split('\x1f');
    return { id, author, committer, message: message.join('\x1f') };
  });
}

// Paths that the pull request adds. A renamed file counts as new. Files that the target branch
// already has may be changed or deleted, whatever their name is.
export function newFiles(base, head, cwd) {
  return execFileSync('git', [
    'diff', '-z', '--name-only', '--no-renames', '--diff-filter=A', '--end-of-options', `${base}...${head}`, '--',
  ], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
}

// The description as it is on GitHub now, from scripts/clean-description.mjs. The event only has
// the copy from before the cleaning. That copy is used when the current one could not be read.
function currentDescription(pull) {
  const file = process.env.DESCRIPTION_FILE;
  return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).description : pull.body;
}

function run() {
  const { pull_request: pull } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const base = `refs/remotes/origin/${pull.base.ref}`;
  const commits = newCommits(base, pull.head.sha);
  if (!commits.length) throw new Error('No new commits were found, so nothing could be checked.');
  const problems = findProblems({
    branch: pull.head.ref, title: pull.title, description: currentDescription(pull), commits,
    files: newFiles(base, pull.head.sha),
  });
  for (const place of problems) console.log(`::error title=Naming rule::A blocked name is in ${place}.`);
  if (problems.length) process.exitCode = 1;
  else console.log(`The branch, title, description, new files and ${commits.length} new commit(s) follow the naming rule.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
