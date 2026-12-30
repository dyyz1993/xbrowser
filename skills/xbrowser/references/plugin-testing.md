# Plugin testing

Use [plugin development](plugin-development.md) for project structure. The official workspace is [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins). A third-party package can use its own test runner. Use a disposable browser profile, local fixtures and an account with no publishing credentials.

## Test the public command

For an independent plugin, run the project's dependency installation and type checks, then inspect the local directory. Use the exact site name registered by the plugin.

```sh
npm install
npm run typecheck
xbrowser plugin validate . --publish --json
xbrowser plugin inspect . --json
npm pack --dry-run
```

After review, install and invoke your own code. For the `hello` starter:

```sh
xbrowser plugin install .
xbrowser plugin schema hello-local hello --json
xbrowser hello-local hello --name Alice --json
xbrowser hello-local hello --json
xbrowser plugin uninstall hello-local
```

Check the returned message for both a supplied name and the default. Try empty input and check the process status, structured error and hints. Test a clean installation of the packed files as well. A workspace can hide missing runtime dependencies. When inspecting a third-party archive, examine its contents first. Installation loads code.

## Verify an official plugin

In the plugin repository use Node.js 22 with the pinned pnpm 10 release. Commands below are relative to that repository's root.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm typecheck:plugins
pnpm check:contracts
pnpm exec vitest run tests/plugins/marketplace.test.ts
pnpm test
```

- `pnpm typecheck` covers shared types, plugin source and the test suite. `typecheck:plugins` compiles each entry independently.
- `check:contracts` registers the repository's own code without invoking the command handlers. Run it without any release credentials. It checks folder names, slugs, versions, registered names, explicit login requirements and command documentation.
- `node scripts/check-contracts.mjs baidu` selects a single plugin. Use `pnpm docs:commands baidu` to create missing command documentation and update managed sections. Existing command descriptions and examples need manual review.
- The release comparison can be previewed with `node scripts/publish-plugins.mjs --only baidu --dry-run`. This contacts the target marketplace and does not upload an archive.

## Test a handler in isolation

Place tests under `tests/plugins/` in the official plugin repository. Relative imports use `../../plugins/<slug>/index.ts`. Use a small fake registration API or a real `Core` loader. Capture the command entry, parse the input with its parameter schema and exercise the handler with only the context it needs. Mock page calls and network requests at the boundary. Existing examples:

- [Marketplace submission](https://github.com/dyyz1993/xbrowser-plugins/blob/master/tests/plugins/marketplace.test.ts) covers registration, credentials and upload form fields with local fixtures.
- [File upload](https://github.com/dyyz1993/xbrowser-plugins/blob/master/tests/shared/file-upload.test.ts) exercises browser-facing input.
- [Media adapters](https://github.com/dyyz1993/xbrowser-plugins/blob/master/tests/plugins/media-contract-adapters.test.ts) checks shared results across plugins.

If a partial module mock is necessary, preserve the real exports used by the rest of the plugin. Avoid globally mocking registration, validation or result construction when those are the subject of the test.

## Coverage checklist

| Scenario | Assert |
| --- | --- |
| Successful command | Exact data and result schema, not just a truthy response |
| Defaults and errors | Required input is validated, defaults are applied, missing page or session produces a useful failure |
| Authentication | Signed-out and signed-in fixtures are distinct. No raw credentials are returned |
| Side effects | Read-only or preview paths do not submit content. Failures do not repeat a completed write |
| Lifecycle | Reuse the caller's page and session. Release temporary tabs, files and listeners on both success and failure |
| Distribution | Archive contains its entry, dependencies and command documentation. Installed `schema` and the manifest agree |

For real page behavior see the [loopback page fixture](https://docs.xbrowser.dev/plugins/page-plugin). Run browser-driver integration tests in the CLI repository where the driver is implemented.
