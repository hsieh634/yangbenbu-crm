-- CreateEnum
CREATE TYPE "BulkExportStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "bulk_export_job" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "status" "BulkExportStatus" NOT NULL DEFAULT 'QUEUED',
    "requested_by_id" UUID NOT NULL,
    "api_key_id" UUID,
    "api_key_name" TEXT,
    "role" "Role" NOT NULL,
    "permissions" TEXT[] NOT NULL,
    "types" TEXT[] NOT NULL,
    "since" TIMESTAMP(3),
    "request_url" TEXT NOT NULL,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bulk_export_job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_export_file" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "content_enc" TEXT NOT NULL,

    CONSTRAINT "bulk_export_file_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bulk_export_job_clinic_id_requested_by_id_created_at_idx" ON "bulk_export_job"("clinic_id", "requested_by_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "bulk_export_job_status_idx" ON "bulk_export_job"("status");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_export_file_job_id_type_key" ON "bulk_export_file"("job_id", "type");

-- AddForeignKey
ALTER TABLE "bulk_export_job" ADD CONSTRAINT "bulk_export_job_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_export_file" ADD CONSTRAINT "bulk_export_file_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "bulk_export_job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ════════════════════════════════════════════════════════════════════
-- Bulk Data 匯出：依診所隔離
-- ════════════════════════════════════════════════════════════════════
ALTER TABLE "bulk_export_job" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulk_export_job" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "bulk_export_job"
  USING (clinic_id = app_current_clinic_id())
  WITH CHECK (clinic_id = app_current_clinic_id());

ALTER TABLE "bulk_export_file" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulk_export_file" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "bulk_export_file"
  USING (clinic_id = app_current_clinic_id())
  WITH CHECK (clinic_id = app_current_clinic_id());
