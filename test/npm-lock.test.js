import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDeprecated as find } from '../src/graph.js';
import { nameFromPath, npmGraph, resolve } from '../src/npm-lock.js';

const findDeprecated = (lock, options) => find(npmGraph(lock), options);

const chains = (result, name) =>
  result.find((item) => item.name === name)?.causes.map((cause) => cause.chain.join(' > '));

test('reads names from paths, including scoped and nested ones', () => {
  assert.equal(nameFromPath('node_modules/a'), 'a');
  assert.equal(nameFromPath('node_modules/a/node_modules/@b/c'), '@b/c');
  assert.equal(nameFromPath('packages/app'), 'packages/app');
});

test('resolves the nearest copy, like Node.js', () => {
  const packages = {
    '': {},
    'node_modules/a': {},
    'node_modules/b': {},
    'node_modules/a/node_modules/b': {},
  };
  assert.equal(resolve(packages, 'node_modules/a', 'b'), 'node_modules/a/node_modules/b');
  assert.equal(resolve(packages, '', 'b'), 'node_modules/b');
  assert.equal(resolve(packages, 'node_modules/a', 'missing'), null);
});

test('blames only the dependency that loads the deprecated copy', () => {
  const lock = {
    packages: {
      '': { dependencies: { old: '^1.0.0', good: '^1.0.0' } },
      'node_modules/old': { version: '1.0.0', dependencies: { glob: '^7.0.0' } },
      'node_modules/good': { version: '1.0.0', dependencies: { glob: '^13.0.0' } },
      'node_modules/glob': { version: '13.0.0' },
      'node_modules/old/node_modules/glob': { version: '7.0.0', deprecated: 'too old' },
    },
  };
  const result = findDeprecated(lock);
  assert.equal(result.length, 1);
  assert.equal(result[0].version, '7.0.0');
  assert.deepEqual(chains(result, 'glob'), ['old@1.0.0 > glob@7.0.0']);
});

test('shows the shortest chain and survives cycles', () => {
  const lock = {
    packages: {
      '': { dependencies: { a: '1' } },
      'node_modules/a': { version: '1.0.0', dependencies: { b: '1', c: '1' } },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '1', a: '1' } },
      'node_modules/c': { version: '1.0.0', deprecated: 'x', dependencies: { b: '1' } },
    },
  };
  assert.deepEqual(chains(findDeprecated(lock), 'c'), ['a@1.0.0 > c@1.0.0']);
});

test('can leave out devDependencies', () => {
  const lock = {
    packages: {
      '': { devDependencies: { old: '1' } },
      'node_modules/old': { version: '1.0.0', dev: true, deprecated: 'x' },
    },
  };
  assert.equal(findDeprecated(lock).length, 1);
  assert.equal(findDeprecated(lock, { omitDev: true }).length, 0);
});

test('reports the workspace that has the dependency', () => {
  const lock = {
    packages: {
      '': { workspaces: ['packages/*'], dependencies: { app: '*' } },
      'packages/app': { name: 'app', version: '1.0.0', dependencies: { old: '1' } },
      'node_modules/app': { resolved: 'packages/app', link: true },
      'packages/app/node_modules/old': { version: '1.0.0', deprecated: 'x' },
    },
  };
  const [item] = findDeprecated(lock);
  assert.equal(item.causes.length, 1);
  assert.equal(item.causes[0].project, 'packages/app');
});

test('uses the real name of an aliased package', () => {
  const lock = {
    packages: {
      '': { dependencies: { mine: 'npm:real@1' } },
      'node_modules/mine': { name: 'real', version: '1.0.0', deprecated: 'x' },
    },
  };
  assert.equal(findDeprecated(lock)[0].name, 'real');
});

test('explains that a lockfile from npm 6 is too old', () => {
  assert.throws(() => findDeprecated({ lockfileVersion: 1, dependencies: {} }), /too old/);
});
