import { version } from '../version.js';

export function showMainHelp(): void {
  console.log(`
xbrowser v${version} - Browser Automation CLI

Usage:
  xbrowser <command> [options]          Execute a single command
  xbrowser "cmd1 && cmd2 && cmd3"       Execute command chain
  echo "cmd" | xbrowser                 Execute from pipe/stdin
  xbrowser run commands.txt             Execute commands from file
  xbrowser -e cmd1 -e cmd2             Execute multiple -e commands
  xbrowser code '<script>'             Run a script: loops and conditions in one call (see Script below)
  xbrowser goto <url> --session work --bridge   Same commands, in your own Chrome (its logins, in a background tab group)
  xbrowser skill                    Agent guide for this version: read it first, or xbrowser skill <reference>

Commands:
  session close [--session <name>]  Close session
  session list                      List sessions
  session show [--session <name>]   Bring a hidden (--headed) session's window out
  session hide [--session <name>]   Hide that window again
  session kill [--session <name>]   Kill session

  goto <url>                        Navigate to URL
  open <url>                        Navigate to URL (alias for goto)
  back                              Go back in history
  forward                           Go forward in history
  refresh                           Reload page

  click <selector>                  Click element (-s <sel>)
  fill <selector> <value>           Fill input (-s <sel> -v <val>)
  type <selector> <text>            Type text (-s <sel> -v <text>)
  press <selector> <key>            Press key (-s <sel> -v <key>)
  select <selector> <value>         Select option (-s <sel> -v <val>)
  hover <selector>                  Hover element (-s <sel>)
  dblclick <selector>               Double click (-s <sel>)
  check <selector>                  Check checkbox (-s <sel>)
  uncheck <selector>                Uncheck checkbox (-s <sel>)
  mouse <action> <x> <y>            Mouse move/click at coordinates
  scroll <direction> [--distance N] Scroll page

  screenshot [--full-page] [--base64]  Take screenshot
  snapshot                          Page snapshot: interactive @refs by default (--type aria/text/dom for other modes)
  eval <expression>                 Evaluate JS
  wait <selector> [--timeout <ms>]  Wait for element (-s <sel>)
  waitForTimeout <ms>               Wait a fixed time (a guess). Prefer wait <selector> for a condition
  waitFor --text <t>                Wait for text/url/selector predicate
  title                             Get page title
  url                               Get current URL
  html [selector]                   Get HTML content
  text [selector]                   Get text content
  find <strategy> <value> [--action click|fill|hover]  Find element by text/role/label

  set-viewport <width> <height>     Set viewport size
  frames                            List all frames
  frame --index <n>                 Switch to frame
  tab list                          List browser tabs
  tab new <url>                     Open new tab
  tab close --index <n>             Close tab
  tab switch --index <n>            Switch to tab

  get-cookies                       Get all cookies
  set-cookie <name> <value>         Set cookie
  clear-cookies                     Clear cookies
  get-local-storage                 Get localStorage
  set-local-storage <key> <value>   Set localStorage item
  clear-local-storage               Clear localStorage

  snapshot                          Get page snapshot with element refs
  observe                           AI agent: observe page state
  act                               AI agent: perform action
  actions <url> --action "..."      Execute action sequence

  console                           Get console messages
  net-debug                         Get network debug info
  perf                              Get performance metrics
  health                            Run page health check (SEO/links/errors)
  structure                         Get page DOM structure
  network <url>                     Capture network traffic
  addinitscript <script>            Add init script

  scrape <url>                      Scrape page to markdown
  crawl <url>                       Crawl website (multi-page)
  search "query"                    Search the web (--engine, --limit, --full)
  map <url>                         Discover all URLs on a website

  convert <rec.yaml> <out.{js,py,sh}> Convert recording to script
  extract <rec.yaml>                Extract LLM-ready summary
  filter <in.yaml> <out.yaml>       Filter recording events
  replay <file>                     Replay recording
  record start --url <url>          Start recording
  record stop                       Stop recording
  record status                     Recording status

  config <get|set|list>             Manage config
  usage [--days N] [--json]         Usage report over command attempts (incl. unknown
                                    commands and mistyped keys; names only, never values;
                                    telemetry off: XBROWSER_USAGE_TELEMETRY=off)
  plugin search <query>             Search for plugins
  plugin install <source>           Install plugin
  plugin uninstall <name>           Uninstall plugin
  plugin list                       List plugins
  plugin check [name] [--offline]   Check plugin versions, compatibility and recent local results
  plugin reload <name>              Reload plugin
  create <name> [--template <type>]  Create plugin (try --template hello)
  serve [--port <p>] [--host <h>] [--token <t>] [--cors-origins <csv>] Start HTTP server (loopback by default)
  remote <url> [command] [--token <t>] Execute on remote server
  run <file> [--headless]           Execute commands from a text file
  run <jobs.json> [--parallel N]    Run named jobs with optional dependsOn
                                    Local account job step: guard <key> assert.assert
                                    --type count --selector "ul li" --expected 4
  viewer [--session <name>]         Print the Viewer or local account URL
  overview [--port <n>]             Local browser panel, accounts and handoff (/sessions)
  session handoff <name>            Print the link to take over a browser
  session events <name> [cursor] [seconds]  Read handoff and workflow events (0–25s)
  session work <name>               List local flows, queued tasks and plugin timings
  session queue <name> <steps...>   Enqueue flow keys or review steps
  skill [name] [--list] [--json]   Print the agent guide, or one of its references
  cloud status|sessions|release|gc  极云浏览器 account: credits, live sessions, release them
  console-panel [--port <n>]       Readonly Console Facade overview
  site-memory run <workflow.json> [--cold]  Run declared workflow in a fresh headless browser
  site-memory report --output <path>        Write HTML run dashboard (never overwrites)
  site-memory mcp                           Readonly stdio MCP over run history
  help                              Show this help
  --version                         Show version
Plugin Commands:
  Installed plugins provide additional commands.
  Use 'xbrowser plugin list' to see installed plugins and their commands.
  Use 'xbrowser <command> --help' for details on any specific command.

Chain Execution (shell-safe, no quotes needed):
   xbrowser goto https://example.com , title , click btn
   xbrowser goto https://example.com + title + screenshot
   xbrowser goto https://example.com -> title -> click btn
   (comma, plus, arrow must have spaces around them)

Chain Execution (needs quotes):
   xbrowser "goto https://example.com && title && click '#btn'"
   xbrowser "goto https://example.com ; screenshot"

Pipe / Stdin:
  echo "goto https://example.com" | xbrowser
  printf "goto https://example.com\\ntitle\\nclick btn\\n" | xbrowser
  xbrowser <<EOF
  goto https://example.com
  title
  click btn
  EOF

Run from File:
  xbrowser run commands.txt
  # commands.txt: one command per line, # for comments, blank lines ok

Eval Flag:
  xbrowser -e "goto https://example.com" -e title -e "click btn"

Script (loops and conditions, one call):
   xbrowser code "await xb.goto('https://example.com'); return await xb.title();"
   xbrowser code --file collect.js          (or: xbrowser code <<'EOF' ... EOF, the script on stdin)
   Every xb call is one command: xb.goto(url)  xb.click(selector)  xb.fill(selector, value)
   xb.eval(script)  xb.text(selector)  xb.snapshot()  xb.wait(selector)  xb.fetch(url)
   xb.cli('<any command line>')             A command that fails throws; return the value you want back
   Act, wait for the result, then look: in one call, no fixed sleep
   xbrowser code --help lists every method, --timeout and --max-steps

Selector Syntax:
  xbrowser click '#btn'              Quoted (handles # in shell)
  xbrowser click -s #btn             Flag form (-s = --selector)
  xbrowser click btn                 Auto-prefix # (treated as #btn)
  xbrowser click .class              Class selector
  xbrowser click [data-id=x]         Attribute selector
  xbrowser click -s "[data-id=x]"    Attribute selector in flag form: quote it
  xbrowser fill -s #input -v hello   Fill with flags (-v = --value)
  xbrowser click 'button:has-text("Sign in")'  By text (also :text-is("…") and text=Sign in)
  xbrowser click '.item >> nth=2'     The Nth match (-1 is the last); css=… and role=button[name="…"] work too

Global Flags:
  --json                            Output as JSON
  --yaml                            Output as YAML
  --session <name>                  Use specific session
  --bridge                          Run in the user's own Chrome through the chrome-bridge extension
                                    (keeps their logins; sticky per session name: later commands on
                                    the same session stay there)
  --cloud                           Run on the cloud browser instead of this machine
                                    (billed per minute; always 'session close' when done)
  --headed                          Start a headed browser hidden (macOS; no window, no focus steal)
  --cdp <endpoint>                  Connect via CDP (url, port, or 'auto')
  --full                            Do not cap the output. Returns over ~8000 chars
                                    are cut by default; the full text goes to
                                    ~/.xbrowser/output/ and the result names that file
  --help, -h                        Show help
`);
}
