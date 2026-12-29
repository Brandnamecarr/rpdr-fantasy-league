// Doc: #117: the API's view of each model. The database links by ID; these types keep the shapes the API returned
// Doc: before (names, emails, franchise and season), so rpdr-fantasy-web needs no change. Each model has an
// Doc: `include` to load what its view needs and a `to...` mapper. Services work on views and return them.
// Doc: Additive fields only: League gains seasonId, Roster gains leagueId.
import {
    Prisma, QueenSelectionMode, QueenStatus, BracketName, JoinRequestStatus, NotificationType,
    EpisodeRole, FanSurveyCategory, SeasonFinaleCategory,
} from '@prisma/client';

const seasonSelect = { select: { franchise: true, season: true } } as const;
const queenName = { select: { queen: { select: { name: true } } }, orderBy: { position: 'asc' } } as const;

// ───────── League ─────────

export const leagueInclude = {
    seasonRecord: seasonSelect,
    ownerUser: { select: { email: true } },
    members: { select: { user: { select: { email: true } } }, orderBy: { joinedAt: 'asc' } },
} satisfies Prisma.LeagueInclude;

export interface League {
    id: number;
    seasonId: number;
    leagueName: string;
    franchise: string;
    season: number;
    owner: string;
    users: string[];
    maxPlayers: number;
    createdAt: Date;
    maxQueensPerTeam: number;
    queenSelectionMode: QueenSelectionMode;
}

export const toLeague = (row: Prisma.LeagueGetPayload<{ include: typeof leagueInclude }>): League => ({
    id: row.id,
    seasonId: row.seasonId,
    leagueName: row.leagueName,
    franchise: row.seasonRecord.franchise,
    season: row.seasonRecord.season,
    owner: row.ownerUser.email,
    users: row.members.map(m => m.user.email),
    maxPlayers: row.maxPlayers,
    createdAt: row.createdAt,
    maxQueensPerTeam: row.maxQueensPerTeam,
    queenSelectionMode: row.queenSelectionMode,
});

// ───────── Roster ─────────

export const rosterInclude = {
    league: { select: { leagueName: true, seasonRecord: seasonSelect } },
    user: { select: { email: true } },
    queens: queenName,
} satisfies Prisma.RosterInclude;

export interface Roster {
    recordId: number;
    leagueId: number;
    leagueName: string;
    username: string;
    teamName: string;
    franchise: string;
    season: number;
    queens: string[];
    currentPoints: number;
    pointUpdates: number[];
}

export const toRoster = (row: Prisma.RosterGetPayload<{ include: typeof rosterInclude }>): Roster => ({
    recordId: row.recordId,
    leagueId: row.leagueId,
    leagueName: row.league.leagueName,
    username: row.user.email,
    teamName: row.teamName,
    franchise: row.league.seasonRecord.franchise,
    season: row.league.seasonRecord.season,
    queens: row.queens.map(q => q.queen.name),
    currentPoints: row.currentPoints,
    pointUpdates: row.pointUpdates,
});

// ───────── Join request ─────────

export const joinRequestInclude = {
    league: { select: { leagueName: true, seasonRecord: seasonSelect } },
    requesterUser: { select: { email: true } },
    queens: queenName,
} satisfies Prisma.LeagueJoinRequestInclude;

export interface LeagueJoinRequest {
    id: number;
    leagueId: number;
    leagueName: string;
    franchise: string;
    season: number;
    requester: string;
    teamName: string;
    queens: string[];
    status: JoinRequestStatus;
    createdAt: Date;
    updatedAt: Date;
}

export const toJoinRequest = (row: Prisma.LeagueJoinRequestGetPayload<{ include: typeof joinRequestInclude }>): LeagueJoinRequest => ({
    id: row.id,
    leagueId: row.leagueId,
    leagueName: row.league.leagueName,
    franchise: row.league.seasonRecord.franchise,
    season: row.league.seasonRecord.season,
    requester: row.requesterUser.email,
    teamName: row.teamName,
    queens: row.queens.map(q => q.queen.name),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

// ───────── Notification ─────────

export const notificationInclude = { recipient: { select: { email: true } } } satisfies Prisma.NotificationInclude;

export interface Notification {
    notifId: number;
    source: string;
    destination: string;
    resolved: boolean;
    content: string;
    type: NotificationType;
    joinRequestId: number | null;
    createdAt: Date;
    updatedAt: Date;
}

export const toNotification = (row: Prisma.NotificationGetPayload<{ include: typeof notificationInclude }>): Notification => ({
    notifId: row.notifId,
    source: row.source,
    destination: row.recipient.email,
    resolved: row.resolved,
    content: row.content,
    type: row.type,
    joinRequestId: row.joinRequestId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

// ───────── Queen and bracket ─────────

export const queenInclude = { seasonRecord: seasonSelect } satisfies Prisma.QueenInclude;

export interface Queen {
    queenId: number;
    franchise: string;
    season: number;
    name: string;
    status: QueenStatus;
    location: string;
}

export const toQueen = (row: Prisma.QueenGetPayload<{ include: typeof queenInclude }>): Queen => ({
    queenId: row.queenId,
    franchise: row.seasonRecord.franchise,
    season: row.seasonRecord.season,
    name: row.name,
    status: row.status,
    location: row.location,
});

// Doc: A bracket's queens come from Queen.bracketId, listed in the order the queens were added.
export const bracketInclude = {
    seasonRecord: seasonSelect,
    queens: { select: { name: true }, orderBy: { queenId: 'asc' } },
} satisfies Prisma.BracketInclude;

export interface Bracket {
    bracketId: number;
    franchise: string;
    season: number;
    bracketName: BracketName;
    queens: string[];
}

export const toBracket = (row: Prisma.BracketGetPayload<{ include: typeof bracketInclude }>): Bracket => ({
    bracketId: row.bracketId,
    franchise: row.seasonRecord.franchise,
    season: row.seasonRecord.season,
    bracketName: row.bracketName,
    queens: row.queens.map(q => q.name),
});

// ───────── Episode result ─────────

export const episodeResultInclude = {
    seasonRecord: seasonSelect,
    bracket: { select: { bracketName: true } },
    queens: { select: { role: true, queen: { select: { name: true } } }, orderBy: { position: 'asc' } },
} satisfies Prisma.EpisodeResultInclude;

// Doc: The API names for each EpisodeRole, as weeklyUpdate takes them and getEpisodeHistory returns them.
export const EPISODE_ROLE_FIELDS = {
    MAXI_WINNER: 'maxiWinner',
    MINI_WINNER: 'miniWinner',
    TOP: 'topQueens',
    SAFE: 'safeQueens',
    BOTTOM: 'bottomQueens',
    LIP_SYNC_WINNER: 'lipSyncWinner',
    ELIMINATED: 'eliminated',
} as const satisfies Record<EpisodeRole, string>;

export type EpisodeResultQueens = Record<(typeof EPISODE_ROLE_FIELDS)[EpisodeRole], string[]>;

export interface EpisodeResult extends EpisodeResultQueens {
    id: number;
    franchise: string;
    season: number;
    episode: number;
    isSnatchGame: boolean;
    bracketName: BracketName | null;
    rescoredAt: Date | null;
    createdAt: Date;
}

export const emptyEpisodeQueens = (): EpisodeResultQueens => ({
    maxiWinner: [], miniWinner: [], topQueens: [], safeQueens: [], bottomQueens: [], lipSyncWinner: [], eliminated: [],
});

export const toEpisodeResult = (row: Prisma.EpisodeResultGetPayload<{ include: typeof episodeResultInclude }>): EpisodeResult => {
    const queens = emptyEpisodeQueens();
    for (const q of row.queens) queens[EPISODE_ROLE_FIELDS[q.role]].push(q.queen.name);
    return {
        id: row.id,
        franchise: row.seasonRecord.franchise,
        season: row.seasonRecord.season,
        episode: row.episode,
        ...queens,
        isSnatchGame: row.isSnatchGame,
        bracketName: row.bracket?.bracketName ?? null,
        rescoredAt: row.rescoredAt,
        createdAt: row.createdAt,
    };
};

// ───────── Fan surveys ─────────

export const fanSurveyInclude = { seasonRecord: seasonSelect } satisfies Prisma.FanSurveyInclude;

export interface FanSurvey {
    id: number;
    franchise: string;
    season: number;
    episode: number;
    startDate: Date;
    endDate: Date;
    computed: boolean;
    runwayTheme: string | null;
}

export const toFanSurvey = (row: Prisma.FanSurveyGetPayload<{ include: typeof fanSurveyInclude }>): FanSurvey => ({
    id: row.id,
    franchise: row.seasonRecord.franchise,
    season: row.seasonRecord.season,
    episode: row.episode,
    startDate: row.startDate,
    endDate: row.endDate,
    computed: row.computed,
    runwayTheme: row.runwayTheme,
});

// Doc: The API names for each fan survey category, as POST submitFanSurvey takes them.
export const FAN_SURVEY_FIELDS = {
    QUEEN_OF_THE_WEEK: 'queenOfTheWeek',
    BOTTOM_OF_THE_WEEK: 'bottomOfTheWeek',
    LIP_SYNC_WINNER: 'lipSyncWinner',
    BEST_DRESSED: 'bestDressed',
    WORST_DRESSED: 'worstDressed',
    ICONIC_MOMENT: 'iconicMoment',
    CRINGE_MOMENT: 'cringeMoment',
} as const satisfies Record<FanSurveyCategory, string>;

export const fanSurveyResponseInclude = {
    survey: { select: { episode: true, seasonRecord: seasonSelect } },
    submitter: { select: { email: true } },
    votes: { select: { category: true, queen: { select: { name: true } } } },
} satisfies Prisma.FanSurveyDataInclude;

export interface FanSurveyVotes {
    queenOfTheWeek: string;
    bottomOfTheWeek: string;
    lipSyncWinner: string;
    bestDressed: string;
    worstDressed: string;
    // Null on responses submitted before #48 added these categories
    iconicMoment: string | null;
    cringeMoment: string | null;
}

export interface FanSurveyResponse extends FanSurveyVotes {
    id: number;
    surveyId: number;
    submittedBy: string;
    franchise: string;
    season: number;
    episode: number;
    completedAt: Date;
}

export const toFanSurveyVotes = (votes: { category: FanSurveyCategory; queen: { name: string } }[]): FanSurveyVotes => {
    const byCategory = new Map(votes.map(v => [v.category, v.queen.name]));
    return {
        queenOfTheWeek: byCategory.get('QUEEN_OF_THE_WEEK') ?? '',
        bottomOfTheWeek: byCategory.get('BOTTOM_OF_THE_WEEK') ?? '',
        lipSyncWinner: byCategory.get('LIP_SYNC_WINNER') ?? '',
        bestDressed: byCategory.get('BEST_DRESSED') ?? '',
        worstDressed: byCategory.get('WORST_DRESSED') ?? '',
        iconicMoment: byCategory.get('ICONIC_MOMENT') ?? null,
        cringeMoment: byCategory.get('CRINGE_MOMENT') ?? null,
    };
};

export const toFanSurveyResponse = (row: Prisma.FanSurveyDataGetPayload<{ include: typeof fanSurveyResponseInclude }>): FanSurveyResponse => ({
    id: row.id,
    surveyId: row.surveyId,
    submittedBy: row.submitter.email,
    franchise: row.survey.seasonRecord.franchise,
    season: row.survey.seasonRecord.season,
    episode: row.survey.episode,
    completedAt: row.completedAt,
    ...toFanSurveyVotes(row.votes),
});

// ───────── Season finale ─────────

// Doc: The API names for each finale category, as POST submitSeasonFinale takes them.
export const FINALE_FIELDS = {
    WINNER: 'winner',
    RUNNER_UP: 'runnerUp',
    MISS_CONGENIALITY: 'missCongeniality',
    BEST_DRESSED: 'bestDressed',
    FAN_FAVORITE: 'fanFavorite',
    TRADE_OF_THE_SEASON: 'tradeOfTheSeason',
    MOST_IMPROVED: 'mostImproved',
} as const satisfies Record<SeasonFinaleCategory, string>;

export type FinaleVotes = Record<(typeof FINALE_FIELDS)[SeasonFinaleCategory], string>;

export const finaleResponseInclude = {
    seasonRecord: seasonSelect,
    submitter: { select: { email: true } },
    votes: { select: { category: true, queen: { select: { name: true } } } },
} satisfies Prisma.SeasonFinaleResponseInclude;

export interface SeasonFinaleResponse extends FinaleVotes {
    id: number;
    franchise: string;
    season: number;
    submittedBy: string;
    createdAt: Date;
}

export const toFinaleResponse = (row: Prisma.SeasonFinaleResponseGetPayload<{ include: typeof finaleResponseInclude }>): SeasonFinaleResponse => {
    const byCategory = new Map(row.votes.map(v => [v.category, v.queen.name]));
    const votes = Object.fromEntries(
        (Object.entries(FINALE_FIELDS) as [SeasonFinaleCategory, keyof FinaleVotes][]).map(([cat, field]) => [field, byCategory.get(cat) ?? '']),
    ) as FinaleVotes;
    return {
        id: row.id,
        franchise: row.seasonRecord.franchise,
        season: row.seasonRecord.season,
        submittedBy: row.submitter.email,
        ...votes,
        createdAt: row.createdAt,
    };
};

// ───────── History (string snapshots; only the season is a relation) ─────────

export const historyInclude = { seasonRecord: seasonSelect } as const;

type WithSeasonRecord = { seasonRecord: { franchise: string; season: number } };

// Doc: Replaces seasonRecord with franchise and season, so archived rows keep their pre-#117 shape.
export const withSeason = <T extends WithSeasonRecord>(row: T): Omit<T, 'seasonRecord'> & { franchise: string; season: number } => {
    const { seasonRecord, ...rest } = row;
    return { ...rest, franchise: seasonRecord.franchise, season: seasonRecord.season };
};
