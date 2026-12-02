import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ensureGitleaksInstalled, ensureSyftInstalled, ensureTrivyInstalled } from './installs';
import type { ExecFn, RunScanOptions, ScanLogger, ScanOptions, ScanTool, ToolResult } from './types';

const execFileAsync = promisify(execFile);

const silentLogger: ScanLogger = { info: () => {}, error: () => {} };

const defaultExec: ExecFn = (bin, args, opts) =>
  execFileAsync(bin, args, { maxBuffer: opts.maxBuffer, signal: opts.signal, encoding: 'utf8' }) as Promise<{
    stdout: string;
    stderr: string;
  }>;

const defaultResolveBinary = (tool: ScanTool): string => {
  switch (tool) {
    case 'trivy':
      return ensureTrivyInstalled();
    case 'syft':
      return ensureSyftInstalled();
    case 'gitleaks':
      return ensureGitleaksInstalled();
  }
};

class ScanTimeoutError extends Error {
  constructor() {
    super('timeout');
    this.name = 'ScanTimeoutError';
  }
}

class ScanAbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'ScanAbortedError';
  }
}

/**
 * Ejecuta un binario aplicando el timeout por herramienta y la señal global.
 * Si vence el timeout o se aborta, se mata el proceso y se lanza 'timeout' / 'aborted'.
 */
async function run(
  tool: ScanTool,
  args: string[],
  maxBuffer: number,
  opts: ScanOptions,
): Promise<{ stdout: string; stderr: string }> {
  const exec = opts.exec ?? defaultExec;
  const bin = (opts.resolveBinary ?? defaultResolveBinary)(tool);

  if (opts.signal?.aborted) throw new ScanAbortedError();

  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    controller.abort();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer =
    opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, opts.timeoutMs)
      : undefined;

  try {
    return await exec(bin, args, { maxBuffer, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new ScanTimeoutError();
    if (aborted) throw new ScanAbortedError();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

function isControlError(error: unknown): boolean {
  return error instanceof ScanTimeoutError || error instanceof ScanAbortedError;
}

export async function scanWithTrivy(path: string = '.', opts: ScanOptions = {}): Promise<unknown> {
  const logger = opts.logger ?? silentLogger;
  logger.info(`🔍 Ejecutando Trivy en la ruta: ${path}`);
  try {
    const { stdout } = await run(
      'trivy',
      ['fs', '--format', 'json', '--quiet', '--skip-version-check', '--disable-telemetry', path],
      20 * 1024 * 1024, // Buffer expandido para reportes grandes
      opts,
    );
    return JSON.parse(stdout);
  } catch (error: any) {
    if (isControlError(error)) throw error;
    // Si Trivy devuelve un código de salida distinto de 0 pero genera stdout
    if (error.stdout) {
      return JSON.parse(error.stdout);
    }
    throw new Error(`Error al ejecutar Trivy: ${error.message}`);
  }
}

export async function scanWithSyft(path: string = '.', opts: ScanOptions = {}): Promise<unknown> {
  const logger = opts.logger ?? silentLogger;
  logger.info(`📦 Generando SBOM con Syft en la ruta: ${path}`);
  try {
    const { stdout } = await run(
      'syft',
      [`dir:${path}`, '--output', 'cyclonedx-json', '--quiet'],
      50 * 1024 * 1024,
      opts,
    );
    return JSON.parse(stdout);
  } catch (error: any) {
    if (isControlError(error)) throw error;
    if (error.stdout) {
      return JSON.parse(error.stdout);
    }
    throw new Error(`Error al ejecutar Syft: ${error.message}`);
  }
}

export async function scanWithGitleaks(path: string = '.', opts: ScanOptions = {}): Promise<unknown> {
  const logger = opts.logger ?? silentLogger;
  logger.info(`🕵️ Ejecutando Gitleaks en la ruta: ${path}`);
  const reportDir = mkdtempSync(join(tmpdir(), 'gitleaks-report-'));
  const reportPath = join(reportDir, 'report.json');
  try {
    const args = [
      'detect',
      '--source', path,
      '--report-path', reportPath,
      '--report-format', 'json',
      '--no-banner',
      '--exit-code', '0',
    ];
    if (opts.redact ?? true) args.push('--redact');

    const { stdout, stderr } = await run('gitleaks', args, 20 * 1024 * 1024, opts);

    const fileOutput = (() => {
      try {
        return readFileSync(reportPath, 'utf8').trim();
      } catch {
        return '';
      }
    })();

    const output = fileOutput || (stdout || '').trim();
    if (!output) {
      return { Findings: [] };
    }

    try {
      return JSON.parse(output);
    } catch {
      if (stderr && stderr.trim()) {
        throw new Error(stderr.trim());
      }
      throw new Error('Gitleaks devolvió una salida no válida en JSON');
    }
  } catch (error: any) {
    if (isControlError(error)) throw error;
    const output = error.stdout || error.stderr || '';
    if (output && output.trim()) {
      try {
        return JSON.parse(output.trim());
      } catch {
        // Si no es JSON, se propaga el error original.
      }
    }
    throw new Error(`Error al ejecutar Gitleaks: ${error.message}`);
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

const SCANNERS: Record<ScanTool, (path: string, opts: ScanOptions) => Promise<unknown>> = {
  trivy: scanWithTrivy,
  syft: scanWithSyft,
  gitleaks: scanWithGitleaks,
};

/**
 * Ejecuta las herramientas en el orden recibido. Un fallo de una herramienta
 * no impide las demás: se devuelve como resultado `failed`.
 */
export async function runScan(opts: RunScanOptions): Promise<ToolResult[]> {
  const { path, tools, ...scanOpts } = opts;
  const results: ToolResult[] = [];

  for (const requested of tools) {
    const tool = (requested === 'sbom' ? 'syft' : requested) as ScanTool;
    const start = Date.now();
    const scanner = SCANNERS[tool];
    if (!scanner) {
      results.push({ tool, status: 'failed', error: `herramienta no soportada: ${requested}`, durationMs: 0 });
      continue;
    }
    try {
      const result = await scanner(path, scanOpts);
      results.push({ tool, status: 'completed', result, durationMs: Date.now() - start });
    } catch (error: any) {
      const message = error?.message ?? String(error);
      scanOpts.logger?.error(`❌ Error al ejecutar ${tool}: ${message}`);
      results.push({ tool, status: 'failed', error: message, durationMs: Date.now() - start });
    }
  }
  return results;
}
