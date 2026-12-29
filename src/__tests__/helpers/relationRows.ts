// Test helper (#117): builds Prisma rows in their relation shape (the shape the views' includes load) from
// the flat fixtures the suites used before, so a test keeps describing a roster as names and emails.
import { QueenSelectionMode } from '@prisma/client';

// A stable queen ID per name, so a test can say "Shea" and match the queenId the code writes.
const queenIds = new Map<string, number>();
export const queenId = (name: string): number => {
    if (!queenIds.has(name)) queenIds.set(name, 1000 + queenIds.size);
    return queenIds.get(name)!;
};

// A stable user ID per email.
const userIds = new Map<string, number>();
export const userId = (email: string): number => {
    if (!userIds.has(email)) userIds.set(email, 500 + userIds.size);
    return userIds.get(email)!;
};

export const SEASON_ID = 77;

// Rows queen.findMany returns for a { queenId, name } select.
export const queenRows = (names: string[]) => names.map(name => ({ queenId: queenId(name), name }));

export interface FlatLeague {
    id: number;
    leagueName: string;
    franchise: string;
    season: number;
    owner: string;
    users: string[];
    maxPlayers: number;
    maxQueensPerTeam?: number;
    queenSelectionMode?: QueenSelectionMode;
    createdAt?: Date;
    seasonId?: number;
}

export const leagueRow = (l: FlatLeague) => ({
    id: l.id,
    leagueName: l.leagueName,
    seasonId: l.seasonId ?? SEASON_ID,
    ownerId: userId(l.owner),
    maxPlayers: l.maxPlayers,
    maxQueensPerTeam: l.maxQueensPerTeam ?? 3,
    queenSelectionMode: l.queenSelectionMode ?? QueenSelectionMode.OPEN,
    createdAt: l.createdAt ?? new Date('2026-01-01T00:00:00Z'),
    seasonRecord: { franchise: l.franchise, season: l.season },
    ownerUser: { email: l.owner },
    members: l.users.map(email => ({ user: { email } })),
});

// The League view the services return for a flat fixture (what toLeague makes of leagueRow).
export const leagueView = (l: FlatLeague) => ({
    id: l.id,
    seasonId: l.seasonId ?? SEASON_ID,
    leagueName: l.leagueName,
    franchise: l.franchise,
    season: l.season,
    owner: l.owner,
    users: l.users,
    maxPlayers: l.maxPlayers,
    createdAt: l.createdAt ?? new Date('2026-01-01T00:00:00Z'),
    maxQueensPerTeam: l.maxQueensPerTeam ?? 3,
    queenSelectionMode: l.queenSelectionMode ?? QueenSelectionMode.OPEN,
});

export interface FlatRoster {
    recordId: number;
    leagueName: string;
    username: string;
    teamName: string;
    franchise: string;
    season: number;
    queens: string[];
    currentPoints: number;
    pointUpdates: number[];
    leagueId?: number;
}

export const rosterRow = (r: FlatRoster) => ({
    recordId: r.recordId,
    leagueId: r.leagueId ?? 1,
    userId: userId(r.username),
    teamName: r.teamName,
    currentPoints: r.currentPoints,
    pointUpdates: r.pointUpdates,
    league: { leagueName: r.leagueName, seasonRecord: { franchise: r.franchise, season: r.season } },
    user: { email: r.username },
    queens: r.queens.map(name => ({ queenId: queenId(name), queen: { name } })),
});

// The Roster view the services return for a flat fixture.
export const rosterView = (r: FlatRoster) => ({
    recordId: r.recordId,
    leagueId: r.leagueId ?? 1,
    leagueName: r.leagueName,
    username: r.username,
    teamName: r.teamName,
    franchise: r.franchise,
    season: r.season,
    queens: r.queens,
    currentPoints: r.currentPoints,
    pointUpdates: r.pointUpdates,
});

// A mock for roster.update that applies the update's numbers to a flat fixture and returns the relation row.
export const rosterUpdateFrom = (rosters: FlatRoster[]) =>
    async ({ where, data }: { where: { recordId: number }; data: { currentPoints?: { set: number }; pointUpdates?: { set?: number[]; push?: number } } }) => {
        const base = rosters.find(r => r.recordId === where.recordId) ?? rosters[0];
        const pointUpdates = data.pointUpdates?.set
            ?? (data.pointUpdates?.push !== undefined ? [...base.pointUpdates, data.pointUpdates.push] : base.pointUpdates);
        return rosterRow({ ...base, recordId: where.recordId, currentPoints: data.currentPoints?.set ?? base.currentPoints, pointUpdates });
    };

const FAN_CATEGORIES = {
    queenOfTheWeek: 'QUEEN_OF_THE_WEEK', bottomOfTheWeek: 'BOTTOM_OF_THE_WEEK', lipSyncWinner: 'LIP_SYNC_WINNER',
    bestDressed: 'BEST_DRESSED', worstDressed: 'WORST_DRESSED', iconicMoment: 'ICONIC_MOMENT', cringeMoment: 'CRINGE_MOMENT',
} as const;

// A fanSurveyData row's votes, from a flat response ({ queenOfTheWeek: 'Shea', ... }).
export const fanVotes = (flat: Partial<Record<keyof typeof FAN_CATEGORIES, string | null>>) =>
    (Object.entries(flat) as [keyof typeof FAN_CATEGORIES, string | null][])
        .filter(([, name]) => name)
        .map(([field, name]) => ({ category: FAN_CATEGORIES[field], queenId: queenId(name!), queen: { name: name! } }));

const FINALE_CATEGORIES = {
    winner: 'WINNER', runnerUp: 'RUNNER_UP', missCongeniality: 'MISS_CONGENIALITY', bestDressed: 'BEST_DRESSED',
    fanFavorite: 'FAN_FAVORITE', tradeOfTheSeason: 'TRADE_OF_THE_SEASON', mostImproved: 'MOST_IMPROVED',
} as const;

// A seasonFinaleResponse row (relation shape) from a flat response.
export const finaleRow = (id: number, submittedBy: string, franchise: string, season: number,
    flat: Partial<Record<keyof typeof FINALE_CATEGORIES, string>>) => ({
    id, seasonId: SEASON_ID, submittedById: userId(submittedBy), createdAt: new Date('2026-01-01T00:00:00Z'),
    seasonRecord: { franchise, season },
    submitter: { email: submittedBy },
    votes: (Object.entries(flat) as [keyof typeof FINALE_CATEGORIES, string][])
        .map(([field, name]) => ({ category: FINALE_CATEGORIES[field], queenId: queenId(name), queen: { name } })),
});

// queen.findMany mock: answers a { name: { in } } lookup with the IDs this helper assigns.
export const queenFindMany = async (args?: { where?: { name?: { in?: string[] } } }) =>
    queenRows(args?.where?.name?.in ?? []);

// user.findUnique mock: every email has an account, with the ID this helper assigns.
export const userFindUnique = async ({ where }: { where: { email: string } }) => ({ id: userId(where.email) });

// A join request row (relation shape) from flat fields.
export const joinRequestRow = (r: {
    id: number; leagueId?: number; leagueName: string; franchise: string; season: number; requester: string;
    teamName: string; queens: string[]; status: string;
}) => ({
    id: r.id, leagueId: r.leagueId ?? 1, requesterId: userId(r.requester), teamName: r.teamName, status: r.status,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    league: { leagueName: r.leagueName, seasonRecord: { franchise: r.franchise, season: r.season } },
    requesterUser: { email: r.requester },
    queens: r.queens.map(name => ({ queen: { name } })),
});

// The queen names a nested `queens: { create: [...] }` write stores, in position order.
export const pickedNames = (data: { queens?: { create?: { queenId: number; position: number }[] } }): string[] => {
    const byId = new Map([...queenIds.entries()].map(([name, id]) => [id, name]));
    return [...(data.queens?.create ?? [])].sort((a, b) => a.position - b.position).map(q => byId.get(q.queenId) ?? `#${q.queenId}`);
};
