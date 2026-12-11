-- AlterTable（既有金鑰都是 FHIR 唯讀）
ALTER TABLE "api_key" ADD COLUMN     "scopes" TEXT[] NOT NULL DEFAULT ARRAY['fhir:read']::TEXT[];
