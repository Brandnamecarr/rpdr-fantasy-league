import { Response } from 'express';
import * as inviteService from '../services/invite.service';
import { AuthRequest, InviteLinkBody, JoinByInviteBody } from '../types/api-types';
import { isUniqueViolation } from '../util/league/leagueKey';
import logger from '../util/logger/LoggerImpl';

// Doc: Maps the invite service's error codes to a status and message (#172).
const INVITE_ERRORS: Record<string, [number, string]> = {
    LEAGUE_NOT_FOUND: [404, 'League not found'],
    NOT_OWNER: [403, 'Only the league owner can manage the invite link'],
    INVITE_NOT_FOUND: [404, 'This invite is no longer valid. Ask the league owner for a new link.'],
    ALREADY_MEMBER: [409, "You're already in this league"],
    SEASON_OVER: [409, "This league's season is over"],
    LEAGUE_FULL: [409, 'This league is full'],
};

const sendInviteError = (res: Response, error: unknown, fn: string, fallback: string) => {
    if (error instanceof inviteService.InvalidQueensError) return res.status(400).json({ Error: error.message });
    // Doc: A roster for this user already exists, e.g. two submits at once (#118).
    const code = isUniqueViolation(error) ? 'ALREADY_MEMBER' : error instanceof Error ? error.message : '';
    const known = INVITE_ERRORS[code];
    if (known) return res.status(known[0]).json({ Error: known[1] });
    logger.error(`Invite.Controller.ts: ${fn}() - unexpected error`, { error });
    return res.status(500).json({ Error: fallback });
};

const readLeagueId = (body: unknown): number | null => {
    const leagueId = ((body ?? {}) as Partial<InviteLinkBody>).leagueId;
    return typeof leagueId === 'number' && Number.isInteger(leagueId) && leagueId > 0 ? leagueId : null;
};

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

// Doc: Returns the league's invite code, creating it on first use. Owner only.
// Doc: Route: POST /league/inviteLink, body {leagueId}. Returns: 200 {code}; 400, 403, 404
export const getInviteLink = async (req: AuthRequest<InviteLinkBody>, res: Response) => {
    const leagueId = readLeagueId(req.body);
    if (leagueId === null) return res.status(400).json({ Error: 'leagueId is required' });
    try {
        const { code } = await inviteService.getOrCreateInvite(req.user!.email, leagueId);
        return res.status(200).json({ code });
    } catch (error) {
        return sendInviteError(res, error, 'getInviteLink', 'Unable to get the invite link');
    }
};

// Doc: Replaces the league's invite code. Owner only.
// Doc: Route: POST /league/resetInviteLink, body {leagueId}. Returns: 200 {code}; 400, 403, 404
export const resetInviteLink = async (req: AuthRequest<InviteLinkBody>, res: Response) => {
    const leagueId = readLeagueId(req.body);
    if (leagueId === null) return res.status(400).json({ Error: 'leagueId is required' });
    try {
        const { code } = await inviteService.resetInvite(req.user!.email, leagueId);
        return res.status(200).json({ code });
    } catch (error) {
        return sendInviteError(res, error, 'resetInviteLink', 'Unable to reset the invite link');
    }
};

// Doc: Returns the league an invite opens, without emails.
// Doc: Route: GET /league/getInvitedLeague?code=. Returns: 200 AvailableLeague; 400 no code; 404 invalid code; 409 full, season over or already a member
export const getInvitedLeague = async (req: AuthRequest, res: Response) => {
    const code = req.query.code;
    if (!isText(code)) return res.status(400).json({ Error: 'code is required' });
    try {
        const result = await inviteService.getInvitedLeague(req.user!.email, code);
        return res.status(200).json(result);
    } catch (error) {
        return sendInviteError(res, error, 'getInvitedLeague', 'Unable to open this invite');
    }
};

// Doc: Joins the caller to the invite's league without owner approval.
// Doc: Route: POST /league/joinByInvite, body {code, teamName, queens?}. Returns: 201 the new Roster; 400 bad body or queens; 404, 409 as getInvitedLeague
export const joinByInvite = async (req: AuthRequest<JoinByInviteBody>, res: Response) => {
    const { code, teamName, queens } = (req.body ?? {}) as Partial<JoinByInviteBody>;
    if (!isText(code) || !isText(teamName)) return res.status(400).json({ Error: 'code and teamName are required' });
    try {
        const result = await inviteService.joinByInvite(req.user!.email, code, teamName.trim(), queens);
        return res.status(201).json(result);
    } catch (error) {
        return sendInviteError(res, error, 'joinByInvite', 'Unable to join this league');
    }
};
