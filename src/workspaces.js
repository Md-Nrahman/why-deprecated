import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Finds the folders that match "workspaces" patterns and have a package.json. */
export async function findWorkspaces(dir, patterns) {
  const found = new Set();
  for (const pattern of patterns) {
    const exclude = pattern.startsWith('!');
    const parts = pattern.replace(/^!/, '').split('/').filter((part) => part && part !== '.');
    for (const path of await expand(dir, '', parts)) {
      if (exclude) found.delete(path);
      else found.add(path);
    }
  }
  return [...found].sort();
}

async function expand(dir, path, [part, ...rest]) {
  if (part === undefined) {
    const exists = await access(join(dir, path, 'package.json')).then(() => true, () => false);
    return exists && path !== '' ? [path] : [];
  }
  const inside = (name) => (path ? `${path}/${name}` : name);
  if (!part.includes('*')) return expand(dir, inside(part), rest);

  const entries = await readdir(join(dir, path), { withFileTypes: true }).catch(() => []);
  const folders = entries
    .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
    .map((entry) => entry.name);
  if (part === '**') {
    const deeper = folders.map((name) => expand(dir, inside(name), [part, ...rest]));
    return [...(await expand(dir, path, rest)), ...(await Promise.all(deeper)).flat()];
  }
  const escaped = part.split('*').map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`^${escaped.join('.*')}$`);
  const matches = folders.filter((name) => pattern.test(name));
  return (await Promise.all(matches.map((name) => expand(dir, inside(name), rest)))).flat();
}
