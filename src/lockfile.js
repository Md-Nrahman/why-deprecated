// Reads the dependency graph from an npm lockfile (lockfileVersion 2 or 3).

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

function edges(entry, isProject, omitDev) {
  return {
    ...entry.peerDependencies,
    ...(isProject && !omitDev ? entry.devDependencies : {}),
    ...entry.dependencies,
    ...entry.optionalDependencies,
  };
}

/**
 * Finds every deprecated package and the direct dependencies that bring it in.
 *
 * @returns {{ name: string, version: string, message: string, causes: {
 *   project: string, name: string, spec: string, version: string, chain: string[] }[] }[]}
 */
export function findDeprecated(lock, { omitDev = false } = {}) {
  const { packages } = lock;
  if (!packages) throw new Error('This lockfile is too old. Run "npm install" with npm 7 or newer.');

  const found = new Map();
  const projects = Object.keys(packages).filter((path) => !path.includes(NM));

  for (const project of projects) {
    const root = packages[project];
    for (const [name, spec] of Object.entries(edges(root, true, omitDev))) {
      const start = resolve(packages, project, name);
      // Workspaces are projects of their own, so they are visited separately.
      if (start === null || projects.includes(start)) continue;

      // Breadth first, so the first chain found is the shortest one.
      const parents = new Map([[start, null]]);
      const queue = [start];
      for (const path of queue) {
        const entry = packages[path];
        if (entry.deprecated) {
          const label = `${entry.name ?? nameFromPath(path)}@${entry.version}`;
          if (!found.has(label)) {
            found.set(label, {
              name: entry.name ?? nameFromPath(path),
              version: entry.version,
              message: entry.deprecated,
              causes: [],
            });
          }
          const { causes } = found.get(label);
          if (!causes.some((cause) => cause.project === project && cause.name === name)) {
            const chain = [];
            for (let at = path; at !== null; at = parents.get(at)) {
              chain.unshift(`${nameFromPath(at)}@${packages[at].version}`);
            }
            causes.push({ project, name, spec, version: packages[start].version, chain });
          }
        }
        for (const child of Object.keys(edges(entry, false))) {
          const next = resolve(packages, path, child);
          if (next === null || parents.has(next) || projects.includes(next)) continue;
          parents.set(next, path);
          queue.push(next);
        }
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
