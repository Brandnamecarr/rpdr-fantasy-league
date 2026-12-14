// Doc: Workflow execution engine. Live per-step status is stored in the WorkflowExecution table (#123), so the
// Doc: admin panel's status polls work whichever server instance they reach. The run itself happens in the
// Doc: process that started it, which writes the row after every step change. WorkflowExecutionResults still
// Doc: gets the completed-record shape (name/started/finished/result) when a run ends. Rows older than
// Doc: EXECUTION_RETENTION_DAYS are pruned by the survey scheduler (pruneOldExecutions).
// Doc: A run whose process dies mid-run (a redeploy) stays 'running' in its row until it is pruned.
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import { getWorkflowDefinition, WORKFLOWS } from '../workflows/workflow.definitions';
import { ExecutionState, OverallStatus, StepState, WorkflowInput } from '../types/domain-types';
import { WorkflowSummary } from '../types/api-types';

export const EXECUTION_RETENTION_DAYS = 7;

// Doc: Writes the execution's current state to its WorkflowExecution row. A failed write is logged and
// Doc: swallowed: it must not crash the detached background runner.
const saveState = async (executionId: string, state: ExecutionState): Promise<void> => {
    try {
        await prisma.workflowExecution.update({
            where: { id: executionId },
            data: {
                steps: state.steps as unknown as Prisma.InputJsonValue,
                overallStatus: state.overallStatus,
                finishedAt: state.finishedAt ?? null,
            },
        });
    } catch (error) {
        logger.error('Workflow.Service.ts: saveState() - failed to write WorkflowExecution row', { executionId, error });
    }
};

// Doc: Runs a workflow's steps in order, saving the state after each change. Stops at the first failing step.
const runWorkflow = async (executionId: string, state: ExecutionState, workflowId: string, input?: WorkflowInput): Promise<void> => {
    const definition = getWorkflowDefinition(workflowId);
    if (!definition) return;

    for (let i = 0; i < definition.steps.length; i++) {
        const step = definition.steps[i];
        state.steps[i].status = 'running';
        await saveState(executionId, state);

        try {
            const result = await step.run(input);
            state.steps[i].status = 'success';
            state.steps[i].result = result ?? undefined;
        } catch (error) {
            state.steps[i].status = 'failed';
            state.steps[i].result = error instanceof Error ? error.message : String(error);
            state.overallStatus = 'failed';
            state.finishedAt = new Date();

            logger.error('Workflow.Service.ts: runWorkflow() - step failed, aborting remaining steps', {
                workflowId,
                workflowName: definition.name,
                stepName: step.name,
                error,
            });

            await saveState(executionId, state);
            await persistResult(definition.name, state.startedAt, state.finishedAt, 'Failed');
            return;
        }
    }

    state.overallStatus = 'completed';
    state.finishedAt = new Date();
    logger.info('Workflow.Service.ts: runWorkflow() - workflow completed', {
        workflowId,
        workflowName: definition.name,
    });

    await saveState(executionId, state);
    await persistResult(definition.name, state.startedAt, state.finishedAt, 'Completed');
};

// Doc: Writes the completed/failed record to WorkflowExecutionResults. Wrapped in try/catch since
// Doc: a DB write failure here must not crash the (already-detached) background runner.
const persistResult = async (name: string, startedAt: Date, finishedAt: Date, result: 'Completed' | 'Failed'): Promise<void> => {
    try {
        await prisma.workflowExecutionResults.create({
            data: { name, startedAt, finishedAt, result },
        });
    } catch (error) {
        logger.error('Workflow.Service.ts: persistResult() - failed to write WorkflowExecutionResults row', { name, result, error });
    }
};

// Doc: Looks up the workflow, creates its WorkflowExecution row (all steps pending), kicks off execution
// Doc: without awaiting it, and returns the generated execution id.
// Doc: Returns undefined if the workflow id doesn't exist. Throws if the row can't be created.
export const startWorkflowExecution = async (workflowId: string, input?: WorkflowInput): Promise<string | undefined> => {
    const definition = getWorkflowDefinition(workflowId);
    if (!definition) return undefined;

    const executionId = randomUUID();
    const state: ExecutionState = {
        workflowName: definition.name,
        steps: definition.steps.map(s => ({ name: s.name, status: 'pending' })),
        overallStatus: 'running',
        startedAt: new Date(),
    };
    await prisma.workflowExecution.create({
        data: {
            id: executionId,
            workflowName: state.workflowName,
            steps: state.steps as unknown as Prisma.InputJsonValue,
            overallStatus: state.overallStatus,
            startedAt: state.startedAt,
        },
    });

    logger.info('Workflow.Service.ts: startWorkflowExecution() - workflow started', {
        workflowId,
        workflowName: definition.name,
        executionId,
    });

    // Fire-and-forget — a failing step is caught inside runWorkflow and must never crash the server.
    runWorkflow(executionId, state, workflowId, input).catch(error => {
        logger.error('Workflow.Service.ts: startWorkflowExecution() - unexpected error running workflow', { workflowId, executionId, error });
    });

    return executionId;
};

// Doc: Returns an execution's state from its WorkflowExecution row, or null if it never existed or was pruned.
export const getExecutionStatus = async (executionId: string): Promise<ExecutionState | null> => {
    const row = await prisma.workflowExecution.findUnique({ where: { id: executionId } });
    if (!row) return null;
    return {
        workflowName: row.workflowName,
        steps: row.steps as unknown as StepState[],
        overallStatus: row.overallStatus as OverallStatus,
        startedAt: row.startedAt,
        ...(row.finishedAt && { finishedAt: row.finishedAt }),
    };
};

// Doc: Deletes WorkflowExecution rows started more than EXECUTION_RETENTION_DAYS ago. Returns how many it deleted.
export const pruneOldExecutions = async (now: Date = new Date()): Promise<number> => {
    const cutoff = new Date(now.getTime() - EXECUTION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { count } = await prisma.workflowExecution.deleteMany({ where: { startedAt: { lt: cutoff } } });
    return count;
};

// Doc: Every registered workflow as the admin panel lists it (#127): id, name, step names in order,
// Doc: and the input fields it needs. GET /admin/workflows returns this, so the web keeps no copy.
export const listWorkflows = (): WorkflowSummary[] =>
    WORKFLOWS.map(w => ({
        id: w.id,
        name: w.name,
        stepNames: w.steps.map(step => step.name),
        requiresInput: (w.inputFields?.length ?? 0) > 0,
        inputFields: w.inputFields ?? [],
    }));
