import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const candidateWorkspaceProjects = [
  'packages/contracts',
  'packages/db-client',
  'services/auth-customer',
  'services/cart-outfit',
  'services/inventory',
  'services/order-rma',
  'services/payment-promo',
  'services/notify-review',
  'services/catalog-lookbook',
  'services/media-pipeline',
  'apps/bff',
  'apps/mcp-copilot',
  'packages/ai-harness',
  'packages/observability',
];

export const workspaceProjects: string[] = candidateWorkspaceProjects.filter(
  (project) => fs.existsSync(path.resolve(rootDir, project, 'package.json')),
);

export default workspaceProjects;
