-- CreateTable
CREATE TABLE "LeagueInvite" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeagueInvite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PointAdjustment" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "queens" TEXT[],
    "points" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),

    CONSTRAINT "PointAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PointAdjustmentScore" (
    "id" SERIAL NOT NULL,
    "adjustmentId" INTEGER NOT NULL,
    "rosterRecordId" INTEGER NOT NULL,
    "applied" INTEGER NOT NULL,

    CONSTRAINT "PointAdjustmentScore_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeagueInvite_leagueId_key" ON "LeagueInvite"("leagueId");

-- CreateIndex
CREATE UNIQUE INDEX "LeagueInvite_code_key" ON "LeagueInvite"("code");

-- CreateIndex
CREATE INDEX "PointAdjustment_leagueId_idx" ON "PointAdjustment"("leagueId");

-- CreateIndex
CREATE UNIQUE INDEX "PointAdjustmentScore_adjustmentId_rosterRecordId_key" ON "PointAdjustmentScore"("adjustmentId", "rosterRecordId");

-- AddForeignKey
ALTER TABLE "PointAdjustmentScore" ADD CONSTRAINT "PointAdjustmentScore_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "PointAdjustment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

