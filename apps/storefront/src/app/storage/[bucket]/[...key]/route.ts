import { createStorageProxyHandlers } from '@atelier/contracts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handlers = createStorageProxyHandlers();

export const GET = handlers.GET;
export const HEAD = handlers.HEAD;
