/**
 * Engine of the `api-search` built-in plugin pack.
 *
 * Nine of the pack's commands are "search an API and get a list back". They
 * differ only in the URL, where the rows sit in the response, and how a row
 * becomes a result; `defineListCommand` is that common shape. Everything that
 * does not fit (a page scraped as HTML, a detail lookup, two chained requests)
 * is written out in providers.ts as a plain command.
 *
 * The engine reproduces the contract the individual plugins had: `query` and
 * `limit` parameters, `fail(...)` with the old message when nothing came back,
 * rows sliced to `limit`, and an error thrown when the API answers non-2xx.
 */
import { z } from 'zod/v4';
import { fail, ok } from '@dyyz1993/xcli-core';

export interface FetchJsonInit {
  headers?: Record<string, string>;
  /** Abort timeout in ms (default 15000). */
  timeoutMs?: number;
}

/** fetch a JSON endpoint with a timeout and an HTTP status check */
export async function fetchJson<T = Record<string, unknown>>(url: string, init: FetchJsonInit = {}): Promise<T> {
  const { headers, timeoutMs = 15000 } = init;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} from ${url}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`);
    }
    throw err;
  }
}

/** fetch a page as text — no timeout and no status check, as the scraped commands always did */
export async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  return res.text();
}

export interface ListParams {
  query: string;
  limit: number;
}

export interface RequestSpec {
  url: string;
  headers?: Record<string, string>;
}

export interface ListCommandSpec<Row> {
  description: string;
  /** label of the `query` parameter in the schema */
  queryLabel?: string;
  /** label of the `limit` parameter in the schema */
  limitLabel?: string;
  result: z.ZodType<Row[]>;
  requests: (p: ListParams) => RequestSpec[];
  /** pick the rows out of the parsed response bodies, in request order */
  rows: (bodies: unknown[]) => Record<string, unknown>[];
  map: (row: Record<string, unknown>, index: number, p: ListParams) => Row;
  /** the failure shown when there are no rows */
  empty: (query: string) => string;
}

export const searchParameters = (queryLabel = 'Search query', limitLabel = 'Max results') =>
  z.object({
    query: z.string().describe(queryLabel),
    limit: z.coerce.number().optional().default(20).describe(limitLabel),
  });

/** A `search` command that returns a ranked list. */
export function defineListCommand<Row>(spec: ListCommandSpec<Row>): SiteCommand {
  return {
    description: spec.description,
    result: spec.result,
    parameters: searchParameters(spec.queryLabel, spec.limitLabel),
    handler: async (p) => {
      const params: ListParams = { query: String(p.query), limit: Number(p.limit) };
      const bodies: unknown[] = [];
      for (const request of spec.requests(params)) {
        bodies.push(await fetchJson(request.url, { headers: request.headers }));
      }
      const rows = spec.rows(bodies);
      if (rows.length === 0) return fail(spec.empty(params.query));
      return ok(rows.slice(0, params.limit).map((row, index) => spec.map(row, index, params)));
    },
  };
}

/** A command that takes one named string (a package or crate name). */
export function defineNameCommand<Params extends z.ZodType<Record<string, unknown>>, Row>(
  spec: {
    description: string;
    result: z.ZodType<Row>;
    parameters: Params;
    handler: (p: z.output<Params>) => Promise<unknown>;
  },
): SiteCommand {
  return {
    description: spec.description,
    result: spec.result,
    parameters: spec.parameters,
    handler: async (p) => spec.handler(p as z.output<Params>),
  };
}

export interface SiteCommand<Params extends z.ZodType<Record<string, unknown>> = z.ZodType<Record<string, unknown>>> {
  description: string;
  result?: z.ZodType<unknown>;
  parameters: Params;
  handler: (p: z.output<Params>, ctx: unknown) => Promise<unknown>;
}

export interface SiteSpec {
  name: string;
  url: string;
  description: string;
  commands: Record<string, SiteCommand>;
}

/**
 * Register one site and its commands. Same declaration the individual plugins
 * used: no login, project scope (no browser needed).
 */
export function registerSite(xcli: XCLIAPI, spec: SiteSpec): void {
  const site = xcli.createSite({
    name: spec.name,
    url: spec.url,
    description: spec.description,
    requiresLogin: false,
  });
  for (const [name, command] of Object.entries(spec.commands)) {
    site.command(name, {
      description: command.description,
      result: command.result,
      loginRequired: 'none',
      scope: 'project',
      parameters: command.parameters,
      handler: command.handler,
    });
  }
}

type XCLIAPI = import('@dyyz1993/xcli-core').XCLIAPI;
