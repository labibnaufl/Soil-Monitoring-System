-- CreateEnum
CREATE TYPE "AdminLogSource" AS ENUM ('WEB', 'MOBILE');

-- AlterTable
ALTER TABLE "admin_logs" ADD COLUMN     "device_id" TEXT,
ADD COLUMN     "source" "AdminLogSource" NOT NULL DEFAULT 'WEB';

-- AlterTable
ALTER TABLE "alerts" ADD COLUMN     "client_item_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "alerts_client_item_id_key" ON "alerts"("client_item_id");
