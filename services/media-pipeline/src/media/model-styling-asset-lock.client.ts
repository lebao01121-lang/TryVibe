import { Inject, Injectable } from '@nestjs/common';
import { asRecord, asStr } from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import { callInternalAssetLock } from './internal-asset-lock';

export interface ModelStylingMediaLockReference {
  entityType: string;
  entityId: string;
  labelVi: string;
  field: string;
}

export interface ModelStylingMediaLockCheckInput {
  assetId: string;
  publicUrl?: string | null;
  objectKey?: string | null;
  correlationId?: string;
}

export interface ModelStylingMediaLockResult {
  assetId: string;
  locked: boolean;
  references: ModelStylingMediaLockReference[];
}

const CHECK_MEDIA_LOCK_TIMEOUT_MS = 3500;

@Injectable()
export class ModelStylingAssetLockClient {
  private readonly logger = createLogger(SERVICE_NAME);

  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
  ) {}

  async checkAssetLock(
    input: ModelStylingMediaLockCheckInput,
  ): Promise<ModelStylingMediaLockResult> {
    const payload = await callInternalAssetLock({
      baseUrl: this.config.infra.catalogLookbookServiceUrl,
      path: '/internal/model-styling/check-media-lock',
      method: 'POST',
      body: {
        assetId: input.assetId,
        publicUrl: input.publicUrl ?? null,
        objectKey: input.objectKey ?? null,
      },
      secret: this.config.internalServiceSecret,
      correlationId: input.correlationId,
      timeoutMs: CHECK_MEDIA_LOCK_TIMEOUT_MS,
      assetId: input.assetId,
      label: 'catalog-lookbook model-styling check-media-lock',
      logger: this.logger,
    });
    if (!payload) {
      return { assetId: input.assetId, locked: false, references: [] };
    }

    const references: ModelStylingMediaLockReference[] = [];
    for (const item of Array.isArray(payload.references) ? payload.references : []) {
      const r = asRecord(item);
      if (!r) continue;
      const entityId = asStr(r.entityId) || asStr(r.id);
      if (!entityId) continue;
      references.push({
        entityType: asStr(r.entityType, 'UNKNOWN'),
        entityId,
        labelVi: asStr(r.labelVi) || asStr(r.label, entityId),
        field: asStr(r.field),
      });
    }

    return {
      assetId: input.assetId,
      locked: payload.locked === true || references.length > 0,
      references,
    };
  }
}
