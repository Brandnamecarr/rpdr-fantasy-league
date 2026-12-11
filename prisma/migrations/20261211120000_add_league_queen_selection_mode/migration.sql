-- CreateEnum
CREATE TYPE "QueenSelectionMode" AS ENUM ('OPEN', 'MANUAL');

-- AlterTable: existing leagues are backfilled as OPEN by the default
ALTER TABLE "League" ADD COLUMN "queenSelectionMode" "QueenSelectionMode" NOT NULL DEFAULT 'OPEN';
