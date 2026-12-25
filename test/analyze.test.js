import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze, latestSpec, refreshCommand } from '../src/index.js';
import { report } from '../src/report.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function project(manifest, packages) {
  const dir = await mkdtemp(join(tmpdir(), 'why-deprecated-test-'));
  dirs.push(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
  if (packages) {
    await writeFile(
      join(dir, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': manifest, ...packages } }),
    );
  }
  return dir;
}

const old = { version: '1.0.0', deprecated: 'too old' };
/** A stand-in for npm: every trial gets the packages listed for its spec. */
const fakeNpm = (bySpec) => async (manifest) => {
  const [spec] = Object.values(manifest.dependencies);
  if (bySpec[spec] instanceof Error) throw bySpec[spec];
  return { packages: { '': manifest, ...bySpec[spec] } };
};
const run = async (bySpec, spec = '^1.0.0') => {
  const dir = await project({ dependencies: { a: spec } }, {
    'node_modules/a': { version: '1.0.0', dependencies: { old: '1' } },
    'node_modules/old': old,
  });
  return analyze(dir, { resolver: fakeNpm(bySpec) });
};

test('knows which specs come from a registry', () => {
  assert.equal(latestSpec('^1.0.0'), 'latest');
  assert.equal(latestSpec('*'), 'latest');
  assert.equal(latestSpec('npm:real@^1.0.0'), 'npm:real@latest');
  assert.equal(latestSpec('npm:@scope/real@1'), 'npm:@scope/real@latest');
  for (const spec of ['file:../a', 'github:a/b', 'a/b', 'git+ssh://x/y.git', 'workspace:*', 'https://x/y.tgz']) {
    assert.equal(latestSpec(spec), null, spec);
  }
});

test('uses the command of the project\'s package manager', () => {
  const chain = ['a', 'old'];
  assert.equal(refreshCommand('npm', 'a', chain), 'npm update a old');
  assert.equal(refreshCommand('pnpm', 'a', chain), 'pnpm update --recursive --no-save a old');
  assert.equal(refreshCommand('yarn', 'a', chain), 'yarn upgrade a');
  assert.equal(refreshCommand('yarn-berry', 'a', chain), 'yarn up --recursive a old');
});

test('"packageManager" decides which lockfile is read', async () => {
  const dir = await project({ packageManager: 'pnpm@10.0.0', dependencies: { a: '1' } }, {});
  await writeFile(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  assert.equal((await analyze(dir)).lockfile, 'pnpm-lock.yaml');
});

test('suggests a lockfile refresh when the current range is already fixed', async () => {
  const { fixes } = await run({ '^1.0.0': { 'node_modules/a': { version: '1.2.0' } } });
  assert.equal(fixes[0].status, 'refresh');
  assert.equal(fixes[0].command, 'npm update a old');
});

const stillOld = {
  'node_modules/a': { version: '1.0.0', dependencies: { old: '1' } },
  'node_modules/old': old,
};

test('suggests an upgrade only when it removes everything deprecated', async () => {
  const result = await run({ '^1.0.0': stillOld, latest: { 'node_modules/a': { version: '3.0.0' } } });
  assert.equal(result.fixes[0].status, 'upgrade');
  assert.equal(result.fixes[0].target, '3.0.0');
  assert.match(report(result), /a: 1\.0\.0 -> 3\.0\.0/);
});

test('says so when the newest release is still affected', async () => {
  const result = await run({ '^1.0.0': stillOld, latest: stillOld });
  assert.equal(result.fixes[0].status, 'blocked');
  assert.match(report(result), /Not fixed by any upgrade yet/);
});

test('reports a failed trial instead of guessing', async () => {
  const result = await run({ '^1.0.0': new Error('offline') });
  assert.equal(result.fixes[0].status, 'failed');
  assert.match(report(result), /a: offline/);
});

test('does not test packages that are not from a registry', async () => {
  const { fixes } = await run({}, 'github:a/b');
  assert.equal(fixes[0].status, 'skipped');
});

test('the command line tool: output, exit codes and an untouched project', async () => {
  const manifest = { dependencies: { a: '^1.0.0' } };
  const dir = await project(manifest, stillOld);
  const before = await readFile(join(dir, 'package-lock.json'), 'utf8');
  const cli = (...args) =>
    new Promise((done) =>
      execFile(
        process.execPath,
        [fileURLToPath(new URL('../bin/cli.js', import.meta.url)), ...args],
        (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );

  const [plain, fail, json, missing, unknown] = await Promise.all([
    cli(dir, '--no-upgrades'),
    cli(dir, '--no-upgrades', '--fail'),
    cli(dir, '--no-upgrades', '--json'),
    cli(join(dir, 'nope')),
    cli('--nope'),
  ]);
  assert.equal(plain.code, 0);
  assert.match(plain.stdout, /a@1\.0\.0 > old@1\.0\.0/);
  assert.equal(fail.code, 1);
  assert.equal(JSON.parse(json.stdout).deprecated[0].name, 'old');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No package\.json/);
  assert.equal(unknown.code, 2);
  assert.equal(await readFile(join(dir, 'package-lock.json'), 'utf8'), before);
  assert.deepEqual((await readdir(dir)).sort(), ['package-lock.json', 'package.json']);
});
