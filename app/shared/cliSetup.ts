export interface CliBackendCheck {
  backend: string;
  subscriptionId?: string;
  accountName?: string;
  ready: boolean;
  readiness: string | null;
  transport: string | null;
  diagnostics: string[];
  fixes: string[];
}

export interface CliSetupCheck {
  exitCode: 0 | 2 | 4;
  repository: string[];
  backends: CliBackendCheck[];
  routes: string[];
  stderr: string[];
}
