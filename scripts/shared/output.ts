import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';

export const OUTPUT_DIR = path.resolve(__dirname, '..', '..', 'output');

export function ensureOutputDir(): void {
  ensureDir(OUTPUT_DIR);
}

/** Creates `dir` (and any missing parent folders) if it doesn't already exist - for use with
 *  per-account output directory overrides. */
export function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Resolves an account's `outputDir` override (e.g. "C:\\Users\\me\\Documents\\Itau\\COMPANY_A")
 *  into an absolute path, falling back to the default `OUTPUT_DIR` (project root's `output/`
 *  folder) when unset/blank. A relative override (e.g. "output-company-a") is resolved against
 *  the same project root `OUTPUT_DIR` itself is resolved from, so it behaves consistently no
 *  matter what directory the script is run from. */
export function resolveOutputDir(customDir: string | undefined): string {
  const trimmed = customDir?.trim();
  if (!trimmed) return OUTPUT_DIR;
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(path.dirname(OUTPUT_DIR), trimmed);
}

let logFilePath: string | undefined;

/** Mirrors console.log/warn/error into output/logs/<prefix>-<timestamp>.log (once per process)
 *  so a run can be reviewed afterwards. Messages never contain credentials (see ScraperError). */
export function startLogFile(prefix: string): string | undefined {
  if (logFilePath) return logFilePath;
  try {
    const dir = path.join(OUTPUT_DIR, 'logs');
    ensureDir(dir);
    const file = path.join(dir, `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
    const wrap = (level: 'log' | 'warn' | 'error'): void => {
      const original = console[level].bind(console);
      console[level] = (...args: unknown[]): void => {
        original(...args);
        try {
          fs.appendFileSync(file, `${new Date().toISOString()} ${level.toUpperCase()} ${format(...args)}\n`, 'utf-8');
        } catch {
          // Logging to file is best-effort.
        }
      };
    };
    (['log', 'warn', 'error'] as const).forEach(wrap);
    logFilePath = file;
    console.log(`[${prefix}] logging this run to ${file}`);
    return file;
  } catch {
    return undefined;
  }
}
