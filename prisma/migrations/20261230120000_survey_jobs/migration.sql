-- #111: a scoring job per weekly fan survey

-- CreateEnum
CREATE TYPE "SurveyJobStatus" AS ENUM ('WAITING', 'RUNNING', 'DONE', 'NO_RESPONSES', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "SurveyJob" (
    "id" SERIAL NOT NULL,
    "surveyId" INTEGER NOT NULL,
    "status" "SurveyJobStatus" NOT NULL DEFAULT 'WAITING',
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,
    "error" TEXT,

    CONSTRAINT "SurveyJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SurveyJob_surveyId_key" ON "SurveyJob"("surveyId");

-- CreateIndex
CREATE INDEX "SurveyJob_status_scheduledFor_idx" ON "SurveyJob"("status", "scheduledFor");

-- AddForeignKey
ALTER TABLE "SurveyJob" ADD CONSTRAINT "SurveyJob_surveyId_fkey" FOREIGN KEY ("surveyId") REFERENCES "FanSurvey"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every survey not yet scored gets a WAITING job due at its endDate. Closed ones are picked up on the
-- scheduler's next tick, as they were before; scored surveys get no job.
INSERT INTO "SurveyJob" ("surveyId", "status", "scheduledFor")
SELECT "id", 'WAITING', "endDate" FROM "FanSurvey" WHERE "computed" = false;
