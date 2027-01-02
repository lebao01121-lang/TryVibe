import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const candidateWorkspaceProjects = [
  'packages/contracts',
  'packages/db-client',
  'packages/api-sdk',
  'services/auth-customer',
  'services/catalog-lookbook',
  'services/media-pipeline',
  'services/inventory',
  'services/cart-outfit',
  'services/order-rma',
  'services/payment-promo',
  'services/notify-review',
  'apps/bff',
  'apps/mcp-copilot',
  'apps/mobile-capacitor',
  'packages/ai-harness',
  'packages/observability',
];

export const workspaceProjects: string[] = candidateWorkspaceProjects.filter(
  (project) => fs.existsSync(path.resolve(rootDir, project, 'package.json')),
);

export default workspaceProjects;
