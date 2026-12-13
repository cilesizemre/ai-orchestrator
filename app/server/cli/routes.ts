import type { Express } from 'express';
import type { CliRoutesContext } from './context.js';
import { registerPreviewRoutes } from './previewRoutes.js';
import { registerSetupRoutes } from './setupRoutes.js';
import { registerStageRoutes } from './stageRoutes.js';
import { registerUsageRoutes } from './usageRoutes.js';

export function registerCliRoutes(app: Express, context: CliRoutesContext): void {
  registerStageRoutes(app, context);
  registerSetupRoutes(app, context);
  registerUsageRoutes(app, context);
  registerPreviewRoutes(app, context);
}
