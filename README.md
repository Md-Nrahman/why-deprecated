# why-deprecated

Find out which of your dependencies causes each `npm warn deprecated` message, and which upgrade really removes it.

```sh
npx why-deprecated
```

`npm install` tells you that `inflight` or `glob` is deprecated, but you probably never installed those yourself. This tool shows who did. This is part of its output for Express:

```
glob@7.2.3  Old versions of glob are not supported, ...
  eslint@8.47.0 > file-entry-cache@6.0.1 > flat-cache@3.2.0 > rimraf@3.0.2 > glob@7.2.3
  nyc@17.1.0 > glob@7.2.3

superagent@8.1.2  Please upgrade to superagent v10.2.2+, ...
  supertest@6.3.4 > superagent@8.1.2

Fixed by upgrading
  eslint: 8.47.0 -> 10.17.0
  supertest: 6.3.4 -> 7.3.2

Not fixed by any upgrade yet
  nyc: the newest release, 18.0.0, still brings in
    nyc@18.0.0 > glob@13.0.7
```

## How it works

1. It reads `package-lock.json` and follows each deprecated package back to your own `package.json`.
2. For each dependency it finds, it asks npm to resolve that dependency in a temporary folder: first with your current range, then with the newest release.
3. It only suggests an upgrade if the result has no deprecated packages left.

Your project is never changed, nothing is installed, and no install scripts run. The tool itself has no dependencies.

## Options

| Option | What it does |
| --- | --- |
| `[folder]` | The project to check. The default is the current folder. |
| `--omit-dev` | Ignore `devDependencies`. |
| `--no-upgrades` | Only show the causes. Fast, and works offline if you have a lockfile. |
| `--fail` | Exit with code 1 if anything is deprecated, for CI. |
| `--json` | Print JSON. |

Exit code 2 means the check itself failed.

## Good to know

- **It needs Node.js 20.12 or newer, and npm.**
- **pnpm and Yarn:** their lockfiles aren't read yet. Without a `package-lock.json`, npm resolves your `package.json` instead, so versions can differ from yours, and workspace packages aren't included.
- **Each upgrade is tested on its own**, not together with your other dependencies, and your code isn't tested. Read the changelog before a major upgrade.
- **Newer deprecations:** the messages come from your lockfile. A package deprecated after the lockfile was written may not show up.
- **Private registries:** your project's `.npmrc` is copied to the temporary folder during a test and deleted afterwards.

## Use it from code

```js
import { analyze } from 'why-deprecated';

const { deprecated, fixes } = await analyze('path/to/project');
```

## License

MIT
