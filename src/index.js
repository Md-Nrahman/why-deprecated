import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findDeprecated } from './graph.js';
import { npmGraph, readNpmLock } from './npm-lock.js';
import { readPnpmLock } from './pnpm-lock.js';
import { addDeprecations } from './registry.js';
import { resolveWithNpm } from './trial.js';
import { readYarnLock } from './yarn-lock.js';

const LOCKFILES = [
  { manager: 'npm', file: 'npm-shrinkwrap.json', read: readNpmLock },
  { manager: 'npm', file: 'package-lock.json', read: readNpmLock },
  { manager: 'pnpm', file: 'pnpm-lock.yaml', read: readPnpmLock },
  { manager: 'yarn', file: 'yarn.lock', read: readYarnLock },
];

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Reads the project's lockfile. "packageManager" decides if there is more than one. */
async function readLockfile(dir, manifest) {
  const preferred = manifest.packageManager?.split('@')[0];
  const order = LOCKFILES.toSorted((a, b) => (b.manager === preferred) - (a.manager === preferred));
  for (const { manager, file, read } of order) {
    const text = await readText(join(dir, file));
    if (text === null) continue;
    try {
      const berry = manager === 'yarn' && /^__metadata:/m.test(text);
      return { file, manager: berry ? 'yarn-berry' : manager, graph: await read(text, dir) };
    } catch (error) {
      throw new Error(`Could not read ${file}: ${error.message}`);
    }
  }
  return null;
}

/** The command that makes a package manager choose new versions within the current ranges. */
export function refreshCommand(manager, name, chain) {
  if (manager === 'pnpm') return `pnpm update --recursive --no-save ${chain.join(' ')}`;
  if (manager === 'yarn') return `yarn upgrade ${name}`;
  if (manager === 'yarn-berry') return `yarn up --recursive ${chain.join(' ')}`;
  return `npm update ${chain.join(' ')}`;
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
 *   resolver?: typeof resolveWithNpm, lookup?: (name: string, version: string) => Promise<string | null | undefined>,
 *   onProgress?: (text: string) => void }} [options]
 */
export async function analyze(dir, options = {}) {
  const { omitDev = false, upgrades = true, concurrency = 3 } = options;
  const { resolver = resolveWithNpm, lookup, onProgress = () => {} } = options;

  const text = await readText(join(dir, 'package.json'));
  if (text === null) throw new Error(`No package.json in ${dir}`);
  const manifest = JSON.parse(text);

  let lock = await readLockfile(dir, manifest);
  const lockfile = lock?.file ?? null;
  if (!lock) {
    onProgress('No lockfile, so npm is working out the dependencies');
    const { name, version, dependencies, devDependencies, optionalDependencies, overrides } = manifest;
    const resolved = await resolver(
      { name, version, dependencies, devDependencies, optionalDependencies, overrides },
      dir,
      { legacyPeerDeps: true },
    );
    lock = { manager: 'npm', graph: npmGraph(resolved) };
  }
  const { manager, graph } = lock;
  const unchecked = graph.needsLookup ? await addDeprecations(graph, { lookup, onProgress }) : [];

  const deprecated = findDeprecated(graph, { omitDev });
  const fixes = upgrades ? await findFixes(deprecated, dir, { manager, resolver, concurrency, onProgress }) : [];
  return { lockfile, deprecated, fixes, unchecked, missing: graph.missing };
}

async function findFixes(deprecated, dir, { manager, resolver, concurrency, onProgress }) {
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
      results.push(await tryUpgrade(job, dir, manager, resolver));
      onProgress(`Testing upgrades: ${++finished} of ${jobs.size}`);
    }
  };
  onProgress(`Testing upgrades: 0 of ${jobs.size}`);
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

/** Tests one dependency on its own: first a fresh install in range, then the newest release. */
async function tryUpgrade(job, dir, manager, resolver) {
  const { refresh, ...result } = job;
  const latest = latestSpec(job.spec);
  if (latest === null) return { ...result, status: 'skipped', reason: 'It is not from a registry.' };

  const attempt = async (spec) => {
    const lock = await resolver({ name: 'trial', version: '0.0.0', dependencies: { [job.name]: spec } }, dir);
    const graph = npmGraph(lock);
    const { id } = graph.projects[0].dependencies.find((dependency) => dependency.name === job.name);
    return { version: graph.nodes.get(id).version, deprecated: findDeprecated(graph) };
  };

  try {
    const current = await attempt(job.spec);
    if (current.deprecated.length === 0) {
      return { ...result, status: 'refresh', target: current.version, command: refreshCommand(manager, job.name, refresh) };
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
