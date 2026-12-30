import { CORE_VERSION } from '@dyyz1993/xcli-core';
import { satisfies, validRange } from 'semver';
import { version } from '../version.js';

export interface PluginCompatibility {
  state: 'compatible' | 'incompatible' | 'invalid' | 'unspecified';
  requirements: Array<{ name: string; range: string; current: string; matches: boolean }>;
  issues: string[];
}

/** Match only the host versions the author actually constrained. No plugin code is loaded. */
export function pluginCompatibility(pkg: Record<string, unknown>): PluginCompatibility {
  const requirements: PluginCompatibility['requirements'] = [];
  const issues: string[] = [];
  let invalid = false;

  function check(container: unknown, name: string, current: string): void {
    if (container === undefined) return;
    if (!container || typeof container !== 'object' || Array.isArray(container)) {
      invalid = true;
      const field = name === '@dyyz1993/xcli-core' ? 'peerDependencies' : 'engines';
      const issue = field + ' must be an object';
      if (!issues.includes(issue)) issues.push(issue);
      return;
    }
    if (!Object.hasOwn(container, name)) return;
    const range = (container as Record<string, unknown>)[name];
    if (typeof range !== 'string' || !range.trim() || !validRange(range)) {
      invalid = true;
      issues.push('Invalid version range for ' + name);
      return;
    }
    const matches = satisfies(current, range);
    requirements.push({ name, range, current, matches });
    if (!matches) issues.push('Requires ' + name + ' ' + range + ', this CLI provides ' + current);
  }

  check(pkg.engines, 'node', process.versions.node);
  check(pkg.engines, 'xbrowser', version);
  check(pkg.peerDependencies, '@dyyz1993/xcli-core', CORE_VERSION);
  const state = invalid ? 'invalid' : issues.length ? 'incompatible' : requirements.length ? 'compatible' : 'unspecified';
  return { state, requirements, issues };
}
