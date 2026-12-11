-- AlterTable
ALTER TABLE "clinic_membership" ADD COLUMN     "custom_role_id" UUID,
ADD COLUMN     "role_updated_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "custom_role" (
    "id" UUID NOT NULL,
    "clinic_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "base_role" "Role" NOT NULL,
    "permissions" TEXT[] NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "custom_role_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_role_clinic_id_id_key" ON "custom_role"("clinic_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "custom_role_clinic_id_name_key" ON "custom_role"("clinic_id", "name");

-- AddForeignKey
ALTER TABLE "clinic_membership" ADD CONSTRAINT "clinic_membership_clinic_id_custom_role_id_fkey" FOREIGN KEY ("clinic_id", "custom_role_id") REFERENCES "custom_role"("clinic_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_role" ADD CONSTRAINT "custom_role_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_role" ADD CONSTRAINT "custom_role_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 自訂角色與 clinic_membership 相同屬於授權設定：認證時在診所範圍外讀取，因此不套用 RLS，查詢一律帶 clinic_id。
-- 指定自訂角色時以 (clinic_id, custom_role_id) 參照，資料庫層確保不會指到別家診所的角色。
