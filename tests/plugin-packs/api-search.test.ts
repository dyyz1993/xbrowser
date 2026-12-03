/**
 * `api-search` built-in plugin pack.
 *
 * The fixtures under ./fixtures were recorded from the OLD one-command plugins
 * against the live APIs (2026-12-04): each keeps the requests the old handler
 * made, the response bodies, and the output the old handler produced from them.
 * The pack is held to all three — same requests, same output.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import pack from '../../src/plugin-packs/api-search/index.js';

interface Recorded {
  url: string;
  headers: Record<string, string>;
  status: number;
  body: string;
}

interface Fixture {
  site: string;
  command: string;
  params: Record<string, unknown>;
  recorded: Recorded[];
  output: unknown;
  oldError?: string;
  /** not recorded from the live API — see `note` */
  synthetic?: boolean;
  note?: string;
}

interface RegisteredCommand {
  description: string;
  scope: string;
  loginRequired: string;
  parameters: { safeParse(input: Record<string, unknown>): { success: boolean; data?: unknown } };
  result?: unknown;
  handler: (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
}

const FIXTURE_DIR = resolve(import.meta.dirname, 'fixtures');

function loadPack(): Map<string, Map<string, RegisteredCommand>> {
  const sites = new Map<string, Map<string, RegisteredCommand>>();
  const xcli = {
    createSite: (config: { name: string }) => {
      const commands = new Map<string, RegisteredCommand>();
      sites.set(config.name, commands);
      return {
        command(name: string, def: RegisteredCommand) {
          commands.set(name, def);
        },
        login() {},
        logout() {},
      };
    },
  };
  pack(xcli as never);
  return sites;
}

/** serve the fixture's bodies in order and report the requests the handler made */
async function replay(command: RegisteredCommand, fixture: Fixture): Promise<{ requests: Array<{ url: string; headers: Record<string, string> }>; output: unknown }> {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  let i = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    requests.push({ url, headers });
    const next = fixture.recorded[Math.min(i++, fixture.recorded.length - 1)];
    return new Response(next.body, { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    return { requests, output: await command.handler(fixture.params, {}) };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const realFetch = globalThis.fetch;
const fixtures: Fixture[] = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as Fixture);

const EXPECTED: Record<string, string[]> = {
  maven: ['search'],
  packagist: ['search'],
  rubygems: ['search'],
  nuget: ['search'],
  crates: ['search', 'crate'],
  semanticscholar: ['search'],
  pubmed: ['search'],
  stackoverflow: ['search'],
  pypi: ['search', 'package', 'downloads'],
};

describe('api-search pack — registration', () => {
  const sites = loadPack();

  it('registers the nine former plugins as sites with the same commands', () => {
    expect([...sites.keys()].sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [site, commands] of Object.entries(EXPECTED)) {
      expect([...sites.get(site)!.keys()].sort(), site).toEqual([...commands].sort());
    }
  });

  it('keeps every command usable without a browser or a login', () => {
    for (const commands of sites.values()) {
      for (const [name, command] of commands) {
        expect(command.scope, name).toBe('project');
        expect(command.loginRequired, name).toBe('none');
        expect(command.description.length, name).toBeGreaterThan(8);
      }
    }
  });

  it('takes `query` and `limit` on every search command, with limit defaulting to 20 and coerced from text', () => {
    for (const [site, commands] of sites) {
      const search = commands.get('search')!;
      const parsed = search.parameters.safeParse({ query: 'x', limit: '7' });
      expect(parsed.success, site).toBe(true);
      expect(parsed.data, site).toMatchObject({ query: 'x', limit: 7 });
      expect(search.parameters.safeParse({ query: 'x' }).data, site).toMatchObject({ limit: 20 });
      expect(search.parameters.safeParse({}).success, site).toBe(false);
    }
  });

  it('pack.json describes exactly the sites and commands that get registered, as an ES module', () => {
    const meta = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../src/plugin-packs/api-search/pack.json'), 'utf8')) as {
      type?: string;
      xbrowser: { sites: Record<string, { description: string; commands: string[] }> };
    };
    // without "type": "module" Node reparses the pack on every load and warns
    expect(meta.type).toBe('module');
    expect(Object.keys(meta.xbrowser.sites).sort()).toEqual([...sites.keys()].sort());
    for (const [site, commands] of sites) {
      expect([...meta.xbrowser.sites[site].commands].sort(), site).toEqual([...commands.keys()].sort());
      expect(meta.xbrowser.sites[site].description.length, site).toBeGreaterThan(5);
    }
  });
});

describe('api-search pack — parity with the old plugins (recorded from the live APIs)', () => {
  let sites: Map<string, Map<string, RegisteredCommand>>;

  beforeAll(() => {
    sites = loadPack();
  });

  beforeEach(() => {
    globalThis.fetch = realFetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('has a fixture for every command', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(12);
  });

  it('says which fixtures are synthetic instead of recorded, and only those', () => {
    // recorded 2026-12-04: Semantic Scholar answered HTTP 429 (anonymous rate
    // limit) on every attempt; its fixture follows the API's documented shape
    const synthetic = fixtures.filter((f) => f.synthetic).map((f) => `${f.site}.${f.command}`);
    expect(synthetic).toEqual(['semanticscholar.search']);
    for (const f of fixtures) {
      if (f.synthetic) expect(f.note, f.site).toContain('429');
      else expect(f.note, f.site).toBeUndefined();
    }
  });

  it('has a fixture for every command (detailed)', () => {
    const covered = new Set(fixtures.map((f) => `${f.site}.${f.command}`));
    for (const [site, commands] of Object.entries(EXPECTED)) {
      for (const command of commands) expect(covered.has(`${site}.${command}`), `${site} ${command}`).toBe(true);
    }
  });

  for (const fixture of fixtures) {
    const label = `${fixture.site} ${fixture.command}`;
    it(`${label}: sends the same requests as the old plugin`, async () => {
      const { requests } = await replay(sites.get(fixture.site)!.get(fixture.command)!, fixture);
      expect(requests).toEqual(fixture.recorded.map((r) => ({ url: r.url, headers: r.headers })));
    });

    if (fixture.site === 'maven' && fixture.command === 'search') {
      // The old handler crashed here (TypeError … .join is not a function): it read
      // Maven's `p` field as an array, and the API now returns the packaging type.
      it(`${label}: answers where the old plugin crashed`, async () => {
        const { output } = await replay(sites.get('maven')!.get('search')!, fixture);
        const docs = (JSON.parse(fixture.recorded[0].body) as { response: { docs: Array<Record<string, unknown>> } }).response.docs;
        const result = output as { success: boolean; data: unknown };
        expect(fixture.oldError).toContain('TypeError');
        expect(result.success).toBe(true);
        expect(result.data).toHaveLength(5);
        expect((result.data as Array<Record<string, unknown>>)[0]).toMatchObject({
          rank: 1,
          groupId: 'org.openidentityplatform.commons.json-ref',
          artifactId: 'jackson',
          version: '2.3.0',
          description: '',
          timestamp: new Date(docs[0].timestamp as number).toISOString().slice(0, 10),
          url: 'https://search.maven.org/artifact/org.openidentityplatform.commons.json-ref/jackson/',
        });
      });
      return;
    }

    if (fixture.oldError !== undefined) {
      // a recording the old plugin could not complete (rate-limited API): no output to compare
      it(`${label}: old plugin failed on the live API — ${fixture.oldError.slice(0, 60)}`, () => {
        expect(fixture.oldError).toBeDefined();
      });
      return;
    }

    it(`${label}: returns exactly what the old plugin returned`, async () => {
      const { output } = await replay(sites.get(fixture.site)!.get(fixture.command)!, fixture);
      expect(output).toEqual(fixture.output);
    });
  }
});

describe('api-search pack — failure paths', () => {
  let sites: Map<string, Map<string, RegisteredCommand>>;
  const serve = (status: number, body: string): Array<{ url: string; headers: Record<string, string> }> => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      });
      return new Response(body, { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return requests;
  };

  beforeAll(() => {
    sites = loadPack();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('fails with the old message when the API has no rows', async () => {
    serve(200, '[]');
    const out = (await sites.get('rubygems')!.get('search')!.handler({ query: 'zzz-no-such-gem', limit: 20 }, {})) as { success: boolean; message: string };
    expect(out).toMatchObject({ success: false, message: 'No gems matched "zzz-no-such-gem"' });
  });

  it('fails when a JSON envelope has an empty list', async () => {
    serve(200, JSON.stringify({ response: { docs: [] } }));
    const out = (await sites.get('maven')!.get('search')!.handler({ query: 'qqq', limit: 20 }, {})) as { success: boolean; message: string };
    expect(out).toMatchObject({ success: false, message: 'No artifacts matched "qqq"' });
  });

  it('throws on a non-2xx API answer, naming status and URL', async () => {
    serve(500, 'oops');
    await expect(sites.get('nuget')!.get('search')!.handler({ query: 'x', limit: 20 }, {})).rejects.toThrow(
      /HTTP 500 .* from https:\/\/azuresearch-usnc\.nuget\.org\/query\?q=x/,
    );
  });

  it('treats a 429 as an error rather than an empty result', async () => {
    serve(429, '');
    await expect(sites.get('semanticscholar')!.get('search')!.handler({ query: 'x', limit: 20 }, {})).rejects.toThrow(/HTTP 429/);
  });

  it('crates.io requests carry the User-Agent the API requires', async () => {
    const requests = serve(200, JSON.stringify({ crates: [{ name: 'serde', max_version: '1.0.0' }] }));
    await sites.get('crates')!.get('search')!.handler({ query: 'serde', limit: 3 }, {});
    expect(requests[0].headers['user-agent']).toBe('xbrowser/1.0');
    expect(requests[0].url).toBe('https://crates.io/api/v1/crates?q=serde&per_page=3');
  });

  it('caps the crates.io page size at 100 and pubmed at 100', async () => {
    let requests = serve(200, JSON.stringify({ crates: [] }));
    await sites.get('crates')!.get('search')!.handler({ query: 'x', limit: 500 }, {});
    expect(requests[0].url).toContain('per_page=100');
    requests = serve(200, JSON.stringify({ esearchresult: { idlist: [] } }));
    await sites.get('pubmed')!.get('search')!.handler({ query: 'x', limit: 500 }, {});
    expect(requests[0].url).toContain('retmax=100');
  });

  it('pubmed stops after the id lookup when nothing matched', async () => {
    const requests = serve(200, JSON.stringify({ esearchresult: { idlist: [] } }));
    const out = (await sites.get('pubmed')!.get('search')!.handler({ query: 'nothing', limit: 5 }, {})) as { success: boolean; message: string };
    expect(out).toMatchObject({ success: false, message: 'No articles matched "nothing"' });
    expect(requests).toHaveLength(1);
  });

  it('slices the rows to `limit`', async () => {
    serve(200, JSON.stringify([{ name: 'a' }, { name: 'b' }, { name: 'c' }]));
    const out = (await sites.get('rubygems')!.get('search')!.handler({ query: 'x', limit: 2 }, {})) as { data: Array<{ name: string }> };
    expect(out.data.map((r) => r.name)).toEqual(['a', 'b']);
  });
});

describe('api-search pack — pypi search page', () => {
  let sites: Map<string, Map<string, RegisteredCommand>>;
  const serve = (body: string): void => {
    globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
  };

  beforeAll(() => {
    sites = loadPack();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('parses the package snippets of a real results page', async () => {
    serve(
      [
        '<a class="package-snippet">',
        '<span class="package-snippet__name">requests</span>',
        '<span class="package-snippet__version">2.32.3</span>',
        '<p class="package-snippet__description">Python HTTP for Humans.</p>',
        '</a>',
        '<a class="package-snippet">',
        '<span class="package-snippet__name">requests-toolbelt</span>',
        '<span class="package-snippet__version">1.0.0</span>',
        '<p class="package-snippet__description">A toolbelt of useful classes.</p>',
        '</a>',
      ].join('\n'),
    );
    const out = (await sites.get('pypi')!.get('search')!.handler({ query: 'requests', limit: 5 }, {})) as { success: boolean; data: unknown };
    expect(out.success).toBe(true);
    expect(out.data).toEqual([
      { rank: 1, name: 'requests', version: '2.32.3', description: 'Python HTTP for Humans.', url: 'https://pypi.org/project/requests/' },
      { rank: 1 + 1, name: 'requests-toolbelt', version: '1.0.0', description: 'A toolbelt of useful classes.', url: 'https://pypi.org/project/requests-toolbelt/' },
    ]);
  });

  it('reports no match on the challenge page PyPI serves to non-browser clients', async () => {
    const challenge = fixtures.find((f) => f.site === 'pypi' && f.command === 'search')!;
    expect(challenge.recorded[0].body).toContain('Client Challenge');
    serve(challenge.recorded[0].body);
    const out = (await sites.get('pypi')!.get('search')!.handler({ query: 'requests', limit: 5 }, {})) as { success: boolean; message: string };
    expect(out).toMatchObject({ success: false, message: 'No packages matched "requests"' });
  });
});
