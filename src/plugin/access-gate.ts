/**
 * Access gate — the install-time use of the access report.
 *
 * A plugin whose report is not `low` risk is not loaded until someone has seen
 * the report and agreed:
 *
 *   - a terminal: the report is printed and the person is asked
 *   - no terminal (a script, an agent, a command chain): the install fails with
 *     the report in the error; re-running with `--yes` is the explicit consent
 *   - a local directory is code the user has in front of them: disclosed, not asked
 *   - a reviewed marketplace listing that is merely medium risk: disclosed, not asked
 *
 * The gate runs inside the installer, after the files are in place and verified
 * and before anything loads the plugin, so every entry point passes through it.
 */
import { createInterface } from 'node:readline/promises';
import { analyzePlugin, formatAccessReport, type PluginAccessReport } from './access-report.js';
import type { InstalledPlugin } from './installer-types.js';

/** The report was shown and the person said no */
export class PluginAccessDeclinedError extends Error {
  readonly code = 'PLUGIN_ACCESS_DECLINED';
  constructor(name: string) {
    super(`Installation of "${name}" cancelled: the access report was declined.`);
    this.name = 'PluginAccessDeclinedError';
  }
}

/** Nobody can answer a prompt here; the caller has to pass `--yes` after reading the report */
export class PluginAccessConfirmationRequiredError extends Error {
  readonly code = 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED';
  constructor(
    name: string,
    readonly report: PluginAccessReport,
  ) {
    super(
      `"${name}" is not installed yet — its access risk is ${report.risk} and nobody confirmed it.\n` +
        `${formatAccessReport(report, { indent: '  ' })}\n` +
        `Read the report above. To accept it, re-run the install with --yes; to only look, use xbrowser plugin inspect.`,
    );
    this.name = 'PluginAccessConfirmationRequiredError';
  }
}

export interface AccessGateIo {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream & { isTTY?: boolean };
}

export interface AccessGateOptions {
  /** directory of the plugin as installed */
  dir: string;
  /** where the files came from; `local` is never prompted */
  source: InstalledPlugin['source'];
  /**
   * The listing this came from was reviewed (a marketplace plugin with status
   * `approved`). Medium risk is then disclosed without a prompt; high risk is
   * never waived.
   */
  reviewed?: boolean;
  /** the caller read the report and accepts it */
  yes?: boolean;
  /** defaults to the process streams; tests pass their own */
  io?: AccessGateIo;
}

function summary(report: PluginAccessReport): string {
  const parts = [
    report.usesLoginState ? 'your logged-in sessions' : '',
    ...report.capabilities.map((c) => c.id),
  ].filter(Boolean);
  return parts.length ? `it gets ${parts.join(', ')}` : 'it needs no special access';
}

function isYes(answer: string): boolean {
  return /^(?:y|yes)$/i.test(answer.trim());
}

/**
 * Throw unless a plugin with medium or high access risk has been accepted.
 * Returns the report so callers can print or persist it.
 */
export async function gateOnPluginAccess(opts: AccessGateOptions): Promise<PluginAccessReport> {
  const report = analyzePlugin(opts.dir);
  if (report.risk === 'low') return report;

  const io = opts.io ?? { input: process.stdin, output: process.stderr };
  const interactive = io.input.isTTY === true && io.output.isTTY === true;

  if (opts.source === 'local') {
    if (report.risk === 'high' && opts.yes !== true) {
      io.output.write(
        `Note: "${report.name}" has high access risk (${summary(report)}). xbrowser plugin inspect <dir> shows why.\n`,
      );
    }
    return report;
  }

  // Reviewed and merely medium (the usual shape of a site plugin: login state,
  // a download folder): say what it gets and go on.
  if (report.risk === 'medium' && opts.reviewed === true) {
    io.output.write(`"${report.name}" is reviewed; ${summary(report)}.\n`);
    return report;
  }

  if (opts.yes === true) {
    io.output.write(`Installing "${report.name}" — access risk ${report.risk}, accepted with --yes (${summary(report)}).\n`);
    return report;
  }

  if (!interactive) throw new PluginAccessConfirmationRequiredError(report.name, report);

  io.output.write(`\n${formatAccessReport(report)}\n\n`);
  const rl = createInterface({ input: io.input, output: io.output });
  let answer: string;
  try {
    answer = await rl.question(`Install "${report.name}" anyway? [y/N] `);
  } finally {
    rl.close();
  }
  if (!isYes(answer)) throw new PluginAccessDeclinedError(report.name);
  return report;
}
