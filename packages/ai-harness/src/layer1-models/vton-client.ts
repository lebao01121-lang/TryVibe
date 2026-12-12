import { createHash } from 'node:crypto';
import { CircuitBreaker, type CircuitState } from './circuit-breaker';

export type VtonProvider = 'mock' | 'self_hosted' | 'fal';

export const DEFAULT_VTON_TIMEOUT_MS = 45_000;
export const DEFAULT_VTON_PURGE_MINUTES = 15;
export const DEFAULT_VTON_ENGINE_STRATEGY = 'self_hosted' as const;

export interface VtonClientOptions {
  provider?: VtonProvider;
  engineStrategy?: 'self_hosted' | 'auto' | 'cloud_only';
  /** Fail-closed Local AI 0đ default: paid cloud API calls require explicit opt-in (`true`). */
  allowPaidCloudFallback?: boolean;
  falApiKey?: string;
  falEndpoint?: string;
  timeoutMs?: number;
  circuitBreaker?: CircuitBreaker;
}

export interface VtonTryOnRequest {
  personImageUrl: string;
  garmentImageUrl: string;
  garmentCategory: 'upper_body' | 'lower_body' | 'dresses' | 'outerwear';
  correlationId: string;
}

export interface VtonTryOnResult {
  jobId: string;
  provider: VtonProvider;
  status: 'COMPLETED' | 'FALLBACK_MOCK';
  outputImageUrl: string;
  aspectRatio: '3:4';
  resolution: '768x1024';
  purgeAfterMinutes: number;
  latencyMs: number;
  costUsd: number;
  estimatedCostUsd: number;
  circuitState: CircuitState;
}

export class VTONProviderClient {
  private readonly provider: VtonProvider;
  private readonly engineStrategy: 'self_hosted' | 'auto' | 'cloud_only';
  private readonly allowPaidCloudFallback: boolean;
  private readonly falApiKey: string;
  private readonly falEndpoint: string;
  private readonly timeoutMs: number;
  private readonly circuitBreaker: CircuitBreaker;

  constructor(options: VtonClientOptions = {}) {
    const rawStrategy = (
      options.engineStrategy ??
      process.env.TRYON_ENGINE_STRATEGY ??
      DEFAULT_VTON_ENGINE_STRATEGY
    )
      .trim()
      .toLowerCase();
    this.engineStrategy =
      rawStrategy === 'cloud_only' || rawStrategy === 'auto'
        ? rawStrategy
        : 'self_hosted';
    this.allowPaidCloudFallback = options.allowPaidCloudFallback === true;

    const envProvider = (process.env.VTON_PROVIDER ?? 'mock').trim().toLowerCase();
    const requestedProvider: VtonProvider =
      options.provider ??
      (envProvider === 'fal'
        ? 'fal'
        : envProvider === 'self_hosted'
          ? 'self_hosted'
          : 'mock');

    // Fail-closed Local AI 0đ enforcement: block paid cloud provider unless explicitly opted in
    // AND engineStrategy is not locked to `self_hosted`.
    if (
      requestedProvider === 'fal' &&
      (!this.allowPaidCloudFallback || this.engineStrategy === 'self_hosted')
    ) {
      this.provider = 'mock';
    } else {
      this.provider = requestedProvider;
    }

    this.falApiKey = (options.falApiKey ?? process.env.FAL_KEY ?? '').trim();
    this.falEndpoint =
      options.falEndpoint ?? 'https://queue.fal.run/fal-ai/idm-vton';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VTON_TIMEOUT_MS;
    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        name: 'vton-provider-client',
        failureThreshold: 3,
        cooldownMs: 45_000,
      });
  }

  public getProvider(): VtonProvider {
    return this.provider;
  }

  public getEngineStrategy(): 'self_hosted' | 'auto' | 'cloud_only' {
    return this.engineStrategy;
  }

  public isPaidCloudFallbackAllowed(): boolean {
    return this.allowPaidCloudFallback && this.engineStrategy !== 'self_hosted';
  }

  public getTimeoutMs(): number {
    return this.timeoutMs;
  }

  public getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  private buildMockResult(
    request: VtonTryOnRequest,
    startedAt: number,
    status: 'COMPLETED' | 'FALLBACK_MOCK',
  ): VtonTryOnResult {
    const digest = createHash('sha256')
      .update(
        `${request.personImageUrl}|${request.garmentImageUrl}|${request.garmentCategory}`,
      )
      .digest('hex')
      .slice(0, 12);

    return {
      jobId: `vton_mock_${digest}`,
      provider: this.provider === 'self_hosted' ? 'self_hosted' : 'mock',
      status,
      outputImageUrl: `minio://atelier-private-tryon/results/${digest}.webp`,
      aspectRatio: '3:4',
      resolution: '768x1024',
      purgeAfterMinutes: DEFAULT_VTON_PURGE_MINUTES,
      latencyMs: Date.now() - startedAt,
      costUsd: 0,
      estimatedCostUsd: 0,
      circuitState: this.circuitBreaker.getState(),
    };
  }

  public async runTryOn(request: VtonTryOnRequest): Promise<VtonTryOnResult> {
    const startedAt = Date.now();

    if (
      this.provider !== 'fal' ||
      !this.isPaidCloudFallbackAllowed() ||
      this.falApiKey.length === 0
    ) {
      return this.buildMockResult(
        request,
        startedAt,
        this.provider === 'fal' ? 'FALLBACK_MOCK' : 'COMPLETED',
      );
    }

    return this.circuitBreaker.execute(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await fetch(this.falEndpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Key ${this.falApiKey}`,
            'X-Correlation-Id': request.correlationId,
          },
          body: JSON.stringify({
            human_image_url: request.personImageUrl,
            garment_image_url: request.garmentImageUrl,
            category: request.garmentCategory,
          }),
        });

        if (!response.ok) {
          throw new Error(
            `FAL VTON provider responded with HTTP ${response.status}`,
          );
        }

        const data = (await response.json()) as {
          request_id?: string;
          image?: { url?: string };
        };

        return {
          jobId: data.request_id ?? `vton_fal_${Date.now()}`,
          provider: 'fal',
          status: 'COMPLETED',
          outputImageUrl:
            data.image?.url ??
            `minio://atelier-private-tryon/results/${request.correlationId}.webp`,
          aspectRatio: '3:4',
          resolution: '768x1024',
          purgeAfterMinutes: DEFAULT_VTON_PURGE_MINUTES,
          latencyMs: Date.now() - startedAt,
          costUsd: 0.04,
          estimatedCostUsd: 0.04,
          circuitState: this.circuitBreaker.getState(),
        };
      } finally {
        clearTimeout(timer);
      }
    });
  }
}
