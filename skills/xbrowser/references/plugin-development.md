# Plugin development

Use this reference for authoring xbrowser plugins. Use [plugin testing](plugin-testing.md) for local verification. For CLI usage start with the [main guide](../SKILL.md).

## Choose a workspace

- A third-party plugin can live in any working directory. Its own `package.json` and root entry are installed together.
- For official plugins edit `plugins/<slug>` in [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins). Keep shared helpers in `packages/plugin-kit` and add tests in that workspace.
- The CLI repository owns the runtime, installer and scaffold. Its `.xcli/plugins/` is a read-only rollback copy. A project-local loader directory in a consumer's own project is a separate use of that name.

## Scaffold with create

Use Node.js 20.18.1 or later. Check `xbrowser create --help` and `xbrowser plugin --help` first. For earlier installed versions, see the [manual files](https://docs.xbrowser.dev/plugins/plugin-guide).

```sh
xbrowser create hello-local --template hello
cd hello-local
npm install
npm run typecheck
xbrowser plugin validate . --publish --json
xbrowser plugin inspect . --json
```

Review source, dependencies and permissions before installing. Loading a plugin can execute code on the host.

```sh
xbrowser plugin install .
xbrowser plugin schema hello-local hello --json
xbrowser hello-local hello --name Alice --json
xbrowser plugin uninstall hello-local
```

| Template | Commands | Scope |
| --- | --- | --- |
| `hello` | `hello` | Local greeting, no browser |
| `static` (default) | `scrape` | Read the current page |
| `dynamic` | `navigate`, `interact` | Interact with a test page |
| `login` | `check` | Read a signed-in marker after the user logs in |
| `api` | `fetch`, `list-endpoints` | Read JSON without a browser |

## Minimal plugin

The scaffold includes this registration pattern in `index.ts`.

```ts
import { ok, type XCLIAPI } from '@dyyz1993/xcli-core';
import { z } from 'zod/v4';

export default function register(xcli: XCLIAPI): void {
  const site = xcli.createSite({ name: 'hello-local', url: '', description: 'Greet a person locally without opening a browser' });

  site.command('hello', {
    description: 'Return a greeting for the supplied name',
    scope: 'project',
    parameters: z.object({ name: z.string().trim().min(1).default("World").describe("Name to greet") }),
    result: z.object({ message: z.string() }),
    examples: [{"cmd":"xbrowser hello-local hello --name Alice","description":"Return a greeting for the supplied name"}],
    handler: async ({ name }) => ok({ message: 'Hello, ' + name + '!' }),
  });
}
```

Always use a root `index.ts` or `index.js` entry. Use a default registration export and align `createSite({ name })` with the stable `xbrowser.slug`. The current template uses the peer `@dyyz1993/xcli-core@^0.23.0` and imports `zod/v4` from a compatible Zod package. For browser types add `import type {} from '@xbrowser/plugin-kit/types'`. Runtime helper imports need a distributed dependency on the kit.

## Command behavior

- Choose the narrowest appropriate scope. Use `project` for computations. For `page` operations, use the page in the supplied context and report a missing page clearly.
- Define parameter and result schemas. A successful handler returns `ok(data)`. Keep examples free of credentials, private files and machine-specific paths. Specify the observable result of each example.
- Use `page.evaluate(fn, argument)` with explicit serializable data across the page boundary. Do not rely on the page being able to access process variables.
- Reuse the caller's session. Close only the temporary tabs or resources the handler created, including on exceptions. Prefer a stable selector and an observable success condition over arbitrary delays.
- For sign-in, document the affected commands, use a reliable page signal and let the user complete login. Never copy a user profile or collect credentials as part of an example.
- Verify local changes by reinstalling your own development copy with `xbrowser plugin install . --force`. Check `xbrowser plugin schema <slug> --json` from a clean working directory so another local plugin cannot shadow the installation.

## Package and release

1. Keep `version` and `xbrowser.version` identical. Set `xbrowser.commands` to the array of registered names. Provide a description, parameters, output fields, login requirements and runnable examples in `xbrowser.commandsDocs`. A root `xbrowser-commands.json` array takes precedence for uploaded archives.
2. Check `xbrowser.permissions` and `xbrowser.sites` against the implementation. Declare `xbrowser.requiresLogin` when the site or a command depends on authentication. Record command-level `loginRequired` as `none`, `optional` or `required` when known.
3. Run static validation, inspect the access report, and review `npm pack --dry-run` before creating an archive. A new template reserves rights by default. Confirm the author has granted redistribution rights before sharing a package.
4. When the author intends to release, use [the submission form](https://xbrowser.dev/zh/publish) with a single gzip tarball up to 10 MiB, or select an existing public npm package and exact version with inline command documentation. For an automated workflow see the [multipart API](https://docs.xbrowser.dev/plugins/publish-guide).
5. A pending update leaves the approved version available during review. Use a higher version after rejection. In the official plugin repo, the marketplace workflow additionally checks `LICENSE`, `MARKET_DESCRIPTION.md` and `CHANGELOG.md`.

## Media Plugin Template

媒体/音乐/生图/生视频插件必须使用统一媒体契约，不能自造顶层任务字段。

### Header Imports

```typescript
import { z } from 'zod/v4';
import type { XCLIAPI, CommandContext } from '@dyyz1993/xcli-core';
import { ok, fail } from '@dyyz1993/xcli-core';
import type { Page } from '@xbrowser/plugin-kit/types';
import {
  buildMediaDownload,
  buildMediaTask,
  mediaCommandDownloadSchema,
  mediaCommandResultSchema,
} from '@xbrowser/plugin-kit/media-plugin-template';
```

### Command Schemas

```typescript
site.command('generate', {
  description: 'Generate media',
  scope: 'browser',
  result: mediaCommandResultSchema(),
  parameters: z.object({
    prompt: z.string(),
    waitForCompletion: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  handler: async (params, ctx) => {
    const page = (ctx as Record<string, unknown>).page as Page | undefined;
    if (!page) return fail('需要浏览器页面');

    const task = buildMediaTask({
      taskId: `example-${Date.now()}`,
      site: 'example',
      kind: 'audio',
      status: 'submitted',
      providerStatus: 'submitted',
      sessionName: 'default',
      sessionUrl: page.url(),
      localPath: null,
    });
    return ok(task, ['已提交']);
  },
});
```

下载命令必须使用：

```typescript
result: mediaCommandDownloadSchema(),
```

并返回 `buildMediaDownload({ taskId, mediaUrl, localPath, sizeBytes })`。

### Hard Rules

- 统一状态：`submitted / processing / completed / failed / timeout`
- `localPath` 只能在真实写盘成功后返回
- 受保护媒体必须用页面上下文 `fetch(..., { credentials: 'include' })`
- 关键 UI 不允许 `element.click()`；用真实鼠标事件
- 切换模式后必须读回模式状态
- 不新增 `songs[]`、`clips[]`、`audioUrl` 或裸 `url` 作为任务顶层字段

完整文档：[../../docs/media-plugin-template.md](../../../docs/media-plugin-template.md)。
