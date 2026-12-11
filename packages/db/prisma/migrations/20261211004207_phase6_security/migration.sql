-- CreateEnum
CREATE TYPE "SecurityAlertKind" AS ENUM ('BULK_PATIENT_ACCESS', 'AFTER_HOURS_ACCESS', 'REPEATED_DENIED', 'ACCOUNT_LOCKED');

-- CreateEnum
CREATE TYPE "SecurityAlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED');

-- AlterTable
ALTER TABLE "api_key" ADD COLUMN     "allowed_ips" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "security_alert" (
    "id" UUID NOT NULL,
    "clinic_id" UUID NOT NULL,
    "kind" "SecurityAlertKind" NOT NULL,
    "actor_staff_id" UUID NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "window_end" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "details" JSONB,
    "status" "SecurityAlertStatus" NOT NULL DEFAULT 'OPEN',
    "acknowledged_by_id" UUID,
    "acknowledged_at" TIMESTAMP(3),
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_alert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "security_alert_clinic_id_status_created_at_idx" ON "security_alert"("clinic_id", "status", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "security_alert_clinic_id_kind_actor_staff_id_window_start_key" ON "security_alert"("clinic_id", "kind", "actor_staff_id", "window_start");

-- AddForeignKey
ALTER TABLE "security_alert" ADD CONSTRAINT "security_alert_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alert" ADD CONSTRAINT "security_alert_actor_staff_id_fkey" FOREIGN KEY ("actor_staff_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alert" ADD CONSTRAINT "security_alert_acknowledged_by_id_fkey" FOREIGN KEY ("acknowledged_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ════════════════════════════════════════════════════════════════════
-- 異常存取告警：依診所隔離
-- ════════════════════════════════════════════════════════════════════
ALTER TABLE "security_alert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "security_alert" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "security_alert"
  USING (clinic_id = app_current_clinic_id())
  WITH CHECK (clinic_id = app_current_clinic_id());
