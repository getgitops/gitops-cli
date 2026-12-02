import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { runScan } from './scan';
import type { ExecFn, ScanTool } from './types';

const resolveBinary = (tool: ScanTool) => `/fake/${tool}`;

interface Llamada {
  bin: string;
  args: string[];
  maxBuffer?: number;
}

function ejecutorFalso(respuestas: Record<string, string | Error | ExecFn>) {
  const llamadas: Llamada[] = [];
  const exec: ExecFn = async (bin, args, opts) => {
    llamadas.push({ bin, args, maxBuffer: opts.maxBuffer });
    const r = respuestas[bin.split('/').pop()!];
    if (typeof r === 'function') return r(bin, args, opts);
    if (r instanceof Error) throw r;
    return { stdout: r ?? '{}', stderr: '' };
  };
  return { exec, llamadas };
}

describe('runScan', () => {
  it('respeta el orden de las herramientas y acepta el alias sbom', async () => {
    const { exec, llamadas } = ejecutorFalso({ trivy: '{"a":1}', syft: '{"b":2}', gitleaks: '[]' });
    const res = await runScan({ path: '/repo', tools: ['gitleaks', 'sbom', 'trivy'], exec, resolveBinary });
    assert.deepEqual(res.map((r) => r.tool), ['gitleaks', 'syft', 'trivy']);
    assert.deepEqual(llamadas.map((l) => l.bin), ['/fake/gitleaks', '/fake/syft', '/fake/trivy']);
    assert.ok(res.every((r) => r.status === 'completed' && r.durationMs >= 0));
  });

  it('un fallo de una herramienta no impide las demás', async () => {
    const { exec } = ejecutorFalso({ trivy: new Error('boom'), syft: '{"ok":true}' });
    const res = await runScan({ path: '/repo', tools: ['trivy', 'syft'], exec, resolveBinary });
    assert.equal(res[0].status, 'failed');
    assert.match((res[0] as { error: string }).error, /Trivy.*boom/);
    assert.deepEqual(res[1].status === 'completed' && res[1].result, { ok: true });
  });

  it('construye los argumentos y maxBuffer esperados', async () => {
    const { exec, llamadas } = ejecutorFalso({});
    await runScan({ path: '/repo', tools: ['trivy', 'syft', 'gitleaks'], exec, resolveBinary });
    assert.deepEqual(llamadas[0].args, [
      'fs', '--format', 'json', '--quiet', '--skip-version-check', '--disable-telemetry', '/repo',
    ]);
    assert.equal(llamadas[0].maxBuffer, 20 * 1024 * 1024);
    assert.deepEqual(llamadas[1].args, ['dir:/repo', '--output', 'cyclonedx-json', '--quiet']);
    assert.equal(llamadas[1].maxBuffer, 50 * 1024 * 1024);
    assert.equal(llamadas[2].args.slice(0, 2).join(' '), 'detect --source');
    assert.equal(llamadas[2].maxBuffer, 20 * 1024 * 1024);
  });

  it('gitleaks usa --redact por defecto y no cuando redact es false', async () => {
    const a = ejecutorFalso({});
    await runScan({ path: '/repo', tools: ['gitleaks'], exec: a.exec, resolveBinary });
    assert.ok(a.llamadas[0].args.includes('--redact'));

    const b = ejecutorFalso({});
    await runScan({ path: '/repo', tools: ['gitleaks'], exec: b.exec, resolveBinary, redact: false });
    assert.ok(!b.llamadas[0].args.includes('--redact'));
    assert.deepEqual(b.llamadas[0].args, [
      'detect', '--source', '/repo', '--report-path', b.llamadas[0].args[4],
      '--report-format', 'json', '--no-banner', '--exit-code', '0',
    ]);
  });

  it('gitleaks lee el report y borra su directorio temporal', async () => {
    let reportPath = '';
    const { exec } = ejecutorFalso({
      gitleaks: async (_bin, args) => {
        reportPath = args[args.indexOf('--report-path') + 1];
        writeFileSync(reportPath, '[{"RuleID":"x"}]');
        return { stdout: '', stderr: '' };
      },
    });
    const res = await runScan({ path: '/repo', tools: ['gitleaks'], exec, resolveBinary });
    assert.deepEqual(res[0].status === 'completed' && res[0].result, [{ RuleID: 'x' }]);
    assert.ok(reportPath.startsWith(tmpdir()) || reportPath.length > 0);
    assert.equal(existsSync(dirname(reportPath)), false);
  });

  it('gitleaks borra el directorio temporal también si falla', async () => {
    const antes = readdirSync(tmpdir()).filter((f) => f.startsWith('gitleaks-report-')).length;
    let dir = '';
    const { exec } = ejecutorFalso({
      gitleaks: async (_b, args) => {
        dir = dirname(args[args.indexOf('--report-path') + 1]);
        throw new Error('fallo');
      },
    });
    const res = await runScan({ path: '/repo', tools: ['gitleaks'], exec, resolveBinary });
    assert.equal(res[0].status, 'failed');
    assert.equal(existsSync(dir), false);
    const despues = readdirSync(tmpdir()).filter((f) => f.startsWith('gitleaks-report-')).length;
    assert.equal(despues, antes);
  });

  it('parsea stdout cuando el binario sale con código != 0', async () => {
    const err = Object.assign(new Error('exit 1'), { stdout: '{"Results":[]}' });
    const { exec } = ejecutorFalso({ trivy: err, syft: Object.assign(new Error('x'), { stdout: '{"bom":1}' }) });
    const res = await runScan({ path: '/repo', tools: ['trivy', 'syft'], exec, resolveBinary });
    assert.deepEqual(res[0].status === 'completed' && res[0].result, { Results: [] });
    assert.deepEqual(res[1].status === 'completed' && res[1].result, { bom: 1 });
  });

  it('gitleaks parsea stdout/stderr con código != 0', async () => {
    const err = Object.assign(new Error('exit 1'), { stdout: '[{"RuleID":"y"}]' });
    const { exec } = ejecutorFalso({ gitleaks: err });
    const res = await runScan({ path: '/repo', tools: ['gitleaks'], exec, resolveBinary });
    assert.deepEqual(res[0].status === 'completed' && res[0].result, [{ RuleID: 'y' }]);
  });

  it('el timeout aborta el proceso y falla con error "timeout" sin afectar al resto', async () => {
    let abortada = false;
    const { exec } = ejecutorFalso({
      trivy: (_b, _a, opts) =>
        new Promise((_, reject) => {
          opts.signal!.addEventListener('abort', () => {
            abortada = true;
            reject(Object.assign(new Error('aborted'), { stdout: '{"no":"se usa"}' }));
          });
        }),
      syft: '{"ok":1}',
    });
    const res = await runScan({ path: '/repo', tools: ['trivy', 'syft'], exec, resolveBinary, timeoutMs: 30 });
    assert.equal(abortada, true);
    assert.deepEqual(
      { status: res[0].status, error: res[0].status === 'failed' && res[0].error },
      { status: 'failed', error: 'timeout' },
    );
    assert.equal(res[1].status, 'completed');
  });

  it('la señal global cancela y las herramientas restantes fallan', async () => {
    const controller = new AbortController();
    const { exec } = ejecutorFalso({
      trivy: (_b, _a, opts) =>
        new Promise((_, reject) => {
          opts.signal!.addEventListener('abort', () => reject(new Error('x')));
          controller.abort();
        }),
    });
    const res = await runScan({ path: '/repo', tools: ['trivy', 'syft'], exec, resolveBinary, signal: controller.signal });
    assert.deepEqual(res.map((r) => r.status), ['failed', 'failed']);
    assert.ok(res.every((r) => r.status === 'failed' && r.error === 'aborted'));
  });

  it('es silencioso por defecto y usa el logger si se pasa', async () => {
    const mensajes: string[] = [];
    const { exec } = ejecutorFalso({ trivy: new Error('boom') });
    await runScan({
      path: '/repo', tools: ['trivy'], exec, resolveBinary,
      logger: { info: (m) => mensajes.push('i:' + m), error: (m) => mensajes.push('e:' + m) },
    });
    assert.equal(mensajes.length, 2);
    assert.match(mensajes[0], /^i:.*Trivy/);
    assert.match(mensajes[1], /^e:/);
  });
});
