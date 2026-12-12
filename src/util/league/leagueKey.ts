// Doc: Since #116 a league is identified by (franchise, season, leagueName): the same name can exist in
// Doc: another franchise or season. Every route that finds a league by name must take all three.
export interface LeagueKey {
    leagueName: string;
    franchise: string;
    season: number;
}

export const LEAGUE_KEY_REQUIRED = 'leagueName, franchise and season are required';

// Doc: Reads leagueName, franchise and season from a request body. Returns null when any is missing or
// Doc: malformed (season must be a positive whole number; a numeric string is accepted).
export const readLeagueKey = (body: unknown): LeagueKey | null => {
    const b = (body ?? {}) as Record<string, unknown>;
    const season = Number(b.season);
    if (typeof b.leagueName !== 'string' || b.leagueName.trim() === '') return null;
    if (typeof b.franchise !== 'string' || b.franchise.trim() === '') return null;
    if (b.season === null || b.season === '' || !Number.isInteger(season) || season < 1) return null;
    return { leagueName: b.leagueName, franchise: b.franchise, season };
};

// Doc: True for a Prisma unique-constraint violation (P2002), e.g. a second roster for the same user in a
// Doc: league (#118) or a league name already used in that franchise and season (#116).
export const isUniqueViolation = (error: unknown): boolean =>
    (error as { code?: string } | null)?.code === 'P2002';
