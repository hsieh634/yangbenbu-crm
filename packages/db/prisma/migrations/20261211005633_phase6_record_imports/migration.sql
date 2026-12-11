-- AlterEnum
ALTER TYPE "AppointmentSource" ADD VALUE 'HIS_IMPORT';

-- AlterTable
ALTER TABLE "medication_dispense" ADD COLUMN     "is_imported" BOOLEAN NOT NULL DEFAULT false;
