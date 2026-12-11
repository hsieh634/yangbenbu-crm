-- CreateEnum
CREATE TYPE "SmartTokenKind" AS ENUM ('CODE', 'ACCESS', 'REFRESH');

-- CreateTable
CREATE TABLE "smart_app" (
    "id" UUID NOT NULL,
    "clinic_id" UUID NOT NULL,
    "client_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "redirect_uris" TEXT[] NOT NULL,
    "confidential" BOOLEAN NOT NULL DEFAULT false,
    "secret_hash" TEXT,
    "scopes" TEXT[] NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "smart_app_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "smart_grant" (
    "id" UUID NOT NULL,
    "clinic_id" UUID NOT NULL,
    "app_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "scopes" TEXT[] NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "smart_grant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "smart_token" (
    "token_hash" TEXT NOT NULL,
    "kind" "SmartTokenKind" NOT NULL,
    "grant_id" UUID NOT NULL,
    "scopes" TEXT[] NOT NULL,
    "redirect_uri" TEXT,
    "code_challenge" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "smart_token_pkey" PRIMARY KEY ("token_hash")
);

-- CreateIndex
CREATE UNIQUE INDEX "smart_app_client_id_key" ON "smart_app"("client_id");

-- CreateIndex
CREATE INDEX "smart_app_clinic_id_idx" ON "smart_app"("clinic_id");

-- CreateIndex
CREATE UNIQUE INDEX "smart_app_clinic_id_id_key" ON "smart_app"("clinic_id", "id");

-- CreateIndex
CREATE INDEX "smart_grant_patient_id_idx" ON "smart_grant"("patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "smart_grant_app_id_patient_id_key" ON "smart_grant"("app_id", "patient_id");

-- CreateIndex
CREATE INDEX "smart_token_grant_id_idx" ON "smart_token"("grant_id");

-- AddForeignKey
ALTER TABLE "smart_app" ADD CONSTRAINT "smart_app_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "smart_app" ADD CONSTRAINT "smart_app_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "smart_grant" ADD CONSTRAINT "smart_grant_clinic_id_app_id_fkey" FOREIGN KEY ("clinic_id", "app_id") REFERENCES "smart_app"("clinic_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "smart_grant" ADD CONSTRAINT "smart_grant_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "smart_token" ADD CONSTRAINT "smart_token_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "smart_grant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- SMART App、授權與 token 與 api_key 相同：認證時在診所範圍外以 client_id／token 雜湊查詢，不套用 RLS，查詢一律帶 clinic_id。
-- 授權以 (clinic_id, app_id) 參照 App，資料庫層確保授權與 App 屬於同一家診所。
