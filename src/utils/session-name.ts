/** File-safe session aliases. Also used before loading the browser runtime. */
export function sanitizeSessionName(name: string): string {
  if (!name || name === '.' || name === '..') {
    throw new Error(`Invalid session name "${name}": must be a non-empty file-safe name`);
  }
  if (name.length > 64) {
    throw new Error(`Invalid session name: too long (max 64 chars, got ${name.length})`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(
      `Invalid session name "${name}": only [A-Za-z0-9._-] allowed and it must start with an alphanumeric character`,
    );
  }
  return name;
}
