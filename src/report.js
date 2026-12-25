import { styleText } from 'node:util';

const list = (items) => items.join(', ');
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function report({ source, deprecated, fixes }, { color = false, upgrades = true } = {}) {
  const paint = (style, text) => (color ? styleText(style, text, { validateStream: false }) : text);
  if (deprecated.length === 0) return paint('green', 'No deprecated packages.');

  const out = [];
  if (source === 'resolved') {
    out.push('There is no package-lock.json, so these are the versions a fresh npm install would use.', '');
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
    `  ${paint('green', fix.name)}${where(fix.projects)}: npm update ${fix.refresh.join(' ')}`,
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
