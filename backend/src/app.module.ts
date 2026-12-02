import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bull';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { PrismaModule } from './common/prisma/prisma.module';
import { AsaasModule } from './asaas/asaas.module';
import { AuthModule } from './modules/auth/auth.module';
import { SubaccountsModule } from './modules/subaccounts/subaccounts.module';
import { ProductsModule } from './modules/products/products.module';
import { ChargesModule } from './modules/charges/charges.module';
import { SplitsModule } from './modules/splits/splits.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { SyncModule } from './modules/sync/sync.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { SettingsModule } from './modules/settings/settings.module';
import { UsersModule } from './modules/users/users.module';
import { PublicCheckoutModule } from './modules/public-checkout/public-checkout.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { HealthController } from './health.controller';
import { DoctorsModule } from './modules/doctors/doctors.module';
import { OpsModule } from './modules/ops/ops.module';

@Module({
  controllers: [HealthController],
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([{
      ttl: 60000,
      limit: 30,
    }]),
    BullModule.forRoot({
      redis: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
      },
    }),
    PrismaModule,
    AsaasModule,
    AuthModule,
    SubaccountsModule,
    ProductsModule,
    ChargesModule,
    SplitsModule,
    SettingsModule,
    UsersModule,
    PublicCheckoutModule,
    IntegrationsModule,
    DoctorsModule,
    WebhooksModule,
    SyncModule,
    DashboardModule,
    OpsModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
