---
name: xbrowser
description: Use XBrowser code to perform a browser task inside one isolated test session.
---

Use the task ID in the injected instructions in place of TASK_ID. Use only this form,
one script per shell call. Pages persist between calls. The harness saves evidence
and closes the session. Never switch browsers or use a different session.

```bash
xbrowser code --session TASK_ID <<'JS'
await xb.goto("http://127.0.0.1:8000");
return await xb.snapshot();
JS
```

The script runs in Node with top-level await. Return a short value. Batch known
steps together, using loops and conditions as appropriate. Inspect unknown controls
before acting. Use `await xb.eval(() => document.title)` to read the page.
Use `await xb.click('#id')` or the current snapshot's `@eN`, `await xb.fill(selector, text)`,
`await xb.press('Enter')`, `await xb.wait(selector, { timeout: 5000 })`, `await xb.scroll(600)`,
`await xb.text(selector)`, `await xb.url()`, `await xb.pages()`, `await xb.newPage(url)`,
or `xb.page(index)`. Verify the result in the page before reporting. No shell calls inside
the script, other tooling, outside HTTP clients, account changes or real submissions.
