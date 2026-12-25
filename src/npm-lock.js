// Reads package-lock.json and npm-shrinkwrap.json (lockfileVersion 2 or 3).

const NM = 'node_modules/';

/** "node_modules/a/node_modules/@b/c" -> "@b/c" */
export function nameFromPath(path) {
  const at = path.lastIndexOf(NM);
  return at === -1 ? path : path.slice(at + NM.length);
}

/** Finds the installed copy of `name` that the package at `from` would load. */
export function resolve(packages, from, name) {
  let dir = from;
  for (;;) {
    const path = (dir ? dir + '/' : '') + NM + name;
    if (Object.hasOwn(packages, path)) {
      const entry = packages[path];
      return entry.link ? entry.resolved : path;
    }
    if (!dir) return null;
    const slash = dir.lastIndexOf('/');
    dir = slash === -1 ? '' : dir.slice(0, slash);
  }
}

export function readNpmLock(text) {
  return npmGraph(JSON.parse(text));
}

export function npmGraph({ packages }) {
  if (!packages) throw new Error('This lockfile is too old. Run "npm install" with npm 7 or newer.');

  const isProject = (path) => !path.includes(NM);
  const links = (from, dependencies, dev = false) =>
    Object.entries(dependencies ?? {}).flatMap(([name, spec]) => {
      const id = resolve(packages, from, name);
      // Workspaces are projects of their own, so links to them are left out.
      // Optional and peer dependencies may be missing.
      return id === null || isProject(id) ? [] : [{ name, spec, dev, id }];
    });
  const all = (path, entry) => [
    ...links(path, entry.dependencies),
    ...links(path, entry.optionalDependencies),
    ...links(path, entry.peerDependencies),
  ];

  const graph = { projects: [], nodes: new Map(), missing: 0 };
  for (const [path, entry] of Object.entries(packages)) {
    if (isProject(path)) {
      graph.projects.push({
        path,
        dependencies: [...all(path, entry), ...links(path, entry.devDependencies, true)],
      });
    } else if (!entry.link) {
      graph.nodes.set(path, {
        name: entry.name ?? nameFromPath(path),
        version: entry.version,
        deprecated: entry.deprecated,
        dependencies: all(path, entry),
      });
    }
  }
  return graph;
}
