export type ScanTool = 'trivy' | 'syft' | 'gitleaks';

export type ToolResult =
  | { tool: ScanTool; status: 'completed'; result: unknown; durationMs: number }
  | { tool: ScanTool; status: 'failed'; error: string; durationMs: number };

export interface ScanLogger {
  info(msg: string): void;
  error(msg: string): void;
}

export interface ExecOptions {
  maxBuffer?: number;
  signal?: AbortSignal;
}

/** Ejecutor de binarios (por defecto `execFile`, nunca shell). Inyectable para tests. */
export type ExecFn = (
  bin: string,
  args: string[],
  opts: ExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface ScanOptions {
  /** Timeout por herramienta en ms; al vencer se mata el proceso y falla con error 'timeout'. */
  timeoutMs?: number;
  /** Cancelación global. */
  signal?: AbortSignal;
  /** Gitleaks `--redact`; por defecto true. */
  redact?: boolean;
  /** Por defecto silencioso. */
  logger?: ScanLogger;
  /** Ejecutor de binarios inyectable (tests). */
  exec?: ExecFn;
  /** Resuelve la ruta del binario (por defecto, instala/verifica la versión fijada). Inyectable (tests). */
  resolveBinary?: (tool: ScanTool) => string;
}

export interface RunScanOptions extends ScanOptions {
  /** Directorio a analizar. */
  path: string;
  /** En el orden recibido. Acepta el alias 'sbom' (= syft). */
  tools: Array<ScanTool | 'sbom'>;
}
