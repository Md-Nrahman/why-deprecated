import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// These never change, so nothing from a package.json reaches the shell.
const ARGS = [
  'install',
  '--package-lock-only',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--loglevel=error',
];

/**
 * Lets npm resolve a package.json in a temporary folder and returns the lockfile.
 * Nothing is installed, no scripts run and the project is not touched.
 */
export async function resolveWithNpm(manifest, projectDir, { legacyPeerDeps = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'why-deprecated-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
    // Private registries are set up here.
    await copyFile(join(projectDir, '.npmrc'), join(dir, '.npmrc')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await run(legacyPeerDeps ? [...ARGS, '--legacy-peer-deps'] : ARGS, dir);
    return JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function run(args, cwd) {
  return new Promise((done, fail) => {
    const windows = process.platform === 'win32';
    // npm is a .cmd file on Windows, which only starts through a shell.
    const child = windows
      ? spawn(['npm', ...args].join(' '), { cwd, shell: true, stdio: ['ignore', 'ignore', 'pipe'] })
      : spawn('npm', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', fail);
    child.on('close', (code) => {
      if (code === 0) return done();
      const lines = stderr.split('\n').map((line) => line.replace(/^npm (error|ERR!) ?(notarget |404 )?/, '').trim());
      const reason = lines.filter((line) => line && !line.startsWith('code ')).slice(0, 2).join(' ');
      fail(new Error(reason || `npm exited with code ${code}`));
    });
  });
}
