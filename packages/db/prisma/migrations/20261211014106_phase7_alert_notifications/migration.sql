-- CreateEnum
CREATE TYPE "AlertChannel" AS ENUM ('EMAIL', 'WEBHOOK');

-- AlterTable
ALTER TABLE "clinic" ADD COLUMN     "alert_emails" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "alert_webhook_url_enc" TEXT;

-- CreateTable
CREATE TABLE "alert_notification" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "alert_id" UUID,
    "channel" "AlertChannel" NOT NULL,
    "target" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "MessageStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "alert_notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "alert_notification_status_next_attempt_at_idx" ON "alert_notification"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "alert_notification_clinic_id_created_at_idx" ON "alert_notification"("clinic_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "alert_notification" ADD CONSTRAINT "alert_notification_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_notification" ADD CONSTRAINT "alert_notification_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "security_alert"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ════════════════════════════════════════════════════════════════════
-- 告警通知：依診所隔離
-- ════════════════════════════════════════════════════════════════════
ALTER TABLE "alert_notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "alert_notification" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "alert_notification"
  USING (clinic_id = app_current_clinic_id())
  WITH CHECK (clinic_id = app_current_clinic_id());
