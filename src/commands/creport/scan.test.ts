import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { ScanCommand } from './scan';

describe('ScanCommand', () => {
  it('construye los mismos argumentos de Trivy, Syft y Gitleaks que antes y mantiene el flujo de API', async () => {
    const comando = new ScanCommand({
      apiUrl: 'https://api.example',
      service: 's',
      project: 'p',
      scanPath: '/repo',
    });
    const llamadasApi: Array<{ endpoint: string; body: any }> = [];
    comando.callApi = (async (endpoint: string, _method: string, body?: any) => {
      llamadasApi.push({ endpoint, body });
      if (body?.status === 'start') return { tools: ['trivy', 'sbom', 'gitleaks'] };
      return { analysis: { id: 'a1' } };
    }) as typeof comando.callApi;

    const ejecuciones: Array<{ bin: string; args: string[]; maxBuffer?: number }> = [];
    comando.scanOptions = {
      redact: false,
      resolveBinary: (tool) => `/fake/${tool}`,
      exec: async (bin, args, opts) => {
        ejecuciones.push({ bin, args, maxBuffer: opts.maxBuffer });
        if (bin.endsWith('gitleaks')) {
          writeFileSync(args[args.indexOf('--report-path') + 1], '[]');
        }
        return { stdout: '{}', stderr: '' };
      },
    };

    const log = console.log;
    console.log = () => {};
    try {
      await comando.execute();
    } finally {
      console.log = log;
    }

    assert.deepEqual(ejecuciones[0].args.slice(0, 4), ['fs', '--format', 'json', '--quiet']);
    assert.equal(ejecuciones[0].args.at(-1), '/repo');
    assert.equal(ejecuciones[0].maxBuffer, 20 * 1024 * 1024);
    assert.deepEqual(ejecuciones[1].args, ['dir:/repo', '--output', 'cyclonedx-json', '--quiet']);
    assert.equal(ejecuciones[1].maxBuffer, 50 * 1024 * 1024);
    const g = ejecuciones[2].args;
    assert.deepEqual(
      [g[0], g[1], g[2], g[3], ...g.slice(5)],
      ['detect', '--source', '/repo', '--report-path', '--report-format', 'json', '--no-banner', '--exit-code', '0'],
    );
    assert.ok(!g.includes('--redact'));

    // start, y por herramienta: in_progress + completed (sbom se conserva tal cual hacia la API)
    assert.deepEqual(
      llamadasApi.map((c) => `${c.body.tool ?? '-'}:${c.body.status}`),
      ['-:start', 'trivy:in_progress', 'trivy:completed', 'sbom:in_progress', 'sbom:completed',
       'gitleaks:in_progress', 'gitleaks:completed'],
    );
  });
});
