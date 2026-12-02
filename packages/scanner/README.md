# @getgitops/scanner

Analiza un directorio con Trivy (`fs`), Syft (SBOM CycloneDX) y Gitleaks. Lo usan el CLI (`@getgitops/cli`) y el worker de GitOps para obtener los mismos resultados. No hace ninguna llamada HTTP salvo la descarga de los binarios, que están fijados por versión y verificados por SHA-256.

```ts
import { runScan } from '@getgitops/scanner';

const resultados = await runScan({
  path: './mi-repo',
  tools: ['trivy', 'syft', 'gitleaks'], // 'sbom' es alias de 'syft'
  timeoutMs: 5 * 60_000,                // por herramienta
  redact: true,                         // Gitleaks --redact (por defecto true)
});
// [{ tool, status: 'completed', result, durationMs } | { tool, status: 'failed', error, durationMs }]
```

Un fallo de una herramienta no impide las demás. Al vencer `timeoutMs` se mata el proceso y esa herramienta falla con `error: 'timeout'`. `signal` cancela todo el scan.

También se exportan `scanWithTrivy`, `scanWithSyft`, `scanWithGitleaks` (lanzan error si fallan) e `installAllTools`.

Los binarios se instalan en `~/.gitops-cli/tools` (o `GOPS_TOOLS_DIR`). Las versiones se actualizan con `npm run tools:update` desde la raíz del repo.

## Release

Sube la versión en `package.json` y `CHANGELOG.md`, y crea el tag `scanner-vX.Y.Z`; el workflow `release-scanner.yml` publica en npm.
