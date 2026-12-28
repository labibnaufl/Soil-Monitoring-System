-- CreateIndex
CREATE INDEX "alerts_station_id_updated_at_id_idx" ON "alerts"("station_id", "updated_at", "id");

-- CreateIndex
CREATE INDEX "readings_created_at_id_idx" ON "readings"("created_at", "id");
