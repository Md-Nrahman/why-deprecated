import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { findDeprecated } from '../src/graph.js';
import { addDeprecations } from '../src/registry.js';
import { findWorkspaces } from '../src/workspaces.js';
import { parseResolution, parseYarn1, readYarnLock } from '../src/yarn-lock.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function project(files) {
  const dir = await mkdtemp(join(tmpdir(), 'why-deprecated-test-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const lookup = async (name) => (name.startsWith('old') ? 'too old' : null);
const causes = (graph, options) =>
  findDeprecated(graph, options).flatMap((item) =>
    item.causes.map((cause) => `[${cause.project}] ${cause.chain.join(' > ')} (${cause.spec})`),
  );

test('parses the Yarn 1 format', () => {
  const [entry] = parseYarn1(`# comment

"@s/a@^1.0.0", "@s/a@>=1 <3", "@s/a@npm:b@1 || 2":
  version "1.2.3"
  resolved "https://registry.yarnpkg.com/@s/a/-/a-1.2.3.tgz#hash"
  dependencies:
    "@s/b" "^1.0.0"
    c ">=1.0.0 <2"
  optionalDependencies:
    d "*"
`);
  assert.deepEqual(entry.keys, ['@s/a@^1.0.0', '@s/a@>=1 <3', '@s/a@npm:b@1 || 2']);
  assert.equal(entry.version, '1.2.3');
  assert.deepEqual(entry.dependencies, { '@s/b': '^1.0.0', c: '>=1.0.0 <2', d: '*' });
  assert.throws(() => parseYarn1('a@1:\n  <<<<<<< HEAD oh no'), /Could not read this line/);
});

test('reads Yarn 1 with workspaces, aliases, resolutions and other registries', async () => {
  const dir = await project({
    'package.json': {
      workspaces: ['packages/*'],
      dependencies: { mine: 'npm:old@^1.0.0', app: '1.0.0', inside: '1' },
      resolutions: { 'a/old-b': '2.0.0' },
    },
    'packages/app/package.json': { name: 'app', version: '1.0.0', devDependencies: { a: '^1.0.0' } },
  });
  const graph = await readYarnLock(
    `# yarn lockfile v1

a@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz#x"
  dependencies:
    old-b "^1.0.0"

inside@1:
  version "1.0.0"
  resolved "https://npm.example.com/inside/-/inside-1.0.0.tgz#x"

"mine@npm:old@^1.0.0":
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/old/-/old-1.0.0.tgz#x"

old-b@2.0.0:
  version "2.0.0"
  resolved "https://registry.yarnpkg.com/old-b/-/old-b-2.0.0.tgz#x"

old-b@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/old-b/-/old-b-1.0.0.tgz#x"
`,
    dir,
  );
  const asked = [];
  const unchecked = await addDeprecations(graph, {
    lookup: (name, version) => (asked.push(`${name}@${version}`), lookup(name)),
  });
  assert.equal(graph.missing, 0);
  assert.deepEqual(unchecked, ['inside@1.0.0']);
  assert.ok(!asked.includes('inside@1.0.0'), 'private packages are not sent to the public registry');
  assert.deepEqual(causes(graph), [
    '[] mine@1.0.0 (npm:old@^1.0.0)',
    '[packages/app] a@1.0.0 > old-b@2.0.0 (^1.0.0)',
  ]);
  assert.equal(causes(graph, { omitDev: true }).length, 1);
});

test('reads newer Yarn versions with workspaces, catalogs and patches', async () => {
  const dir = await project({
    'package.json': { name: 'root', workspaces: ['packages/*'], dependencies: { old: 'catalog:' } },
    '.yarnrc.yml': 'catalog:\n  old: ^1.0.0\ncatalogs:\n  dev:\n    a: ^1.0.0\n',
    'packages/app/package.json': {
      name: 'app',
      dependencies: { root: 'workspace:*', local: 'link:./local' },
      devDependencies: { a: 'catalog:dev' },
    },
  });
  const graph = await readYarnLock(
    `__metadata:
  version: 8

"a@npm:^1.0.0":
  version: 1.0.0
  resolution: "a@npm:1.0.0"
  dependencies:
    old: "patch:old@npm%3A^1.0.0#~/fix.patch"

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"

"old@npm:^1.0.0":
  version: 1.0.0
  resolution: "old@npm:1.0.0"

"old@patch:old@npm%3A^1.0.0#~/fix.patch::locator=root%40workspace%3A.":
  version: 1.0.0
  resolution: "old@patch:old@npm%3A1.0.0#~/fix.patch::version=1.0.0&hash=x&locator=root%40workspace%3A."

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
`,
    dir,
  );
  assert.deepEqual(await addDeprecations(graph, { lookup }), []);
  assert.equal(graph.missing, 0);
  assert.deepEqual(causes(graph).sort(), [
    '[] old@1.0.0 (^1.0.0)',
    '[packages/app] a@1.0.0 > old@1.0.0 (^1.0.0)',
  ]);
});

test('reports packages that the registry does not know', async () => {
  const node = { name: 'a', version: '1.0.0', registry: 'public', dependencies: [] };
  const graph = { projects: [], nodes: new Map([['a', node]]) };
  assert.deepEqual(await addDeprecations(graph, { lookup: async () => undefined }), ['a@1.0.0']);
});

test('splits the patterns of "resolutions"', () => {
  assert.deepEqual(parseResolution('@s/a'), { parent: undefined, name: '@s/a', range: undefined });
  assert.deepEqual(parseResolution('**/a'), { parent: undefined, name: 'a', range: undefined });
  assert.deepEqual(parseResolution('@s/p/**/@s/a'), { parent: '@s/p', name: '@s/a', range: undefined });
  assert.deepEqual(parseResolution('@s/a@npm:^1'), { parent: undefined, name: '@s/a', range: 'npm:^1' });
});

test('finds workspace folders', async () => {
  const dir = await project({
    'package.json': {},
    'packages/a/package.json': {},
    'packages/b/package.json': {},
    'packages/empty/readme.md': 'x',
    'packages/a/node_modules/x/package.json': {},
    'deep/one/two/package.json': {},
    'site/package.json': {},
  });
  assert.deepEqual(await findWorkspaces(dir, ['packages/*', '!packages/b', './site', 'gone']), ['packages/a', 'site']);
  assert.deepEqual(await findWorkspaces(dir, ['deep/**']), ['deep/one/two']);
});
