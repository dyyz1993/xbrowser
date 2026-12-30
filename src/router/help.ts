import { helpGenerator, outputFormatter } from '@dyyz1993/xcli-core';
import { fieldsFromZodObject } from '../plugin/contract.js';
import { outputResult } from '../cli/output.js';

export function showCommandHelp(
  siteName: string,
  cmd: unknown,
  siteConfig: { description?: string; name: string; url: string },
  mode: string
): void {
  const c = cmd as {
    name: string;
    description: string;
    scope: string;
    parameters?: unknown;
    examples?: Array<{ cmd: string; description: string }>;
    loginRequired?: 'required' | 'optional' | 'none';
  };

  if (mode === 'json' || mode === 'yaml') {
    const paramsList = fieldsFromZodObject(c.parameters).map(field => ({
      name: field.name,
      type: field.type,
      required: field.required,
      default_: field.default,
      description: field.description ?? '',
      ...(field.enum ? { enumValues: field.enum } : {}),
    }));
    outputResult({
      site: siteName,
      command: c.name,
      description: c.description,
      scope: c.scope,
      ...(c.loginRequired ? { loginRequired: c.loginRequired } : {}),
      parameters: paramsList,
    }, mode);
    return;
  }

  console.log(`\n  ${siteConfig.description || siteConfig.name} (${siteConfig.url})`);
  const text = helpGenerator.generate({
    name: `${siteName} ${c.name}`,
    description: c.description,
    parameters: c.parameters as Parameters<typeof helpGenerator.generate>[0]['parameters'],
    examples: c.examples,
  }, { color: false, emoji: false });
  console.log(text);
  if (c.loginRequired) console.log(`  Login: ${c.loginRequired}`);
  console.log('');
}

export function outputLoginRequired(
  result: { message?: string; tips?: Array<import('@dyyz1993/xcli-core').Tip> },
  mode: string
): void {
  if (mode === 'json' || mode === 'yaml') {
    console.log(outputFormatter.format(result, { mode: mode as 'json' | 'yaml', color: false, emoji: false }));
    return;
  }
  const message = result.message || 'Login required';
  console.error(message);
  for (const tip of result.tips || []) {
    const text = typeof tip === 'string' ? tip : tip.message;
    if (text !== message) console.error(`  💡 ${text}`);
  }
  process.exit(1);
}
