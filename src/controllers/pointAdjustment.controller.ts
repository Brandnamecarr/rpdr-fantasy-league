import { Response } from 'express';
import * as pointAdjustmentService from '../services/pointAdjustment.service';
import { AuthRequest, CreatePointAdjustmentBody, UndoPointAdjustmentBody } from '../types/api-types';
import logger from '../util/logger/LoggerImpl';

const MAX_REASON_LENGTH = 200;
// Doc: Far above any real score; keeps totals inside Postgres's INTEGER range.
const MAX_POINTS = 1000;

// Doc: Maps the service's error codes to a status and message (#173).
const ADJUSTMENT_ERRORS: Record<string, [number, string]> = {
    LEAGUE_NOT_FOUND: [404, 'League not found, or its season is closed'],
    ADJUSTMENT_NOT_FOUND: [404, 'Adjustment not found'],
    NOT_OWNER: [403, 'Only the league owner can adjust points'],
    NOT_A_MEMBER: [403, "Only the league's members can see its point adjustments"],
    UNKNOWN_QUEEN: [400, "Every queen must be from this league's franchise and season"],
    ALREADY_UNDONE: [409, 'This adjustment was already undone'],
};

const sendAdjustmentError = (res: Response, error: unknown, fn: string, fallback: string) => {
    const known = ADJUSTMENT_ERRORS[error instanceof Error ? error.message : ''];
    if (known) return res.status(known[0]).json({ Error: known[1] });
    logger.error(`PointAdjustment.Controller.ts: ${fn}() - unexpected error`, { error });
    return res.status(500).json({ Error: fallback });
};

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;

// Doc: Adjusts points for queens in the caller's league. Owner only. points is per queen and may be negative.
// Doc: Route: POST /leagueOps/createPointAdjustment, body {leagueId, reason, queens, points}
// Doc: Returns: 201 {adjustment, rosters} (rosters: only the ones changed); 400 bad body or unknown queen; 403; 404
export const createPointAdjustment = async (req: AuthRequest<CreatePointAdjustmentBody>, res: Response) => {
    const { leagueId, reason, queens, points } = (req.body ?? {}) as Partial<CreatePointAdjustmentBody>;
    if (!isId(leagueId)) return res.status(400).json({ Error: 'leagueId is required' });
    if (typeof reason !== 'string' || reason.trim() === '' || reason.trim().length > MAX_REASON_LENGTH) {
        return res.status(400).json({ Error: `Enter a reason of up to ${MAX_REASON_LENGTH} characters` });
    }
    if (!Array.isArray(queens) || queens.length === 0 || !queens.every(q => typeof q === 'string' && q.trim() !== '')
        || new Set(queens).size !== queens.length) {
        return res.status(400).json({ Error: 'Pick at least one queen, each only once' });
    }
    if (typeof points !== 'number' || !Number.isInteger(points) || points === 0 || Math.abs(points) > MAX_POINTS) {
        return res.status(400).json({ Error: `Points must be a whole number from -${MAX_POINTS} to ${MAX_POINTS}, and not 0` });
    }
    try {
        const result = await pointAdjustmentService.createPointAdjustment(req.user!.email, leagueId, reason.trim(), queens, points);
        return res.status(201).json(result);
    } catch (error) {
        return sendAdjustmentError(res, error, 'createPointAdjustment', 'Unable to adjust points');
    }
};

// Doc: Undoes an adjustment. Owner only, once.
// Doc: Route: POST /leagueOps/undoPointAdjustment, body {adjustmentId}
// Doc: Returns: 200 {adjustment, rosters}; 400; 403; 404; 409 already undone
export const undoPointAdjustment = async (req: AuthRequest<UndoPointAdjustmentBody>, res: Response) => {
    const { adjustmentId } = (req.body ?? {}) as Partial<UndoPointAdjustmentBody>;
    if (!isId(adjustmentId)) return res.status(400).json({ Error: 'adjustmentId is required' });
    try {
        const result = await pointAdjustmentService.undoPointAdjustment(req.user!.email, adjustmentId);
        return res.status(200).json(result);
    } catch (error) {
        return sendAdjustmentError(res, error, 'undoPointAdjustment', 'Unable to undo this adjustment');
    }
};

// Doc: Lists a league's adjustments, newest first. Members only. Works for archived leagues too.
// Doc: Route: GET /leagueOps/getPointAdjustments?leagueId= (for an archived league, its originalLeagueId)
// Doc: Returns: 200 PointAdjustment[] with scores; 400; 403; 404
export const getPointAdjustments = async (req: AuthRequest, res: Response) => {
    const leagueId = Number(req.query.leagueId);
    if (!isId(leagueId)) return res.status(400).json({ Error: 'leagueId is required' });
    try {
        const result = await pointAdjustmentService.getPointAdjustments(req.user!.email, leagueId);
        return res.status(200).json(result);
    } catch (error) {
        return sendAdjustmentError(res, error, 'getPointAdjustments', 'Unable to load point adjustments');
    }
};
