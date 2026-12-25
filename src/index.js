import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findDeprecated, resolve } from './lockfile.js';
import { resolveWithNpm } from './npm.js';

export { findDeprecated };

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Could not read ${path}: ${error.message}`);
  }
}

/** The spec for the newest release, or null if it doesn't come from a registry. */
export function latestSpec(spec) {
  const alias = /^npm:(@?[^@]+)(@.*)?$/.exec(spec);
  if (alias) return `npm:${alias[1]}@latest`;
  return /[:/]/.test(spec) ? null : 'latest';
}

/**
 * @param {string} dir The project folder.
 * @param {{ omitDev?: boolean, upgrades?: boolean, concurrency?: number,
 *   resolver?: typeof resolveWithNpm, onProgress?: (text: string) => void }} [options]
 */
export async function analyze(dir, options = {}) {
  const { omitDev = false, upgrades = true, concurrency = 3 } = options;
  const { resolver = resolveWithNpm, onProgress = () => {} } = options;

  const manifest = await readJson(join(dir, 'package.json'));
  if (!manifest) throw new Error(`No package.json in ${dir}`);

  let lock = await readJson(join(dir, 'npm-shrinkwrap.json'));
  lock ??= await readJson(join(dir, 'package-lock.json'));
  const source = lock ? 'lockfile' : 'resolved';
  if (!lock) {
    onProgress('No package-lock.json, so npm is working out the dependencies');
    const { name, version, dependencies, devDependencies, optionalDependencies, overrides } = manifest;
    lock = await resolver(
      { name, version, dependencies, devDependencies, optionalDependencies, overrides },
      dir,
      { legacyPeerDeps: true },
    );
  }

  const deprecated = findDeprecated(lock, { omitDev });
  const fixes = upgrades ? await findFixes(deprecated, dir, { resolver, concurrency, onProgress }) : [];
  return { source, deprecated, fixes };
}

async function findFixes(deprecated, dir, { resolver, concurrency, onProgress }) {
  const jobs = new Map();
  for (const item of deprecated) {
    for (const cause of item.causes) {
      const key = JSON.stringify([cause.name, cause.spec, cause.version]);
      if (!jobs.has(key)) {
        jobs.set(key, { name: cause.name, spec: cause.spec, version: cause.version, projects: [], refresh: [] });
      }
      const job = jobs.get(key);
      if (!job.projects.includes(cause.project)) job.projects.push(cause.project);
      for (const step of cause.chain) {
        const name = step.slice(0, step.lastIndexOf('@'));
        if (!job.refresh.includes(name)) job.refresh.push(name);
      }
    }
  }

  const queue = [...jobs.values()];
  const results = [];
  let finished = 0;
  const worker = async () => {
    for (let job; (job = queue.shift()); ) {
      results.push(await tryUpgrade(job, dir, resolver));
      onProgress(`Testing upgrades: ${++finished} of ${jobs.size}`);
    }
  };
  onProgress(`Testing upgrades: 0 of ${jobs.size}`);
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

/** Tests one dependency on its own: first a fresh install in range, then the newest release. */
async function tryUpgrade(job, dir, resolver) {
  const { refresh, ...result } = job;
  const latest = latestSpec(job.spec);
  if (latest === null) return { ...result, status: 'skipped', reason: 'It is not from a registry.' };

  const attempt = async (spec) => {
    const lock = await resolver({ name: 'trial', version: '0.0.0', dependencies: { [job.name]: spec } }, dir);
    const path = resolve(lock.packages, '', job.name);
    return { version: lock.packages[path].version, deprecated: findDeprecated(lock) };
  };

  try {
    const current = await attempt(job.spec);
    if (current.deprecated.length === 0) {
      return { ...result, status: 'refresh', target: current.version, refresh };
    }
    const newest = await attempt(latest);
    const remaining = newest.deprecated.map((item) => ({
      name: item.name,
      version: item.version,
      chain: item.causes[0].chain,
    }));
    if (remaining.length === 0) return { ...result, status: 'upgrade', target: newest.version };
    return { ...result, status: 'blocked', target: newest.version, remaining };
  } catch (error) {
    return { ...result, status: 'failed', reason: error.message };
  }
}
