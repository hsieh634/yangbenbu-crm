-- Phase 8：FHIR 寫入 API（HIS 回寫）
-- 新增觀察值來源 HIS；HIS 的 FHIR identifier 用於冪等（同一筆量測不會重複寫入）
ALTER TYPE "ObservationSource" ADD VALUE 'HIS';

ALTER TABLE "observation" ADD COLUMN "his_identifier" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "observation_clinic_id_his_identifier_key" ON "observation"("clinic_id", "his_identifier");
