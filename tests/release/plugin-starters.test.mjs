/**
 * Smoke-test the built CLI like a third-party author, outside this checkout.
 * Deliberately install with npm without --legacy-peer-deps or workspace links.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'xbrowser-author-'));
const env = {
  ...process.env, HOME: root,
  XBROWSER_USAGE_TELEMETRY: 'off', XBROWSER_PLUGIN_AUTO_INSTALL: 'off',
  XBROWSER_DAEMON_PORT: '29824', XBROWSER_PREVIEW_PORT: '29823',
  XBROWSER_BRIDGE_HTTP: 'http://127.0.0.1:29847',
};

function run(executable, args, cwd = root, status = 0) {
  const proc = spawnSync(executable, args, {
    encoding: 'utf8', env, cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000,
  });
  if (proc.error) throw proc.error;
  assert.equal(proc.status, status, proc.stderr + '\n' + proc.stdout);
  return proc.stdout;
}

function xb(args, cwd = root, status = 0) {
  const value = JSON.parse(run(process.execPath, [cli, ...args, '--json'], cwd, status));
  assert.equal(value.success, status === 0);
  return status ? value.error : value.data;
}

after(() => {
  spawnSync(process.execPath, [cli, 'daemon', 'stop'], { env, cwd: root, stdio: 'ignore', timeout: 15_000 });
  rmSync(root, { recursive: true, force: true });
});

test('the minimum Node version supports more than --version', () => {
  assert.ok(Array.isArray(xb(['plugin', 'list']).plugins));
  assert.ok(Array.isArray(xb(['session', 'list']).sessions));
});

test('explicit help succeeds, invalid and retired commands fail with JSON', () => {
  const usage = run(process.execPath, [cli, 'session', '--help']);
  assert.match(usage, /xbrowser goto/);
  assert.doesNotMatch(usage, /session open/);
  assert.match(xb(['session', 'open', 'https://example.com'], root, 1), /xbrowser goto/);
  assert.match(xb(['plugin', 'typo'], root, 1), /plugin --help/);
  assert.match(xb(['plugin', 'publish'], root, 1), /xbrowser.dev\/zh\/publish/);
});

for (const template of ['hello', 'static', 'dynamic', 'login', 'api']) {
  test('fresh author project: ' + template, () => {
    const slug = 'demo-' + template;
    const dir = join(root, slug);
    xb(['create', slug, '--template', template]);
    run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts'], dir);
    run('npm', ['run', 'typecheck'], dir);
    const preview = JSON.parse(run('npm', ['pack', '--dry-run', '--json'], dir))[0];
    assert.ok(preview.files.some(file => file.path === 'index.ts'));
    assert.ok(xb(['plugin', 'validate', '.', '--publish'], dir).valid);
    xb(['plugin', 'install', '.', '--yes'], dir);
    try {
      const { commands } = xb(['plugin', 'schema', slug]);
      const { xbrowser } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      assert.deepEqual(commands.map(cmd => cmd.name).sort(), xbrowser.commands.slice().sort());
      for (const doc of xbrowser.commandsDocs) {
        const command = commands.find(item => item.name === doc.name);
        assert.deepEqual(doc.parameters.map(p => p.name), command.form.fields.map(p => '--' + p.name));
        assert.ok(doc.output.length > 0);
      }
      for (const command of commands) {
        for (const field of command.form.fields) assert.notEqual(field.type, 'unknown');
      }
      if (template === 'hello') {
        assert.deepEqual(xb([slug, 'hello', '--name', 'Alice']), { message: 'Hello, Alice!' });
        assert.equal(commands[0].form.fields[0].default, 'World');
        assert.equal(commands[0].form.fields[0].description, 'Name to greet');
      }
      if (template === 'dynamic') {
        const info = JSON.parse(run(process.execPath, [cli, slug, 'interact', '--help', '--json']));
        assert.equal(info.parameters.find(field => field.name === 'value').required, false);
        assert.deepEqual(info.parameters.find(field => field.name === 'action').enumValues, ['click', 'fill', 'hover']);
      }
    } finally {
      xb(['plugin', 'uninstall', slug]);
    }
  });
}
