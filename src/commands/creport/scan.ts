import { scanWithGitleaks, scanWithSyft, scanWithTrivy } from '@getgitops/scanner';
import type { ScanOptions } from '@getgitops/scanner';
import { Command } from '../command';

const SCANNERS = {
  trivy: { nombre: 'Trivy', scan: scanWithTrivy },
  syft: { nombre: 'Syft', scan: scanWithSyft },
  gitleaks: { nombre: 'Gitleaks', scan: scanWithGitleaks },
} as const;

export class ScanCommand extends Command {
  /** Opciones pasadas al paquete de scan. El CLI no redacta los secretos de Gitleaks. */
  scanOptions: ScanOptions = {
    redact: false,
    logger: { info: (msg) => console.log(msg), error: (msg) => console.error(msg) },
  };

  constructor(options: any) {
    super(options);
    this.apiURL = this.apiURL + '/code-report';
  }

  async execute() {
    console.log('🚀 Obteniendo herramientas de escaneo...');

    const scanStart = await this.callApi('scan', 'POST', {
      service: this.params.service,
      project: this.params.project,
      gitInfo: {
        repositoryUrl: this.params.gitRepoUrl,
        branch: this.params.gitBranch,
        author: this.params.gitAuthor,
        version: this.params.gitVersion,
        commit: this.params.gitCommit,
      },
      status: 'start', // Add status field to indicate the scan is start
      error: null,
      result: {},
    });
    const tools = scanStart.tools || [];
    console.log(`🔧 Herramientas de escaneo obtenidas: ${tools.join(', ')}`);

    for (const tool of tools as string[]) {
      // El servidor puede enviar 'sbom' como alias de 'syft'.
      const clave = tool === 'sbom' ? 'syft' : tool;
      if (clave !== 'trivy' && clave !== 'syft' && clave !== 'gitleaks') {
        continue;
      }
      const { nombre, scan } = SCANNERS[clave];

      console.log(`🔧 Preparando para escanear con ${tool}...`);
      const progress = await this.callApi('scan', 'POST', {
        service: this.params.service,
        project: this.params.project,
        tool,
        status: 'in_progress', // Add status field to indicate the scan is in progress
      });

      const analysisID = progress.analysis.id;
      console.log('🔍 Analysis ID:', analysisID);

      const resultados = await scan(this.params.scanPath || '.', this.scanOptions).catch(async (error) => {
        console.error(`❌ Error al ejecutar ${nombre}:`, error.message);
        await this.callApi('scan', 'POST', {
          analysisId: analysisID,
          result: {},
          tool,
          status: 'failed',
          error: error.message,
        });
        return null;
      });
      if (resultados === null) {
        continue;
      }
      console.log(`✅ Resultados de ${nombre} obtenidos. Enviando resultados al servidor...`);
      await this.callApi('scan', 'POST', {
        analysisId: analysisID,
        result: resultados,
        tool,
        status: 'completed',
      });
      console.log(clave === 'gitleaks' || clave === 'trivy' ? `✅ Escaneo con ${nombre} completado.` : `✅ Escaneo con ${tool} completado.`);
    }
  }
}
