/**
 * Runs before every test file (vitest.config.ts and vitest.e2e.config.ts both list it).
 *
 * `plugins.autoInstall` is on by default: a command whose name is neither a loaded plugin's nor a
 * built-in's is looked up on the marketplaces (src/plugin/on-demand-install.ts). No test may ask a
 * marketplace that way, or read the real `~/.xbrowser/config.json` on the way — so the switch is
 * turned off here for every test, and for the CLI processes a test spawns, which inherit it.
 * `XBROWSER_PLUGIN_AUTO_INSTALL=off` is answered before anything is read.
 *
 * The tests of the feature itself turn it back on for their own file, explicitly
 * (tests/plugin/on-demand-install.test.ts, tests/cli/plugin-routing-on-demand.test.ts); a test of
 * what `xbrowser config` answers deletes the variable first, since the environment's value is the
 * one in effect.
 */
process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'off';
