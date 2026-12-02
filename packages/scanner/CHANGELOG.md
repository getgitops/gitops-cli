# Changelog

## 0.1.0

- Primera versión: `runScan`, `scanWithTrivy`, `scanWithSyft`, `scanWithGitleaks` e `installAllTools`, extraídos de `@getgitops/cli`.
- Binarios de Trivy, Syft y Gitleaks fijados y verificados por SHA-256 (`GOPS_TOOLS_DIR` para binarios preinstalados).
- Timeout por herramienta, cancelación con `AbortSignal` y `--redact` de Gitleaks por defecto.
