#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from '../src/index.js';
import { report } from '../src/report.js';

const HELP = `Usage: why-deprecated [folder] [options]

Shows which of your dependencies causes each deprecated package,
and tests which upgrade removes it. Your project is never changed.

Options:
  --omit-dev      Ignore devDependencies
  --no-upgrades   Only show the causes (fast, works offline)
  --fail          Exit with code 1 if anything is deprecated
  --json          Print JSON
  -v, --version   Print the version
  -h, --help      Print this help`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'omit-dev': { type: 'boolean' },
      'no-upgrades': { type: 'boolean' },
      fail: { type: 'boolean' },
      json: { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
  } else if (values.version) {
    console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
  } else {
    const upgrades = !values['no-upgrades'];
    const live = process.stderr.isTTY;
    const result = await analyze(resolve(positionals[0] ?? '.'), {
      omitDev: values['omit-dev'],
      upgrades,
      onProgress: (text) => live && process.stderr.write(`\r\x1b[K${text}`),
    }).finally(() => live && process.stderr.write('\r\x1b[K'));
    const color = process.stdout.isTTY && !process.env.NO_COLOR;
    console.log(values.json ? JSON.stringify(result, null, 2) : report(result, { color, upgrades }));
    if (values.fail && result.deprecated.length > 0) process.exitCode = 1;
  }
} catch (error) {
  console.error(`why-deprecated: ${error.message}`);
  process.exitCode = 2;
}
