import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDeprecated } from '../src/graph.js';
import { parseKey, readPnpmLock } from '../src/pnpm-lock.js';

const causes = (graph, options) =>
  findDeprecated(graph, options).flatMap((item) =>
    item.causes.map((cause) => `[${cause.project}] ${cause.chain.join(' > ')} (${cause.spec})`),
  );

test('splits package keys', () => {
  assert.deepEqual(parseKey('a@1.0.0'), { name: 'a', version: '1.0.0' });
  assert.deepEqual(parseKey('/@s/a@1.0.0(@s/b@2.0.0)'), { name: '@s/a', version: '1.0.0' });
  assert.deepEqual(parseKey('a@https://x.dev/a@1.tgz'), { name: 'a', version: 'https://x.dev/a@1.tgz' });
});

test('reads version 9 with workspaces, catalogs, aliases and peers', () => {
  const graph = readPnpmLock(`---
lockfileVersion: '9.0'
importers:
  .:
    dependencies: {pnpm: {specifier: 12.0.0, version: 12.0.0}}
---
lockfileVersion: '9.0'
catalogs:
  default:
    old: {specifier: ^1.0.0, version: 1.0.0}
importers:
  .:
    dependencies:
      old: {specifier: 'catalog:', version: 1.0.0}
      app: {specifier: 'workspace:*', version: 'link:packages/app'}
  packages/app:
    dependencies:
      mine: {specifier: 'npm:real@^2.0.0', version: real@2.0.0(old@1.0.0)}
    devDependencies:
      tool: {specifier: ^3.0.0, version: 3.0.0}
packages:
  old@1.0.0:
    deprecated: 'too old: use new'
  real@2.0.0: {}
  tool@3.0.0:
    deprecated: |-
      two
      lines
snapshots:
  old@1.0.0: {}
  real@2.0.0(old@1.0.0):
    dependencies: {old: 1.0.0}
  tool@3.0.0: {}
`);
  assert.equal(graph.missing, 0);
  assert.equal(graph.needsLookup, false);
  assert.deepEqual(causes(graph), [
    '[] old@1.0.0 (^1.0.0)',
    '[packages/app] mine@2.0.0 > old@1.0.0 (npm:real@^2.0.0)',
    '[packages/app] tool@3.0.0 (^3.0.0)',
  ]);
  assert.equal(causes(graph, { omitDev: true }).length, 2);
});

test('reads version 6 without workspaces', () => {
  const graph = readPnpmLock(`lockfileVersion: '6.0'
dependencies:
  a: {specifier: ^1.0.0, version: 1.0.0(old@1.0.0)}
packages:
  /a@1.0.0(old@1.0.0):
    dependencies: {old: 1.0.0}
  /old@1.0.0:
    deprecated: too old
`);
  assert.deepEqual(causes(graph), ['[] a@1.0.0 > old@1.0.0 (^1.0.0)']);
});

test('reads version 13', () => {
  const graph = readPnpmLock(`{
	"lockfileVersion": "13.0",
	"projects": {
		".": {
			"dependencies": {
				"lib": "workspace:*",
				"exact": "npm:real@1.0.0",
				"plugin": { "specifier": "^1.0.0", "version": "1.0.0" },
				"local": { "specifier": "file:local", "version": "file:local" },
			},
		},
		"packages/lib": {},
	},
	"packages": {
		"real@1.0.0": { "integrity": "x" },
		"host@1.0.0": { "integrity": "x" },
		"host@2.0.0": { "integrity": "x" },
		"plugin@1.0.0": {
			"integrity": "x",
			"peerDependencies": { "lib": { "version": "packages+lib" }, "host": { "specifier": "*" } },
			"snapshots": [
				{ "peerDependencies": { "host": { "version": "1.0.0" } } },
				{ "peerDependencies": { "host": { "version": "2.0.0" } } },
			],
		},
		"local@file:local": {
			"dependencies": { "host": { "specifier": "^1.0.0", "version": "1.0.0" } },
		},
	},
}`);
  assert.equal(graph.missing, 0);
  assert.equal(graph.needsLookup, true);
  assert.equal(graph.nodes.get('real@1.0.0').registry, 'public');
  assert.equal(graph.nodes.get('local@file:local').registry, null);
  for (const node of graph.nodes.values()) if (node.registry) node.deprecated = 'x';
  // host@1 is already reached through "local", so "plugin" isn't blamed for it.
  assert.deepEqual(
    causes(graph).filter((cause) => cause.includes('host')),
    ['[] local@file:local > host@1.0.0 (file:local)', '[] plugin@1.0.0 > host@2.0.0 (^1.0.0)'],
  );
});

test('counts dependencies that the lockfile does not have', () => {
  const graph = readPnpmLock(`lockfileVersion: '9.0'
importers:
  .:
    dependencies: {gone: {specifier: ^1.0.0, version: 1.0.0}}
`);
  assert.equal(graph.missing, 1);
});

test('explains that a lockfile from pnpm 7 is too old', () => {
  assert.throws(() => readPnpmLock('lockfileVersion: 5.4\n'), /too old/);
});
