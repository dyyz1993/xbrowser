# Recording and playback

Use a test session without credentials or private content. A recording can contain form values, network details, screenshots, URLs and text from the page. Review the file and any companion images before sharing it.

## Record a small flow

Use a page you can safely interact with. Replace `a` with the selector for a safe link if you use another test site.

```sh
xbrowser record start --url https://example.com --session tour
xbrowser record status --session tour
xbrowser click a --session tour
xbrowser record stop --session tour --output tour.yaml
xbrowser record summary --session tour
```

The name after `--session` selects the browser session. If you want to interact manually, first open a visible session with `xbrowser goto https://example.com --headed --session tour`. Use `record start --session tour` in that session. Stop recording before closing it. Choose an output path in a private, writable directory. Without `--output` read the path returned by the command.

## Inspect, filter and replay

```sh
xbrowser extract tour.yaml
xbrowser filter tour.yaml filtered.yaml --exclude scroll
xbrowser session close --session tour
```

Inspect the destination URLs and every action before replay. Replaying can repeat real changes. Keep the original file and filter to a different path. You can use `--exclude scroll,navigation` if later actions do not depend on those events. Slowing a replay helps observation. Prefer an explicit wait for the correct page state when scripting.

```sh
xbrowser replay tour.yaml --slow-mo 100
```

## Convert a recording

The second positional argument is the output path. The extension selects the target.

```sh
xbrowser convert tour.yaml replay.js
xbrowser convert tour.yaml replay.py
xbrowser convert tour.yaml replay.sh
```

The JavaScript and Python scripts need Playwright and a compatible browser in their target environment. The shell script needs the xbrowser CLI. Read the generated selectors and navigation steps before running the exported files. Keep private data and machine-specific paths out of source control.

## Recording file format

The recorder can write YAML or JSON. Below is an abbreviated YAML example. Fields vary by action and recording settings. Older recordings can use a different event format. See [the recorder implementation](../src/recorder/session-recorder.ts) and [the action types](../src/recorder/recording-types.ts) for the current schema.

```yaml
startUrl: http://127.0.0.1:4173
sessionName: tour
startedAt: 2026-12-26T18:09:13.783Z
actions:
  - id: 1
    type: navigation
    timestamp: 1798308553808
    url: http://127.0.0.1:4173/
  - id: 2
    type: cdp-fill
    timestamp: 1798308554869
    url: http://127.0.0.1:4173/
    element:
      tag: input
      selector: "#field"
      strategy: id
      confidence: high
    value: Message
network: []
contextChanges: []
```

The recorder may include snapshots and network information alongside actions. Omitting a field here does not remove it from a real recording. Check the recorded content even when working in a logged-out session.

## Proactive Sensing (主动感知)

In addition to capturing user actions, the recorder proactively scans the
page to discover interactive regions **even if the user never touches them**.
This lets AI/automation answer "what can I do on this page?" without requiring
the user to demo every option.

### `RecordingData.discoveredFilters`

A list of filter/sort/tab/menu/navigation regions found on the page. Each
entry describes one container and the triggers inside it.

```yaml
discoveredFilters:
  - containerSelector: ".search-filter-select-container"
    category: "filter"
    containerText: "综合 新发布 价格 ..."
    triggers:
      - text: "综合"
        selector: ".trigger-zonghe"
        category: "filter"
        hasPopup: false         # updated when a popup is observed for this trigger
        userInteracted: false   # set true when user actually clicks/hovers it
        explored: false         # set true when mouse lingers on it
      - text: "新发布"
        ...
      - text: "价格"
        ...
  - containerSelector: ".search-filter-checkbox-container"
    category: "filter"
    triggers:
      - text: "包邮"
      - text: "全新"
      ...
```

**Key fields**:
- `category` — sort / filter / tab / menu / navigation / unknown
- `triggers[].userInteracted` — true if user actually clicked or hovered this trigger
- `triggers[].hasPopup` — true if a popup was observed appearing from this trigger
- `triggers[].explored` — true if mouse lingered >800ms without clicking

**Why only triggers (not options) are recorded**: Triggers are stable anchors.
Options are recorded separately when a popup actually appears (see below) —
this avoids capturing template/placeholder text from hidden DOM.

### `popup_appear` action

When any popover/dropdown/menu becomes visible (via user hover, click, or
auto-shown), a `popup_appear` action is pushed to the actions stream. This
preserves temporal ordering with user actions so AI can correlate "this click
caused this popup" or "this popup appeared automatically".

```yaml
type: popup_appear
popupAppear:
  trigger:
    selector: ".sort-trigger-xinfabu"
    text: "新发布"
  popup:
    selector: ".sort-dropdown"
    text: "最新 1天内 3天内 7天内 14天内"
    rect: { x: 271, y: 224, w: 120, h: 208 }
    items:
      - { text: "最新", selector: ".item-latest" }
      - { text: "1天内", selector: ".item-1d" }
      - ...
  cause: "user-hover"    # user-hover / user-click / auto / script
  userTriggered: true    # false for auto-shown popups
```

**Replay behavior**: `popup_appear` is an observation, not a user action —
`xbrowser replay` skips these by default. Use them for AI analysis only.

### Three-layer sensing architecture

1. **Baseline scan** (`__xb_scanFilters`) — runs on start and after every
   navigation. Finds all `[role="tablist"]`, `[class*="filter"]`,
   `[class*="sort"]`, etc. and records their triggers.
2. **Long-lived MutationObserver** — runs for the whole recording session.
   Watches all `POPOVER_SELECTORS` containers for `hidden → visible`
   transitions and pushes a `popup_appear` action on each.
3. **mousemove throttled diff** — 300ms throttle + 800ms "stop" detection.
   When the mouse lingers near a trigger, marks it as `explored` and scans
   for nearby popups.

### Limitations

- **No options for un-interacted triggers** — by design, only triggers are
  recorded from the baseline scan. Full option lists require the popup to
  actually appear (layer 2/3 or user action).
- **Dedup is heuristic** — overlapping containers may still produce some
  duplicate triggers in rare cases. Server-side flush merges by container
  selector to mitigate.
- **Performance** — long-lived MutationObserver + mousemove listener add
  overhead. For heavy SPAs with frequent DOM churn, consider `stream: 'raw'`
  mode (which keeps ambient noise but bypasses some filtering).

## Other action types

The recorder also captures (mostly informational, see `src/recorder/recording-types.ts`
for the full list):

- `change`, `submit` — form events
- `dblclick`, `contextmenu` — alternative mouse events
- `drag` — drag-and-drop with from/to coordinates
- `resize`, `visibility` — viewport / tab visibility changes
- `clipboard` — copy / paste / cut
- `touch`, `focus` — mobile / focus events
- `goto`, `cdp-fill`, `cdp-click`, `cdp-eval` — actions injected by xbrowser
  CDP commands (when running automation while recording)
- `filechooser` — file input dialog

## Troubleshooting

- If recording does not start, check `xbrowser session list` and the target session with `xbrowser record status --session tour`. Open the correct URL with `goto`.
- If an action fails on playback, inspect the current page with `snapshot` and compare it with the recorded selector and URL. Reproduce on a test page first.
- If the output file is missing, check the `output` path in the stop response and that the process has write permission.
- If the browser is unavailable, set `XBROWSER_CHROMIUM_PATH` to a trusted local browser executable.
- For current flags use `xbrowser record --help`. The [online guide](https://docs.xbrowser.dev/guide/recording) contains the same workflow in Chinese.
