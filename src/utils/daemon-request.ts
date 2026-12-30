import { resolve } from 'node:path';

/** A long-lived daemon may have been started in a different project. */
export function screenshotOutput(command: string, params: Record<string, unknown>, dir: string): Record<string, unknown> {
  if (command !== 'screenshot' || typeof params.output !== 'string' || !params.output) return params;
  return { ...params, output: resolve(dir, params.output) };
}

/** Encode paths on the client. A chain is parsed only after it reaches the daemon. */
export function daemonRequest(method: string, params: Record<string, unknown>): string {
  if (method === 'exec' && params.command === 'screenshot' && params.params && typeof params.params === 'object') {
    const input = params.params as Record<string, unknown>;
    params = { ...params, params: screenshotOutput('screenshot', input, process.cwd()) };
  } else if ((method === 'chain' || method === 'session:run') &&
             typeof params.chain === 'string' && /\bscreenshot\b/.test(params.chain)) {
    params = { ...params, outputDir: process.cwd() };
  } else if (method === 'record:stop' && typeof params.output === 'string' && params.output) {
    params = { ...params, output: resolve(params.output) };
  }
  return JSON.stringify({ method, params });
}
