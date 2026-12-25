import { styleText } from 'node:util';

const list = (items) => items.join(', ');
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function report({ lockfile, deprecated, fixes, unchecked, missing }, { color = false, upgrades = true } = {}) {
  const paint = (style, text) => (color ? styleText(style, text, { validateStream: false }) : text);
  const out = [];
  if (lockfile === null) {
    out.push('There is no lockfile, so these are the versions a fresh npm install would use.', '');
  }
  if (unchecked.length > 0) {
    const names = list(unchecked.slice(0, 5)) + (unchecked.length > 5 ? ', ...' : '');
    out.push(`Not checked, because they are not in the public npm registry: ${names} (${unchecked.length} in total)`, '');
  }
  if (missing > 0) {
    out.push(`${plural(missing, 'dependency link')} could not be found in ${lockfile}. Is it up to date?`, '');
  }
  if (deprecated.length === 0) {
    out.push(paint('green', 'No deprecated packages found.'));
    return out.join('\n');
  }
  out.push(paint('bold', plural(deprecated.length, 'deprecated package')), '');
  for (const { name, version, message, causes } of deprecated) {
    out.push(`${paint('yellow', `${name}@${version}`)}  ${paint('dim', message.replace(/\s+/g, ' '))}`);
    for (const { project, chain } of causes) {
      out.push(`  ${project ? `[${project}] ` : ''}${chain.join(' > ')}`);
    }
    out.push('');
  }
  if (!upgrades) return out.join('\n').trimEnd();

  const of = (status) => fixes.filter((fix) => fix.status === status);
  const section = (title, items, lines) => {
    if (items.length === 0) return;
    out.push(paint('bold', title), ...items.flatMap(lines), '');
  };
  const where = (projects) => (projects.some(Boolean) ? ` (in ${list(projects.map((p) => p || 'the root'))})` : '');

  section('Fixed by refreshing your lockfile', of('refresh'), (fix) => [
    `  ${paint('green', fix.name)}${where(fix.projects)}: ${fix.command}`,
  ]);
  section('Fixed by upgrading', of('upgrade'), (fix) => [
    `  ${paint('green', fix.name)}${where(fix.projects)}: ${fix.version} -> ${fix.target}`,
  ]);
  section('Not fixed by any upgrade yet', of('blocked'), (fix) => [
    `  ${paint('red', fix.name)}${where(fix.projects)}: the newest release, ${fix.target}, still brings in`,
    ...fix.remaining.map((item) => `    ${item.chain.join(' > ')}`),
  ]);
  section('Not tested', [...of('skipped'), ...of('failed')], (fix) => [`  ${fix.name}: ${fix.reason}`]);
  if (of('upgrade').length > 0) {
    out.push(paint('dim', 'Each upgrade was tested on its own. Check its changelog for breaking changes.'));
  }
  return out.join('\n').trimEnd();
}
