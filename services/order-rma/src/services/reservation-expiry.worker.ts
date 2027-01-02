import {
  Inject,
  Injectable,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { createLogger } from '@atelier/observability';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';
import {
  InStoreReservationService,
  type ReleaseExpiredReservationsResult,
} from './in-store-reservation.service';

export const DEFAULT_RESERVATION_EXPIRY_SWEEP_INTERVAL_MS = 60_000 as const;

function resolveSweepIntervalMs(): number {
  const raw = process.env.IN_STORE_RESERVATION_SWEEP_INTERVAL_MS?.trim();
  if (!raw) {
    return DEFAULT_RESERVATION_EXPIRY_SWEEP_INTERVAL_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return DEFAULT_RESERVATION_EXPIRY_SWEEP_INTERVAL_MS;
  }
  return parsed;
}

@Injectable()
export class ReservationExpiryWorker
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = createLogger(`${SERVICE_NAME}:reservation-expiry-worker`);
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly db: OrderDbService,
    private readonly reservationService: InStoreReservationService,
  ) {}

  private isDisabledInCurrentEnv(): boolean {
    return (
      this.config.nodeEnv.trim().toLowerCase() === 'test' ||
      process.env.NODE_ENV?.trim().toLowerCase() === 'test' ||
      process.env.VITEST?.trim().toLowerCase() === 'true'
    );
  }

  onModuleInit(): void {
    if (this.isDisabledInCurrentEnv()) {
      return;
    }
    this.start();
  }

  onApplicationShutdown(): void {
    this.stop();
  }

  onModuleDestroy(): void {
    this.stop();
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(intervalMs: number = resolveSweepIntervalMs()): void {
    if (this.timer) {
      return;
    }
    const effectiveIntervalMs = Math.max(1_000, Math.trunc(intervalMs));
    this.timer = setInterval(() => {
      void this.runSweepTick().catch((error: unknown) => {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Scheduled in-store reservation expiry sweep failed',
        );
      });
    }, effectiveIntervalMs);
    this.timer.unref?.();

    this.logger.info(
      { intervalMs: effectiveIntervalMs },
      'In-store reservation expiry worker started',
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runSweepTick(now?: Date): Promise<ReleaseExpiredReservationsResult | null> {
    if (this.sweeping || !this.db.isReady()) {
      return null;
    }
    this.sweeping = true;
    try {
      const result = await this.reservationService.releaseExpiredReservations(now);
      if (result.expiredCount > 0 || result.failedOrderCodes.length > 0) {
        this.logger.info(
          {
            expiredCount: result.expiredCount,
            expiredOrderCodes: result.expiredOrderCodes,
            newlyBlockedCount: result.newlyBlockedPhoneHashes.length,
            failedCount: result.failedOrderCodes.length,
          },
          'In-store reservation expiry sweep completed',
        );
      }
      return result;
    } finally {
      this.sweeping = false;
    }
  }
}
