// Doc: HTTP API type definitions: custom Express Request types, request bodies, and response shapes.
// Doc: Extends base Express Request types with specific body structures for different endpoints.
// Doc: Internal (non-HTTP) types live in ./domain-types instead.
import {Request} from 'express';
import { QueenStatus, BracketName, User, League, Roster, LeagueHistory, RosterHistory, Notification, NotificationType, Queen, ActiveSeasons, Bracket, FanSurvey, FanSurveyData, SeasonFinaleResponse, EpisodeResult, WeeklySurveyResult, Membership, LeagueJoinRequest, WorkflowExecutionResults, QueenSelectionMode, EpisodeRosterScore, FanSurveyHistory, FanSurveyDataHistory, WorkflowExecution, JobLease, LeagueInvite, PointAdjustment, PointAdjustmentScore, LeagueMember, RosterQueen, JoinRequestQueen, PointAdjustmentQueen, FanSurveyVote, SeasonFinaleVote, EpisodeResultQueen, SurveyJob, SurveyJobStatus } from "@prisma/client";
import { Roster as RosterView } from "../util/relations/views";
import { UserTokenPayload, LogEntry } from './domain-types';

export interface LoginRequest extends Request {
    body: {
        email?: string;
        password?: string;
    };
}

// Doc: Extended Express Request with authenticated user information
// Doc: Properties: user (UserTokenPayload?) - optional decoded JWT payload attached by auth middleware
// Doc: Generic ReqBody param lets callers type req.body (e.g. AuthRequest<UpdateDisplayNameBody>)
// Doc: instead of falling back to Request's default `any` body type. Defaults to `unknown` so a
// Doc: caller that doesn't need a typed body still can't destructure it without narrowing first.
export interface AuthRequest<ReqBody = unknown> extends Request<Record<string, string>, unknown, ReqBody> {
    user?: UserTokenPayload;
}

// Doc: Input structure for creating new queen records
// Doc: Properties: name (string), franchise (string), season (number), location (string), status (QueenStatus)
export interface QueenInput {
    name: string;
    franchise: string;
    season: number;
    location: string;
    status: QueenStatus;
}

// Doc: Input structure for creating new league records
// Doc: Properties: leagueName (string), owner (string, ignored: the caller owns the league), users (string[]), maxPlayers (number), maxQueensPerTeam (number, the exact pick per team or per bracket), franchise (string), season (number), teamName (string), queens (string[], optional)
// Doc: queenSelectionMode (optional, 'OPEN' | 'MANUAL', default OPEN; locked after creation). A MANUAL create must leave queens absent or [], and the owner's roster starts with queens: [].
export interface CreateLeagueInput {
    leagueName: string;
    // Doc: Ignored: the owner is the caller from the JWT (#105). Kept optional so older clients still validate.
    owner?: string;
    users: string[];
    maxPlayers: number;
    maxQueensPerTeam: number;
    franchise: string;
    season: number;
    teamName: string;
    queens?: string[];
    queenSelectionMode?: QueenSelectionMode;
}

// Doc: Result shape returned by getLogEntries — one page of entries plus the total match count.
export interface LogEntriesResult {
    entries: LogEntry[];
    total: number;
}

// Doc: Request body for POST /leagueOps/weeklyUpdate and POST /admin/weeklyUpdate — shared shape
// Doc: since the admin route is a key-protected mirror of the same operation.
export interface WeeklyUpdateBody {
    franchise: string;
    season: number;
    episode: number;
    maxiWinner: string[];
    isSnatchGame: boolean;
    miniWinner: string[];
    topQueens: string[];
    safeQueens: string[];
    bottomQueens: string[];
    lipSyncWinner: string[];
    eliminated: string[];
    bracketName?: BracketName;
}

// Doc: Request body for POST /leagueOps/weeklySurvey.
export interface WeeklySurveyBody {
    franchise: string;
    season: number;
    // Doc: Required (#147). A second call for the same franchise/season/episode returns 409.
    episode: number;
    toots: string[];
    boots: string[];
    iconicQueens: string[];
    cringeQueens: string[];
    queenOfTheWeek: string[];
    bracketName?: BracketName;
}

// Doc: Request body for POST /leagueOps/addUserToLeague.
export interface AddUserToLeagueBody {
    // Doc: Ignored: the user added is the caller from the JWT (#105). Kept optional so older clients still validate.
    username?: string;
    teamName: string;
    leagueName: string;
    queens: string[];
    franchise: string;
    season: number;
}

// Doc: Request body for POST /leagueOps/removeUserFromLeague.
export interface RemoveUserFromLeagueBody {
    email: string;
    leagueName: string;
    franchise: string;
    season: number;
}

// Doc: Request body for PUT /leagueOps/assignQueens. The caller (who must be the league owner)
// Doc: comes from the JWT, never from this body. username is the member whose queens are replaced.
export interface AssignQueensBody {
    leagueName: string;
    franchise: string;
    season: number;
    username: string;
    queens: string[];
}

// Doc: Request body for POST /league/inviteLink and /league/resetInviteLink (#172). The caller must own the league.
export interface InviteLinkBody {
    leagueId: number;
}

// Doc: Request body for POST /league/joinByInvite (#172). queens must be absent or [] for a Manual league.
export interface JoinByInviteBody {
    code: string;
    teamName: string;
    queens?: string[];
}

// Doc: Request body for POST /leagueOps/createPointAdjustment (#173). points is per queen and may be negative.
export interface CreatePointAdjustmentBody {
    leagueId: number;
    reason: string;
    queens: string[];
    points: number;
}

// Doc: Request body for POST /leagueOps/undoPointAdjustment (#173).
export interface UndoPointAdjustmentBody {
    adjustmentId: number;
}

// Doc: Request body for POST /leagueOps/getAllLeagueRosters (getAllRostersByLeague).
export interface GetRostersByLeagueBody {
    leagueName: string;
    franchise: string;
    season: number;
}

// Doc: Response row of POST /leagueOps/getAllLeagueRosters: a live or archived roster plus its owner's
// Doc: display name (null when unset or no account) (#169).
// Doc: A live roster (the API view, #117) or an archived one (RosterHistory with franchise and season), plus displayName.
export type RosterWithDisplayName = (RosterView | (Omit<RosterHistory, 'seasonId'> & { seasonId: number; franchise: string; season: number })) & { displayName: string | null };

// Doc: Response row of GET /leagueOps/getRostersByFranchiseAndSeason (the Leaderboard): no email,
// Doc: the owner's display name instead (#169).
export type LeaderboardRoster = Omit<RosterView, 'username'> & { displayName: string | null };

// Doc: Response of GET /league/isLeagueNameTaken (#169).
export interface LeagueNameTakenResponse {
    taken: boolean;
}

// Doc: Request body for POST /admin/deleteLeague and POST /leagueOps/deleteLeague (#163).
export interface DeleteLeagueBody {
    leagueName: string;
    franchise: string;
    season: number;
}

// Doc: Request body for POST /leagueOps/openFanSurvey. startDate/endDate arrive as ISO strings
// Doc: (or are omitted, in which case the controller defaults them).
export interface OpenFanSurveyBody {
    franchise: string;
    season: number;
    episode: number;
    startDate?: string;
    endDate?: string;
    runwayTheme?: string;
}

// Doc: Request body for POST /leagueOps/submitFanSurvey.
export interface SubmitFanSurveyBody {
    franchise: string;
    season: number;
    episode: number;
    queenOfTheWeek: string;
    bottomOfTheWeek: string;
    lipSyncWinner: string;
    bestDressed: string;
    worstDressed: string;
    // Optional so older clients (the iOS app) can still submit; a missing vote just doesn't count (#48)
    iconicMoment?: string;
    cringeMoment?: string;
}

// Doc: Request body for POST /leagueOps/computeFanSurvey.
export interface ComputeFanSurveyBody {
    franchise: string;
    season: number;
    episode: number;
    bracketName?: BracketName;
}

// Doc: One survey scoring job as GET /admin/surveyJobs and the job actions return it (#111).
// Doc: Dates are ISO strings on the wire. `result` is what the last run did; `error` why it failed.
export interface SurveyJobView {
    id: number;
    surveyId: number;
    franchise: string;
    season: number;
    episode: number;
    status: SurveyJobStatus;
    scheduledFor: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    attempts: number;
    result: SurveyJobResult | null;
    error: string | null;
}

// Doc: SurveyJob.result: computeFanSurvey's result status, how many rosters it updated, and what started the run.
export interface SurveyJobResult {
    status: string;
    rostersUpdated?: number;
    trigger: 'scheduler' | 'manual';
}

// Doc: Request body for POST /admin/surveyJobs/rerun, /cancel and /closeNow (#111).
export interface SurveyJobActionBody {
    jobId: number;
}

// Doc: Request body for POST /leagueOps/submitSeasonFinale.
export interface SubmitSeasonFinaleBody {
    franchise: string;
    season: number;
    winner: string;
    runnerUp: string;
    missCongeniality: string;
    bestDressed: string;
    fanFavorite: string;
    tradeOfTheSeason: string;
    mostImproved: string;
}

// Doc: Request body for POST /leagueOps/increaseLeagueSize.
export interface IncreaseLeagueSizeBody {
    leagueName: string;
    franchise: string;
    season: number;
    newMaxPlayers: number;
}

// Doc: Request body for PATCH /users/displayName.
export interface UpdateDisplayNameBody {
    displayName: string;
}

// Doc: Request body shared by GET-notification-style endpoints (getUserNotifs, getAllActiveNotifs)
// Doc: that accept the target email in the body rather than deriving it solely from the JWT.
export interface GetNotifsForEmailBody {
    email: string;
}

// Doc: Request body for POST /notifications (makeNewNotification). type/joinRequestId are optional
// Doc: and default to GENERIC/null (see notification.service.ts's makeNewNotification) so existing
// Doc: callers of this route keep working unchanged.
export interface MakeNewNotificationBody {
    source: string;
    destination: string;
    content: string;
    type?: NotificationType;
    joinRequestId?: number | null;
}

// Doc: Request body for updating a notification's resolved status.
export interface UpdateNotifStatusBody {
    notifId: number;
}

// Doc: Request body for POST /leagueOps/requestToJoinLeague. requestingEmail comes from the JWT, not the body.
export interface RequestToJoinLeagueBody {
    leagueName: string;
    franchise: string;
    season: number;
    teamName: string;
    queens: string[];
}

// Doc: Request body for POST /leagueOps/approveJoinRequest and POST /leagueOps/denyJoinRequest.
export interface JoinRequestIdBody {
    requestId: number;
}

// Doc: One table's worth of records in a database dump/restore payload.
export interface DumpTable<T> {
    count?: number;
    records: T[];
}

// Doc: Every table in a database dump, one key per Prisma model. This one interface defines both the
// Doc: dump (buildDatabaseDump, GET /admin/dump, the S3 dump.json) and the restore body
// Doc: (RestoreDatabaseBody). admin.service.ts's DUMP_TABLES must have an entry for every key and
// Doc: every Prisma model, or the build fails. Dumps taken before #117 can't be restored (the tables changed shape).
export interface DatabaseDumpTables {
    users: DumpTable<Omit<User, 'password'>>;
    memberships: DumpTable<Membership>;
    leagues: DumpTable<League>;
    leagueMembers: DumpTable<LeagueMember>;
    rosters: DumpTable<Roster>;
    rosterQueens: DumpTable<RosterQueen>;
    leagueJoinRequests: DumpTable<LeagueJoinRequest>;
    joinRequestQueens: DumpTable<JoinRequestQueen>;
    leagueInvites: DumpTable<LeagueInvite>;
    pointAdjustments: DumpTable<PointAdjustment>;
    pointAdjustmentQueens: DumpTable<PointAdjustmentQueen>;
    pointAdjustmentScores: DumpTable<PointAdjustmentScore>;
    leagueHistory: DumpTable<LeagueHistory>;
    rosterHistory: DumpTable<RosterHistory>;
    notifications: DumpTable<Notification>;
    queens: DumpTable<Queen>;
    activeSeasons: DumpTable<ActiveSeasons>;
    brackets: DumpTable<Bracket>;
    fanSurveys: DumpTable<FanSurvey>;
    fanSurveyData: DumpTable<FanSurveyData>;
    fanSurveyVotes: DumpTable<FanSurveyVote>;
    seasonFinaleResponses: DumpTable<SeasonFinaleResponse>;
    seasonFinaleVotes: DumpTable<SeasonFinaleVote>;
    episodeResults: DumpTable<EpisodeResult>;
    episodeResultQueens: DumpTable<EpisodeResultQueen>;
    episodeRosterScores: DumpTable<EpisodeRosterScore>;
    fanSurveyHistory: DumpTable<FanSurveyHistory>;
    fanSurveyDataHistory: DumpTable<FanSurveyDataHistory>;
    weeklySurveyResults: DumpTable<WeeklySurveyResult>;
    workflowExecutionResults: DumpTable<WorkflowExecutionResults>;
    workflowExecutions: DumpTable<WorkflowExecution>;
    jobLeases: DumpTable<JobLease>;
    surveyJobs: DumpTable<SurveyJob>;
}

// Doc: A full database dump: the GET /admin/dump response and the S3 database_backup/<date-time>/dump.json.
export interface DatabaseDump {
    timestamp: string;
    tables: DatabaseDumpTables;
}

// Doc: Request body for POST /admin/dump (restoreDatabase), built from the same DatabaseDumpTables as
// Doc: the dump. Every key is optional so older backups still restore; a missing key restores that
// Doc: table empty. Users are restored with a placeholder password, so records omit the password hash.
export interface RestoreDatabaseBody {
    tables: Partial<DatabaseDumpTables>;
}

// Doc: Cached membership status returned by GET /subscription/status — read straight from the
// Doc: User row, no live Stripe call. Mirrors the fields written by the (not-yet-implemented)
// Doc: Stripe webhook handler in subscription.service.ts.
export interface SubscriptionStatus {
    hasActiveMembership: boolean;
    membershipCancelAtPeriodEnd: boolean;
    membershipRenewsAt: Date | null;
}

// Doc: Request body for POST /admin/restoreFromBackup — restores the database from a JSON dump
// Doc: previously uploaded to S3 by the DatabaseBackup workflow (database_backup/<date-time>/dump.json).
// Doc: `date` is optional and matches against the start of a backup's <date-time> folder name
// Doc: (e.g. "2026-08-31" matches any backup taken that day, picking the latest); omitted entirely,
// Doc: the single most recent backup across all dates is used.
export interface RestoreFromBackupBody {
    date?: string;
}

// Doc: One league in GET /league/getAvailableLeagues. Never carries member or owner emails:
// Doc: playerCount/spotsLeft replace the users list, and ownerDisplayName is null when the owner has none.
export interface AvailableLeague {
    id: number;
    leagueName: string;
    franchise: string;
    season: number;
    maxPlayers: number;
    maxQueensPerTeam: number;
    queenSelectionMode: QueenSelectionMode;
    playerCount: number;
    spotsLeft: number;
    ownerDisplayName: string | null;
}

// Doc: Response of GET /league/getAvailableLeagues: one page of matches plus the total match count.
export interface AvailableLeaguesPage {
    leagues: AvailableLeague[];
    total: number;
    page: number;
    pageSize: number;
}

// Doc: One queen's runway look for an episode, returned by GET /leagueOps/getSurveyLooks.
// Doc: `name` is the DB queen's exact name; `imageKey` is the S3 key under
// Doc: images/{franchise}/{season}/weekly-survey/{episode}/, and `imageUrl` its public URL.
export interface SurveyLook {
    name: string;
    imageKey: string;
    imageUrl: string;
}

// Doc: One entry in the GET /admin/workflows response (#127). Mirrored by WorkflowsTab.tsx.
export interface WorkflowSummary {
    id: string;
    name: string;
    stepNames: string[];
    requiresInput: boolean;
    inputFields: string[];
}
