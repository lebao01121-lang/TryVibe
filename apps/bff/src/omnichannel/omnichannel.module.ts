import { Module } from '@nestjs/common';
import { DamageProofOrchestratorService } from './damage-proof-orchestrator.service';
import { InboundCoalescerService } from './inbound-coalescer.service';
import { LivePlatformConnectorsService } from './live-platform-connectors.service';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';
import { OmnichannelOAuthAndOrderSyncService } from './omnichannel-oauth-order-sync.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import {
  AdminOmnichannelController,
  OmnichannelOAuthCallbackController,
  OmnichannelWebhooksController,
} from './omnichannel-webhooks.controller';
import { OutboundDeliveryStoreService } from './outbound-delivery-store.service';
import { OutboundDeliveryService } from './outbound-delivery.service';
import { WebhookGuardService } from './webhook-guard.service';

@Module({
  controllers: [
    OmnichannelWebhooksController,
    AdminOmnichannelController,
    OmnichannelOAuthCallbackController,
  ],
  providers: [
    OmnichannelSignatureService,
    OmnichannelMediaIngestorService,
    DamageProofOrchestratorService,
    OmnichannelTrafficFunnelService,
    LivePlatformConnectorsService,
    OmnichannelOAuthAndOrderSyncService,
    OutboundDeliveryStoreService,
    OutboundDeliveryService,
    WebhookGuardService,
    InboundCoalescerService,
  ],
  exports: [
    OmnichannelSignatureService,
    OmnichannelMediaIngestorService,
    DamageProofOrchestratorService,
    OmnichannelTrafficFunnelService,
    LivePlatformConnectorsService,
    OmnichannelOAuthAndOrderSyncService,
    OutboundDeliveryStoreService,
    OutboundDeliveryService,
    WebhookGuardService,
    InboundCoalescerService,
  ],
})
export class OmnichannelModule {}
