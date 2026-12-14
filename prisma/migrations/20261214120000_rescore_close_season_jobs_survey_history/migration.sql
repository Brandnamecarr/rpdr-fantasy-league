-- AlterTable
ALTER TABLE "ActiveSeasons" ADD COLUMN     "endedAt" TIMESTAMP(3),
ADD COLUMN     "finaleScoredAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "EpisodeResult" ADD COLUMN     "bottomQueens" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "bracketName" "BracketName",
ADD COLUMN     "miniWinner" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "rescoredAt" TIMESTAMP(3),
ADD COLUMN     "safeQueens" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "EpisodeRosterScore" (
    "id" SERIAL NOT NULL,
    "franchise" TEXT NOT NULL,
    "season" INTEGER NOT NULL,
    "episode" INTEGER NOT NULL,
    "rosterRecordId" INTEGER NOT NULL,
    "queens" TEXT[],
    "earned" INTEGER NOT NULL,
    "applied" INTEGER NOT NULL,
    "pointIndex" INTEGER NOT NULL,

    CONSTRAINT "EpisodeRosterScore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowExecution" (
    "id" TEXT NOT NULL,
    "workflowName" TEXT NOT NULL,
    "steps" JSONB NOT NULL,
    "overallStatus" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "WorkflowExecution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobLease" (
    "name" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "lockedUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobLease_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "FanSurveyHistory" (
    "id" SERIAL NOT NULL,
    "originalSurveyId" INTEGER NOT NULL,
    "franchise" TEXT NOT NULL,
    "season" INTEGER NOT NULL,
    "episode" INTEGER NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "computed" BOOLEAN NOT NULL,
    "runwayTheme" TEXT,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FanSurveyHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FanSurveyDataHistory" (
    "id" SERIAL NOT NULL,
    "originalId" INTEGER NOT NULL,
    "originalSurveyId" INTEGER NOT NULL,
    "submittedBy" TEXT NOT NULL,
    "franchise" TEXT NOT NULL,
    "season" INTEGER NOT NULL,
    "episode" INTEGER NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL,
    "queenOfTheWeek" TEXT NOT NULL,
    "bottomOfTheWeek" TEXT NOT NULL,
    "lipSyncWinner" TEXT NOT NULL,
    "bestDressed" TEXT NOT NULL,
    "worstDressed" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FanSurveyDataHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "EpisodeRosterScore_franchise_season_episode_rosterRecordId_key" ON "EpisodeRosterScore"("franchise", "season", "episode", "rosterRecordId");

-- CreateIndex
CREATE UNIQUE INDEX "FanSurveyHistory_franchise_season_episode_key" ON "FanSurveyHistory"("franchise", "season", "episode");

-- CreateIndex
CREATE INDEX "FanSurveyDataHistory_franchise_season_idx" ON "FanSurveyDataHistory"("franchise", "season");

