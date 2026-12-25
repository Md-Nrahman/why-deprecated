const REGISTRY = 'https://registry.npmjs.org';
const CONNECTIONS = 20;

/** Gets a deprecation message from the public npm registry, or undefined if the release isn't there. */
export async function fetchDeprecation(name, version) {
  const url = `${REGISTRY}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`;
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) return (await response.json()).deprecated || null;
      if ([401, 403, 404, 405].includes(response.status)) return undefined;
      problem = `status ${response.status}`;
    } catch (error) {
      problem = error.cause?.code ?? error.message;
    }
    if (attempt === 3) throw new Error(`Could not look up ${name}@${version} in the npm registry (${problem}).`);
    await new Promise((done) => setTimeout(done, attempt * 500));
  }
}

/** Fills in the deprecation messages of a graph. Returns the packages it could not look up. */
export async function addDeprecations(graph, { lookup = fetchDeprecation, onProgress = () => {} } = {}) {
  const releases = new Map();
  const unchecked = new Set();
  for (const node of graph.nodes.values()) {
    const label = `${node.name}@${node.version}`;
    if (node.registry === null) continue;
    if (node.registry === 'private') unchecked.add(label);
    else if (releases.has(label)) releases.get(label).push(node);
    else releases.set(label, [node]);
  }

  const queue = [...releases];
  let finished = 0;
  const worker = async () => {
    for (let job; (job = queue.shift()); ) {
      const [label, nodes] = job;
      const message = await lookup(nodes[0].name, nodes[0].version);
      if (message === undefined) unchecked.add(label);
      else if (message) for (const node of nodes) node.deprecated = String(message);
      if (++finished % 25 === 0) onProgress(`Checking packages: ${finished} of ${releases.size}`);
    }
  };
  await Promise.all(Array.from({ length: CONNECTIONS }, worker));
  return [...unchecked].sort();
}
