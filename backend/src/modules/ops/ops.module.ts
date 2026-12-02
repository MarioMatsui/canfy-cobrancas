import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { OpsAlertsService } from './ops-alerts.service';
import { HealthReadyController, OpsController } from './ops.controller';

@Module({
  imports: [WebhooksModule, SyncModule],
  controllers: [HealthReadyController, OpsController],
  providers: [OpsAlertsService],
})
export class OpsModule {}
