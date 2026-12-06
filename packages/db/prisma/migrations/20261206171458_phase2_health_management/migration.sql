-- CreateEnum
CREATE TYPE "ResponseSource" AS ENUM ('CLINIC_TABLET', 'STAFF', 'LINE');

-- CreateEnum
CREATE TYPE "ObservationType" AS ENUM ('WEIGHT', 'BODY_FAT', 'WAIST', 'BLOOD_PRESSURE', 'HEART_RATE', 'SLEEP_HOURS', 'BLOOD_GLUCOSE');

-- CreateEnum
CREATE TYPE "ObservationSource" AS ENUM ('CLINIC', 'PATIENT');

-- CreateEnum
CREATE TYPE "CarePlanStatus" AS ENUM ('DRAFT', 'ACTIVE', 'COMPLETED', 'REVOKED');

-- CreateEnum
CREATE TYPE "FollowUpStatus" AS ENUM ('OPEN', 'DONE', 'SKIPPED');

-- CreateEnum
CREATE TYPE "FollowUpSource" AS ENUM ('CARE_PLAN', 'VISIT', 'PACKAGE', 'MANUAL');

-- CreateEnum
CREATE TYPE "FollowUpChannel" AS ENUM ('PHONE', 'LINE', 'IN_PERSON');

-- CreateEnum
CREATE TYPE "ContactOutcome" AS ENUM ('REACHED', 'NO_ANSWER', 'LEFT_MESSAGE');

-- CreateTable
CREATE TABLE "questionnaire_template" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "definition" JSONB NOT NULL,
    "is_built_in" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "questionnaire_template_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "questionnaire_response" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "template_version" INTEGER NOT NULL,
    "definition_snapshot" JSONB NOT NULL,
    "answers_enc" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "summary" TEXT,
    "source" "ResponseSource" NOT NULL,
    "visit_id" UUID,
    "filled_by_id" UUID,
    "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "questionnaire_response_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "observation" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "type" "ObservationType" NOT NULL,
    "value" DECIMAL(7,2) NOT NULL,
    "value2" DECIMAL(7,2),
    "observed_at" TIMESTAMP(3) NOT NULL,
    "source" "ObservationSource" NOT NULL DEFAULT 'CLINIC',
    "note" TEXT,
    "recorded_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "observation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_plan_template" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "duration_weeks" INTEGER NOT NULL,
    "description" TEXT,
    "content" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "care_plan_template_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_plan" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "template_id" UUID,
    "title" TEXT NOT NULL,
    "status" "CarePlanStatus" NOT NULL DEFAULT 'DRAFT',
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "content_enc" TEXT NOT NULL,
    "after_visit_days" INTEGER,
    "assignee_id" UUID,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "activated_at" TIMESTAMP(3),
    "closed_at" TIMESTAMP(3),
    "close_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "care_plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "follow_up_task" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "care_plan_id" UUID,
    "visit_id" UUID,
    "package_id" UUID,
    "title" TEXT NOT NULL,
    "due_date" DATE NOT NULL,
    "status" "FollowUpStatus" NOT NULL DEFAULT 'OPEN',
    "channel" "FollowUpChannel" NOT NULL DEFAULT 'PHONE',
    "source" "FollowUpSource" NOT NULL,
    "assignee_id" UUID,
    "created_by_id" UUID,
    "completed_at" TIMESTAMP(3),
    "completed_by_id" UUID,
    "skip_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "follow_up_task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_contact" (
    "clinic_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid,
    "id" UUID NOT NULL,
    "task_id" UUID,
    "patient_id" UUID NOT NULL,
    "channel" "FollowUpChannel" NOT NULL,
    "outcome" "ContactOutcome" NOT NULL,
    "note_enc" TEXT,
    "staff_id" UUID,
    "contacted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "care_contact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "questionnaire_template_clinic_id_code_key" ON "questionnaire_template"("clinic_id", "code");

-- CreateIndex
CREATE INDEX "questionnaire_response_clinic_id_patient_id_submitted_at_idx" ON "questionnaire_response"("clinic_id", "patient_id", "submitted_at" DESC);

-- CreateIndex
CREATE INDEX "observation_clinic_id_patient_id_type_observed_at_idx" ON "observation"("clinic_id", "patient_id", "type", "observed_at");

-- CreateIndex
CREATE UNIQUE INDEX "care_plan_template_clinic_id_name_key" ON "care_plan_template"("clinic_id", "name");

-- CreateIndex
CREATE INDEX "care_plan_clinic_id_patient_id_idx" ON "care_plan"("clinic_id", "patient_id");

-- CreateIndex
CREATE INDEX "care_plan_clinic_id_status_idx" ON "care_plan"("clinic_id", "status");

-- CreateIndex
CREATE INDEX "follow_up_task_clinic_id_status_due_date_idx" ON "follow_up_task"("clinic_id", "status", "due_date");

-- CreateIndex
CREATE INDEX "follow_up_task_clinic_id_assignee_id_status_due_date_idx" ON "follow_up_task"("clinic_id", "assignee_id", "status", "due_date");

-- CreateIndex
CREATE INDEX "follow_up_task_clinic_id_patient_id_idx" ON "follow_up_task"("clinic_id", "patient_id");

-- CreateIndex
CREATE INDEX "care_contact_clinic_id_patient_id_contacted_at_idx" ON "care_contact"("clinic_id", "patient_id", "contacted_at" DESC);

-- AddForeignKey
ALTER TABLE "questionnaire_response" ADD CONSTRAINT "questionnaire_response_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questionnaire_response" ADD CONSTRAINT "questionnaire_response_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "questionnaire_template"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "observation" ADD CONSTRAINT "observation_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plan" ADD CONSTRAINT "care_plan_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_up_task" ADD CONSTRAINT "follow_up_task_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "follow_up_task" ADD CONSTRAINT "follow_up_task_care_plan_id_fkey" FOREIGN KEY ("care_plan_id") REFERENCES "care_plan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_contact" ADD CONSTRAINT "care_contact_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "follow_up_task"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ════════════════════════════════════════════════════════════════════
-- Row-Level Security（與 Phase 0／1 相同）
-- ════════════════════════════════════════════════════════════════════
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'questionnaire_template', 'questionnaire_response', 'observation',
    'care_plan_template', 'care_plan', 'follow_up_task', 'care_contact'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (clinic_id = app_current_clinic_id()) WITH CHECK (clinic_id = app_current_clinic_id())',
      t);
  END LOOP;
END $$;

-- ════════════════════════════════════════════════════════════════════
-- 跨診所參照檢查（assert_same_clinic 定義於 Phase 1 migration）
-- ════════════════════════════════════════════════════════════════════
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "questionnaire_response" FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_template BEFORE INSERT OR UPDATE ON "questionnaire_response" FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('template_id', 'questionnaire_template');
CREATE TRIGGER same_clinic_visit    BEFORE INSERT OR UPDATE ON "questionnaire_response" FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('visit_id', 'visit');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "observation"            FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "care_plan"              FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_template BEFORE INSERT OR UPDATE ON "care_plan"              FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('template_id', 'care_plan_template');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "follow_up_task"         FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');
CREATE TRIGGER same_clinic_plan     BEFORE INSERT OR UPDATE ON "follow_up_task"         FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('care_plan_id', 'care_plan');
CREATE TRIGGER same_clinic_visit    BEFORE INSERT OR UPDATE ON "follow_up_task"         FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('visit_id', 'visit');
CREATE TRIGGER same_clinic_package  BEFORE INSERT OR UPDATE ON "follow_up_task"         FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('package_id', 'patient_package');
CREATE TRIGGER same_clinic_task     BEFORE INSERT OR UPDATE ON "care_contact"           FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('task_id', 'follow_up_task');
CREATE TRIGGER same_clinic_patient  BEFORE INSERT OR UPDATE ON "care_contact"           FOR EACH ROW EXECUTE FUNCTION assert_same_clinic('patient_id', 'patient');

-- 問卷作答與關懷紀錄是醫療紀錄，只能新增（更正以新的一筆處理）
CREATE TRIGGER questionnaire_response_append_only BEFORE UPDATE OR DELETE ON "questionnaire_response"
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER care_contact_append_only BEFORE UPDATE OR DELETE ON "care_contact"
  FOR EACH ROW EXECUTE FUNCTION append_only();

-- 同一個療程只會有一筆待處理的到期提醒（Worker 每天執行也不會重複建立）
CREATE UNIQUE INDEX follow_up_task_open_package_reminder
  ON "follow_up_task" (package_id) WHERE status = 'OPEN' AND source = 'PACKAGE';

ALTER TABLE "observation" ADD CONSTRAINT observation_bp_check
  CHECK ((type = 'BLOOD_PRESSURE') = (value2 IS NOT NULL));
ALTER TABLE "care_plan" ADD CONSTRAINT care_plan_dates_check CHECK (start_date <= end_date);
