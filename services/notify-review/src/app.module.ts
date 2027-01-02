import { Module } from '@nestjs/common';
import { loadNotifyReviewConfig, NOTIFY_CONFIG_TOKEN } from './config/env';
import { NotifyDbService } from './db/notify-db.service';
import { InternalMarketingController, MarketingController } from './marketing/marketing.controller';
import { MarketingPolicyGuard } from './marketing/marketing-policy.guard';
import { RemarketingAutomationService } from './marketing/remarketing-automation.service';
import { InternalEventsOutboxController } from './messaging/internal-events-outbox.controller';
import { NotifyMessagingLifecycleService } from './messaging/notify-messaging.service';
import { ReviewEventPublisherService } from './messaging/review-event-publisher.service';
import { InternalNotifyController } from './notifications/internal-notify.controller';
import { NotificationService } from './notifications/notification.service';
import { NotifyDlqService } from './notifications/notify-dlq.service';
import { OmnichannelOrderCardController } from './notifications/omnichannel-order-card.controller';
import { OmnichannelOrderCardDispatcher } from './notifications/omnichannel-order-card.dispatcher';
import { RuntimeNotifyConfigSyncService } from './notifications/runtime-notify-config-sync.service';
import { RuntimeNotifyConfigController } from './notifications/runtime-notify-config.controller';
import { ZaloZnsClient } from './notifications/zalo-zns.client';
import { ReviewsController } from './reviews/reviews.controller';
import { ReviewsService } from './reviews/reviews.service';
import { SentimentService } from './reviews/sentiment.service';
import { NotifyReviewController } from './service.controller';

@Module({
  controllers: [
    NotifyReviewController,
    ReviewsController,
    InternalNotifyController,
    InternalEventsOutboxController,
    OmnichannelOrderCardController,
    RuntimeNotifyConfigController,
    InternalMarketingController,
    MarketingController,
  ],
  providers: [
    {
      provide: NOTIFY_CONFIG_TOKEN,
      useFactory: () => loadNotifyReviewConfig(),
    },
    NotifyDbService,
    ZaloZnsClient,
    NotifyDlqService,
    NotificationService,
    OmnichannelOrderCardDispatcher,
    RuntimeNotifyConfigSyncService,
    MarketingPolicyGuard,
    RemarketingAutomationService,
    NotifyMessagingLifecycleService,
    ReviewEventPublisherService,
    SentimentService,
    ReviewsService,
  ],
})
export class AppModule {}
