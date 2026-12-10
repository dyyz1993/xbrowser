# CDP Driver Pitfalls

Common issues and solutions when working with CDP (Chrome DevTools Protocol) connections.

**Related**: [../SKILL.md](../SKILL.md) for overview, [plugin-development.md](plugin-development.md) for plugin guide.

## Contents

- [contenteditable Input](#contenteditable-input)
- [Safe Clicking](#safe-clicking)
- [Never Close Browser](#never-close-browser)
- [Selector Stability](#selector-stability)
- [React/ProseMirror Input](#reactprosemirror-input)
- [SPA Text Loading](#spa-text-loading)
- [Context Loss After Click](#context-loss-after-click)
- [Debugging Tips](#debugging-tips)
- [Quick Table](#quick-table-from-the-skill)
- [Smart Interaction (framework pages)](#smart-interaction-framework-pages-clicking-and-typing)

---

## contenteditable Input

**Problem**: `page.fill()` does not trigger React/ProseMirror state updates in rich text editors.

**Solution**: Use `keyboard.type()` with delay:

```typescript
// ❌ Wrong — no state update
await page.fill('.editor', content);

// ✅ Correct — triggers React onChange
await page.click('.editor');  // Focus first
await page.keyboard.type(content, { delay: 30 });
```

---

## Safe Clicking

**Problem**: `locator().click()` can cause CDP context destruction, especially in CDP tunnel mode.

**Solution**: Use `evaluateHandle` + `mouse.click()`:

```typescript
// ❌ Wrong — may destroy context
await page.locator('#btn').click();

// ✅ Correct — CDP-safe click
async function safeClickSelector(page: Page, selector: string): Promise<boolean> {
  const handle = await page.evaluateHandle(
    (sel: string) => document.querySelector(sel),
    selector
  );
  const element = handle.asElement();
  if (!element) return false;
  const box = await element.boundingBox();
  if (!box) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
}
```

---

## Never Close Browser

**Problem**: `browser.close()` kills the entire user browser in CDP mode.

**Solution**: Handler auto-disconnects after execution. Never call close:

```typescript
// ❌ NEVER DO THIS in CDP mode
await browser.close();

// ✅ Correct — just return, framework handles cleanup
return ok({ data }, 'Done');
```

---

## Selector Stability

| Selector Type | Stability | Recommendation |
|---------------|-----------|----------------|
| `#id` | High | Preferred |
| `.class-name` | High | Preferred |
| `[data-testid="x"]` | High | Preferred |
| `[placeholder="x"]` | Medium | Acceptable |
| `:has-text("xxx")` | Low | Avoid — SPA text may be delayed |
| `[class*="message"]` | Very Low | Avoid — too generic, matches many elements |

```typescript
// ✅ Good selectors
'#submit-btn'
'.publish-button'
'[data-testid="editor"]'
'input[placeholder*="title"]'

// ❌ Bad selectors
':has-text("发布")'
'[class*="modal"]'
'div > div > button'
```

---

## React/ProseMirror Input

**Problem**: Rich text editors (Dev.to, Medium, CSDN) use ProseMirror/React — standard `fill()` doesn't trigger state.

**Solution**: Focus + keyboard input:

```typescript
// Focus the editor area
await page.click('.ProseMirror');
// Small delay for React to initialize
await page.waitForTimeout(200);
// Type with delay for event propagation
await page.keyboard.type(content, { delay: 30 });
```

---

## SPA Text Loading

**Problem**: `:has-text("xxx")` selectors fail because SPA content loads asynchronously.

**Solution**: Wait for the element first:

```typescript
// ❌ Wrong — text may not exist yet
await page.click(':has-text("Publish")');

// ✅ Correct — wait then click
await page.waitForSelector('.publish-btn', { timeout: 5000 });
await safeClickSelector(page, '.publish-btn');

// Or use text-based clicking with retry
await clickByText(page, 'Publish', 5000);
```

---

## Context Loss After Click

**Problem**: Navigation-triggering clicks cause the current page context to become invalid.

**Solution**: Wait for navigation after click:

```typescript
// ❌ Wrong — page may be navigating
await page.click('#submit');
await page.evaluate(() => document.title);  // Context lost!

// ✅ Correct — wait for new page to load
await Promise.all([
  page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
  page.click('#submit'),
]);
// Now safe to use page
```

---

## Debugging Tips

### Check Connection

```bash
xbrowser health --cdp http://localhost:9221
xbrowser console --cdp http://localhost:9221 --duration 3000
```

### Screenshot for Debugging

```bash
xbrowser screenshot --cdp http://localhost:9221 --output output/debug.png
```

### View Live State

```bash
xbrowser viewer --cdp http://localhost:9221
# Opens http://localhost:9224/preview/<session>
```

### Network Capture

```bash
xbrowser network --cdp http://localhost:9221 --filter api.example.com --format json
```

## Quick Table (from the skill)

| Scenario | Wrong | Right |
|----------|-------|-------|
| contenteditable input | `page.fill()` | `page.keyboard.type({ delay: 30 })` |
| Clicking elements | `locator().click()` | `evaluateHandle` + `mouse.click(x,y)` |
| Closing browser | `browser.close()` | Handler auto-disconnects |
| Selectors | a selector guessed from the page source | a ref from the last snapshot (`@e5`); class / id / data-testid. The Playwright forms resolve too (`button:has-text("Sign in")`, `.item >> nth=1`, `role=button[name="Go"]`, `css=#id`), but text can load late, so they are not the first choice |
| File upload (CDP mode) | `el.click()` / click file input | `page.mouse.click(trigger)` + `page.setInputFiles`；bridge 通道用 `setFiles`（`DOM.setFileInputFiles`） |
| Synthetic events (CDP Firewall) | several clicks / other code around a click / `dispatchEvent(new InputEvent(...))` in `page.evaluate` | rejected with the alternative (`page.mouse.click(x, y)`, `smart-click` / `smart-type`). A **lone** `el.click()` / `el?.click()` / `dispatchEvent(new MouseEvent('click'))` — the whole code, nothing else — is auto-converted into a real mouse click and reported as an info tip (`trusted click on button#ok at (431, 218)`); `XBROWSER_TRUSTED_CLICK_CONVERSION=off` restores the block |
| Framework page click/type 无反应 | 手搓 fiber 上溯 / `__reactProps$` / 合成事件 | `smart-click` / `smart-type`（先探测框架再走策略阶梯，每次降级带原因） |

## Smart Interaction (framework pages: clicking and typing)

React/Vue/Next/Nuxt 等框架页面点击或输入没反应时，别手搓 fiber / 合成事件（被 CDP Guard 拦，且下个框架版本就失效），用 smart 系列——先探测页面指纹（`profile`，<30ms），再走策略阶梯：P0 真实事件 → P1 懒加载定位 → P2 框架处理器直调，失败时返回「试过什么、被什么挡住」：

```bash
xbrowser profile                                          # 指纹：react18.3.1 / vue3 / angular22.3.0 / svelte …
xbrowser smart-click --selector '#submit'                 # 按选择器点
xbrowser smart-click --text 'Connect a domain'            # 按可见文本点
xbrowser smart-type --selector '#q' --text 'hi' --press-enter-after
xbrowser smart-click --selector '.wrap input' --lazy-container '.wrap'   # QQ 邮箱搜索框形态：先点容器触发懒加载
xbrowser smart-click --selector '#agree' --frame captcha.example.com     # 跨域 iframe（OOPIF）；同源 iframe 自动穿透
```

三通道同源：主通道（CLI）与桥接通道（`POST /exec {"cmd":"smartClick","args":{"tabId":…,"selector":…}}`，另有 `smartType` / `profile`）跑同一份策略代码。受控输入键流被回弹时自动降级「原生 value setter + 框架 onChange」。实战校准：CF dash = react-dom 18.3.1（devtools hook 权威），QQ 邮箱搜索框 = React 16 懒加载受控（smart 系列一梯到底自动处理）。

P2 框架直调是可审计的合法兜底，规则引擎以 warn 记录（rule `framework-direct`），页面零事件流，站点行为埋点可发现。Such a result carries `detail` (ending in `no event flow (framework-direct)`) and a warning tip: the real event was blocked and the page state was changed by calling the framework's handler directly, with no event on the page.

The sections above explain these in detail; **[file-upload/SKILL.md](../file-upload/SKILL.md)** for the full file-upload decision tree (5 patterns, 豆包 reference-image 实战, helper function, recorder integration, debugger checklist).
