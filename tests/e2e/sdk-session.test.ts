import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeSession, destroyBrowser, executeChain, executeCommand, HTTPServer, openSession } from '../../src/index.js';
import { containerCdpEndpoint, localOrContainerDescribe } from './helpers/cloud-or-chrome.js';
import { startFixtureServer } from './helpers/fixture-server.js';

localOrContainerDescribe()('public API session ownership', () => {
  const cdpEndpoint = containerCdpEndpoint();
  const http = new HTTPServer({ port: 0, tokens: ['session-test'] });
  let fixture: Awaited<ReturnType<typeof startFixtureServer>>;
  let base: string;
  let requests = 0;

  beforeAll(async () => {
    fixture = await startFixtureServer({
      get '/sdk'() {
        requests++;
        return '<title>Same session</title><h1>First</h1><p>Second</p>';
      },
    });
    const { host, port } = await http.start();
    base = `http://${host}:${port}/api/v1`;
  });

  afterAll(async () => {
    await http.stop();
    await destroyBrowser();
    await fixture?.close();
  });

  it('openSession, a single command and a chain use the same tab', async () => {
    const sessionName = 'node-sdk-' + process.pid;
    await openSession(sessionName, fixture.url('/sdk'), { cdpEndpoint });
    try {
      const title = await executeCommand('title', {}, sessionName);
      expect(title.data).toEqual({ title: 'Same session' });
      const chain = await executeChain('title && text h1', { sessionName });
      expect(chain.steps.map(step => step.data)).toEqual([{ title: 'Same session' }, { text: 'First' }]);
    } finally {
      await closeSession(sessionName);
    }
  });

  it('navigates once per new HTTP session and closes that session', async () => {
    const request = async (path: string, method = 'GET', data?: object) => {
      const response = await fetch(base + path, {
        method,
        headers: { Authorization: 'Bearer session-test', 'Content-Type': 'application/json' },
        body: data && JSON.stringify(data),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const session = 'http-api-' + process.pid;
    const before = requests;
    const params = { url: fixture.url('/sdk') };
    const go = await request('/exec', 'POST', { command: 'goto', params, session, cdpEndpoint });
    expect(go).toMatchObject({ success: true });
    const chain = await request('/chain', 'POST', { chain: 'title && text --selector h1', session, cdpEndpoint });
    expect(chain).toMatchObject({
      success: true,
      steps: [{ data: { title: 'Same session' } }, { data: { text: 'First' } }],
    });
    expect(requests - before).toBe(1);
    expect(await request('/sessions')).toMatchObject({ sessions: [expect.objectContaining({ name: session })] });
    expect(await request('/sessions/' + session, 'DELETE')).toMatchObject({ success: true });
    expect(await request('/sessions')).toMatchObject({ sessions: [] });
  });
});
