// Reads pnpm-lock.yaml: lockfileVersion 6 and 9 (pnpm 8 and newer), and 13,
// which pnpm 12 can write and pnpm 13 writes by default.

import { FAILSAFE_SCHEMA, loadAll } from 'js-yaml';

const withoutPeers = (key) => key.replace(/\(.*$/, '');

/** "/@a/b@1.0.0(peer@2.0.0)" -> { name: "@a/b", version: "1.0.0" } */
export function parseKey(key) {
  const id = withoutPeers(key.replace(/^\//, ''));
  const at = id.indexOf('@', 1);
  return at === -1 ? { name: id, version: '' } : { name: id.slice(0, at), version: id.slice(at + 1) };
}

export function readPnpmLock(text) {
  // Newer versions of pnpm keep their own tools in a first YAML document.
  const lock = loadAll(text, { schema: FAILSAFE_SCHEMA }).at(-1);
  const major = parseInt(lock?.lockfileVersion, 10);
  if (!(major >= 6)) {
    throw new Error('This pnpm-lock.yaml is too old. Run "pnpm install" with pnpm 8 or newer.');
  }

  const packages = lock.packages ?? {};
  const snapshots = lock.snapshots ?? packages;
  // Version 13 has no deprecation messages, so they have to be looked up.
  const graph = { projects: [], nodes: new Map(), missing: 0, needsLookup: major >= 13 };

  const workspaces = new Set(Object.keys(lock.projects ?? {}).map((path) => path.replaceAll('/', '+')));
  const link = (name, version) => {
    // Workspaces are projects of their own. As a peer, "packages/a" is written as "packages+a".
    if (/^(link|workspace):/.test(version) || workspaces.has(version)) return [];
    // An exact alias in version 13 is written the way it is in package.json.
    const ref = version.replace(/^npm:/, '');
    const id = [ref, `${name}@${ref}`, `/${name}@${ref}`].find((key) => Object.hasOwn(snapshots, key));
    if (id === undefined) graph.missing++;
    return id === undefined ? [] : [{ name, id }];
  };
  // Version 13 adds the specifier for local packages, and leaves out the version of workspaces.
  const full = (value) => (typeof value === 'string' ? { specifier: value, version: value } : value);
  const links = (dependencies) =>
    Object.entries(dependencies ?? {}).flatMap(([name, value]) => link(name, full(value).version));
  // In version 13, peer dependencies are objects. "version" is the one that was chosen.
  const peerLinks = (peers) =>
    Object.entries(peers ?? {}).flatMap(([name, { version }]) => (version ? link(name, version) : []));

  for (const [id, entry] of Object.entries(snapshots)) {
    const base = packages[id] ?? packages[withoutPeers(id)] ?? {};
    const parsed = parseKey(id);
    graph.nodes.set(id, {
      name: base.name ?? parsed.name,
      version: base.version ?? parsed.version,
      deprecated: base.deprecated,
      registry: registryOf(parsed.version, base.resolution),
      dependencies: [
        ...links(entry.dependencies),
        ...links(entry.optionalDependencies),
        ...(major >= 13 ? peerLinks(entry.peerDependencies) : []),
      ],
    });
  }

  const specOf = (name, specifier) => {
    if (!specifier.startsWith('catalog:')) return specifier;
    const catalog = specifier.slice('catalog:'.length) || 'default';
    return lock.catalogs?.[catalog]?.[name]?.specifier ?? specifier;
  };
  // In version 6, a project without workspaces has its dependencies at the top level.
  for (const [path, project] of Object.entries(lock.projects ?? lock.importers ?? { '.': lock })) {
    const direct = (dependencies, dev = false) =>
      Object.entries(dependencies ?? {}).flatMap(([name, value]) => {
        const { specifier, version } = full(value);
        return link(name, version).map((found) => ({ ...found, spec: specOf(name, specifier), dev }));
      });
    graph.projects.push({
      path: path === '.' ? '' : path,
      dependencies: [
        ...direct(project.dependencies),
        ...direct(project.optionalDependencies),
        ...direct(project.devDependencies, true),
      ],
    });
  }

  if (major >= 13) addPeerVariants(graph, snapshots, peerLinks);
  return graph;
}

/**
 * A package in version 13 can be used with different versions of a peer dependency, without
 * saying who uses which. Usually the peer is also reached in another way, and following it
 * here could blame the wrong project. So this only adds the ones that nothing else reaches.
 */
function addPeerVariants(graph, packages, peerLinks) {
  const reached = new Set();
  const visit = (start) => {
    const stack = [start];
    for (let id; (id = stack.pop()) !== undefined; ) {
      if (reached.has(id)) continue;
      reached.add(id);
      stack.push(...graph.nodes.get(id).dependencies.map((dependency) => dependency.id));
    }
  };
  for (const project of graph.projects) project.dependencies.forEach(({ id }) => visit(id));
  // A Set also visits what is added while it is being walked.
  for (const id of reached) {
    for (const variant of packages[id].snapshots ?? []) {
      for (const peer of peerLinks(variant.peerDependencies)) {
        if (reached.has(peer.id)) continue;
        graph.nodes.get(id).dependencies.push(peer);
        visit(peer.id);
      }
    }
  }
}

function registryOf(version, resolution) {
  if (!/^\d+\.\d+\.\d+/.test(version)) return null;
  return resolution?.tarball ? 'private' : 'public';
}
