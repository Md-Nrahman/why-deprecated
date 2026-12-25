// Every lockfile is turned into the same graph:
//
//   projects: [{ path, dependencies: [{ name, spec, dev, id }] }]
//   nodes:    Map of id -> { name, version, deprecated, dependencies: [{ name, id }] }
//   missing:  how many dependencies the lockfile has no entry for
//   needsLookup: the lockfile has no deprecation messages, see registry.js. Nodes then
//             also have registry: "public", "private" or null if they aren't from one

/**
 * Finds every deprecated package and the direct dependencies that bring it in.
 *
 * @returns {{ name: string, version: string, message: string, causes: {
 *   project: string, name: string, spec: string, version: string, chain: string[] }[] }[]}
 */
export function findDeprecated({ projects, nodes }, { omitDev = false } = {}) {
  const found = new Map();
  for (const project of projects) {
    const seen = new Set();
    for (const { name, spec, dev, id: start } of project.dependencies) {
      if ((dev && omitDev) || seen.has(name)) continue;
      seen.add(name);

      // Breadth first, so the first chain found is the shortest one.
      const steps = new Map([[start, { name, parent: null }]]);
      const queue = [start];
      for (const id of queue) {
        const node = nodes.get(id);
        if (node.deprecated) {
          const label = `${node.name}@${node.version}`;
          if (!found.has(label)) {
            found.set(label, {
              name: node.name,
              version: node.version,
              message: node.deprecated,
              causes: [],
            });
          }
          const { causes } = found.get(label);
          if (!causes.some((cause) => cause.project === project.path && cause.name === name)) {
            const chain = [];
            for (let at = id; at !== null; at = steps.get(at).parent) {
              chain.unshift(`${steps.get(at).name}@${nodes.get(at).version}`);
            }
            causes.push({ project: project.path, name, spec, version: nodes.get(start).version, chain });
          }
        }
        for (const next of node.dependencies) {
          if (steps.has(next.id)) continue;
          steps.set(next.id, { name: next.name, parent: id });
          queue.push(next.id);
        }
      }
    }
  }
  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, 'en', { numeric: true }),
  );
}
