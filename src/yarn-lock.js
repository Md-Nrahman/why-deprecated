// Reads yarn.lock, from both Yarn 1 and newer versions. Neither stores deprecation
// messages, so the graph has to go through addDeprecations() afterwards.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FAILSAFE_SCHEMA, load } from 'js-yaml';
import { findWorkspaces } from './workspaces.js';

const PUBLIC = /^https?:\/\/registry\.(yarnpkg\.com|npmjs\.org)\//;

/** Splits "a@^1" and "@a/b@npm:^1" at the @ after the name. */
export function splitDescriptor(descriptor) {
  const at = descriptor.indexOf('@', 1);
  return at === -1 ? [descriptor, ''] : [descriptor.slice(0, at), descriptor.slice(at + 1)];
}

/** Yarn 1 has a format of its own that only looks like YAML. */
export function parseYarn1(text) {
  const entries = [];
  let entry;
  let section;
  const word = '("(?:[^"\\\\]|\\\\.)*"|\\S+)';
  const pair = new RegExp(`^ +${word} ${word}$`);
  const unquote = (value) => (value.startsWith('"') ? JSON.parse(value) : value);
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      const keys = line.replace(/:$/, '').match(/"(?:[^"\\]|\\.)*"|[^,\s][^,]*/g).map(unquote);
      entry = { keys, dependencies: {} };
      entries.push(entry);
      section = null;
    } else if (/^ {2}\S+:$/.test(line)) {
      section = line.trim().slice(0, -1);
    } else {
      const match = pair.exec(line);
      if (!match) throw new Error(`Could not read this line in yarn.lock: ${line.trim()}`);
      const [name, value] = [unquote(match[1]), unquote(match[2])];
      if (!line.startsWith('    ')) entry[name] = value;
      else if (/^(optionalD|d)ependencies$/.test(section)) entry.dependencies[name] = value;
    }
  }
  return entries;
}

async function readManifest(dir, path) {
  return JSON.parse(await readFile(join(dir, path, 'package.json'), 'utf8'));
}

/** Direct dependencies, with the same priority as Yarn if one is listed twice. */
function* directDependencies(manifest) {
  for (const [group, dev] of [
    ['dependencies', false],
    ['optionalDependencies', false],
    ['devDependencies', true],
  ]) {
    for (const [name, spec] of Object.entries(manifest[group] ?? {})) yield { name, spec, dev };
  }
}

/** Splits "parent/name@^1" from "resolutions" in package.json. */
export function parseResolution(pattern) {
  const match = /^(?:(.+?)\/)??((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?$/.exec(pattern);
  if (!match) return { name: pattern };
  const parent = match[1]?.replace(/(^|\/)\*\*$/, '');
  return { parent: parent || undefined, name: match[2], range: match[3] };
}

/** Finds which entry a dependency uses. "resolutions" can replace the version it asks for. */
function createFinder(byKey, resolutions = {}) {
  const byName = new Map();
  for (const [key, id] of byKey) {
    const [name] = splitDescriptor(key);
    byName.set(name, (byName.get(name) ?? new Set()).add(id));
  }
  const overrides = Object.entries(resolutions).map(([pattern, spec]) => ({ ...parseResolution(pattern), spec }));
  const plain = (range) => range.replace(/^npm:/, '');
  const lookup = (name, spec) => byKey.get(`${name}@${spec}`) ?? byKey.get(`${name}@npm:${spec}`);

  return (name, spec, parent) => {
    for (const override of overrides) {
      if (override.name !== name) continue;
      if (override.parent !== undefined && splitDescriptor(override.parent)[0] !== parent) continue;
      if (override.range !== undefined && plain(override.range) !== plain(spec)) continue;
      const id = lookup(name, override.spec);
      if (id !== undefined) return id;
    }
    const exact = lookup(name, spec);
    if (exact !== undefined) return exact;
    const others = byName.get(name);
    return others?.size === 1 ? [...others][0] : undefined;
  };
}

/** Yarn 4 can keep shared versions in .yarnrc.yml, used as "catalog:" and "catalog:name". */
async function readCatalogs(dir) {
  const text = await readFile(join(dir, '.yarnrc.yml'), 'utf8').catch(() => '');
  const config = (text && load(text, { schema: FAILSAFE_SCHEMA })) || {};
  return (name, spec) => {
    if (!spec.startsWith('catalog:')) return spec;
    const catalog = spec.slice('catalog:'.length);
    return (catalog ? config.catalogs?.[catalog] : config.catalog)?.[name] ?? spec;
  };
}

export async function readYarnLock(text, dir) {
  const berry = /^__metadata:/m.test(text);
  const entries = berry ? readBerry(text) : readClassic(text);
  const root = await readManifest(dir, '');
  const paths = berry
    ? entries.filter((entry) => entry.workspace !== undefined).map((entry) => entry.workspace)
    : ['', ...(await findWorkspaces(dir, root.workspaces?.packages ?? root.workspaces ?? []))];
  const manifests = await Promise.all(
    paths.map(async (path) => ({ path, manifest: path === '' ? root : await readManifest(dir, path) })),
  );
  const workspaces = new Set(manifests.map(({ manifest }) => manifest.name));

  const byKey = new Map();
  // Patches end with the project they belong to, which package.json doesn't mention.
  entries.forEach((entry, id) => entry.keys.forEach((key) => byKey.set(key.replace(/::locator=.*$/, ''), id)));
  const find = createFinder(byKey, root.resolutions);
  const fromCatalog = berry ? await readCatalogs(dir) : (name, spec) => spec;

  const graph = { projects: [], nodes: new Map(), missing: 0, needsLookup: true };
  const link = (name, spec, parent) => {
    // Local folders don't come from a registry, and workspaces are projects of their own.
    if (/^(link|portal|workspace):/.test(spec)) return [];
    const id = find(name, spec, parent);
    if (id === undefined) {
      // Yarn 1 doesn't list workspaces in its lockfile.
      if (!workspaces.has(name)) graph.missing++;
      return [];
    }
    return entries[id].workspace === undefined ? [{ name, id }] : [];
  };

  entries.forEach((entry, id) => {
    if (entry.workspace !== undefined) return;
    graph.nodes.set(id, {
      name: entry.name,
      version: entry.version,
      registry: entry.registry,
      dependencies: Object.entries(entry.dependencies).flatMap(([name, spec]) => link(name, spec, entry.name)),
    });
  });
  for (const { path, manifest } of manifests) {
    graph.projects.push({
      path,
      dependencies: [...directDependencies(manifest)].flatMap(({ name, dev, spec: listed }) => {
        const spec = fromCatalog(name, listed);
        return link(name, spec, manifest.name).map((found) => ({ ...found, spec, dev }));
      }),
    });
  }
  return graph;
}

function readClassic(text) {
  return parseYarn1(text).map(({ keys, version, resolved = '', dependencies }) => {
    // The address has the real name of an aliased package.
    const tarball = /^https?:.*\/-\/.*\.tgz/.test(resolved);
    const registry = PUBLIC.test(resolved) ? 'public' : tarball ? 'private' : null;
    const name = registry === 'public'
      ? decodeURIComponent(resolved.replace(PUBLIC, '').split('/-/')[0])
      : splitDescriptor(keys[0])[0];
    return { keys, name, version, registry, dependencies };
  });
}

function readBerry(text) {
  const { __metadata, ...lock } = load(text, { schema: FAILSAFE_SCHEMA });
  return Object.entries(lock).map(([key, { version, resolution, dependencies = {} }]) => {
    const [name, source] = splitDescriptor(resolution);
    // A patched package is still the same release.
    const release = source.replace(/^patch:[^#]*?@npm(:|%3A)/i, 'npm:').replace(/#.*$/, '');
    const registry = !release.startsWith('npm:') ? null : release.includes('::') ? 'private' : 'public';
    const entry = { keys: key.split(', '), name, version, dependencies, registry };
    if (source.startsWith('workspace:')) {
      const path = source.slice('workspace:'.length);
      entry.workspace = path === '.' ? '' : path;
    }
    return entry;
  });
}
