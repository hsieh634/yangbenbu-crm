-- CreateEnum
CREATE TYPE "InviteStatus" AS ENUM ('PENDING', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('APPOINTMENT_REMINDER', 'QUESTIONNAIRE_INVITE', 'PACKAGE_REMINDER', 'DISPENSE_REMINDER', 'CARE_MESSAGE', 'WELCOME');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('QUEUED', 'SENT', 'SIMULATED', 'FAILED', 'SKIPPED');

-- AlterTable
ALTER TABLE "audit_log" ADD COLUMN     "actor_patient_id" UUID;

-- AlterTable
ALTER TABLE "clinic" ADD COLUMN     "liff_id" TEXT,
ADD COLUMN     "line_access_token_enc" TEXT,
ADD COLUMN     "line_channel_secret_enc" TEXT,
ADD COLUMN     "line_login_channel_id" TEXT;

-- CreateTable
CREATE TABLE "line_binding" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "line_user_id" TEXT NOT NULL,
    "patient_id" UUID NOT NULL,
    "display_name" TEXT,
    "consent_at" TIMESTAMP(3) NOT NULL,
    "bound_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unbound_at" TIMESTAMP(3),
    "blocked_at" TIMESTAMP(3),

    CONSTRAINT "line_binding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_session" (
    "id" TEXT NOT NULL,
    "clinic_id" UUID NOT NULL,
    "line_user_id" TEXT NOT NULL,
    "display_name" TEXT,
    "patient_id" UUID,
    "failed_bind_count" INTEGER NOT NULL DEFAULT 0,
    "bind_locked_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "patient_session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "questionnaire_invite" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "status" "InviteStatus" NOT NULL DEFAULT 'PENDING',
    "draft_enc" TEXT,
    "response_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "questionnaire_invite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbound_message" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "line_user_id" TEXT NOT NULL,
    "kind" "MessageKind" NOT NULL,
    "body_enc" TEXT NOT NULL,
    "link_path" TEXT,
    "status" "MessageStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "dedupe_key" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "outbound_message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "line_binding_clinic_id_line_user_id_idx" ON "line_binding"("clinic_id", "line_user_id");

-- CreateIndex
CREATE INDEX "line_binding_clinic_id_patient_id_idx" ON "line_binding"("clinic_id", "patient_id");

-- CreateIndex
CREATE INDEX "patient_session_clinic_id_line_user_id_idx" ON "patient_session"("clinic_id", "line_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "questionnaire_invite_response_id_key" ON "questionnaire_invite"("response_id");

-- CreateIndex
CREATE INDEX "questionnaire_invite_clinic_id_patient_id_status_idx" ON "questionnaire_invite"("clinic_id", "patient_id", "status");

-- CreateIndex
CREATE INDEX "outbound_message_status_next_attempt_at_idx" ON "outbound_message"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "outbound_message_clinic_id_patient_id_created_at_idx" ON "outbound_message"("clinic_id", "patient_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "outbound_message_clinic_id_dedupe_key_key" ON "outbound_message"("clinic_id", "dedupe_key");

-- AddForeignKey
ALTER TABLE "line_binding" ADD CONSTRAINT "line_binding_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questionnaire_invite" ADD CONSTRAINT "questionnaire_invite_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ════════════════════════════════════════════════════════════════════
-- Row-Level Security
-- patient_session 與員工 session 相同，不套用 RLS（以 cookie 查詢時還不知道是哪家診所）；
-- 服務層取得 session 後，所有病患資料查詢都在該診所的租戶交易內，且一律以 session 的 patient_id 過濾。
-- ════════════════════════════════════════════════════════════════════
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['line_binding', 'questionnaire_invite', 'outbound_message'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (clinic_id = app_current_clinic_id()) WITH CHECK (clinic_id = app_current_clinic_id())',
      t);
  END LOOP;
END $$;

CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "line_binding"         FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "questionnaire_invite" FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_template BEFORE INSERT OR UPDATE ON "questionnaire_invite" FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('template_id', 'questionnaire_template');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "outbound_message"     FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');

-- 同一個 LINE 帳號、同一位病患，同時只能有一筆有效綁定
CREATE UNIQUE INDEX line_binding_active_line_user ON "line_binding" (clinic_id, line_user_id) WHERE unbound_at IS NULL;
CREATE UNIQUE INDEX line_binding_active_patient ON "line_binding" (clinic_id, patient_id) WHERE unbound_at IS NULL;

-- 同一份問卷同時只會有一筆待填邀請
CREATE UNIQUE INDEX questionnaire_invite_pending ON "questionnaire_invite" (patient_id, template_id) WHERE status = 'PENDING';
