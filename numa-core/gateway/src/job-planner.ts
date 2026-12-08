/**
 * The production planner: one private OpenCode session per job.
 *
 * OpenCode is the only model NUMA has a key for, so it also supplies the
 * planning turns. Each job gets its own session — a job that inherited the
 * user's last chat would plan from the wrong context, and two jobs would
 * overwrite each other's history.
 *
 * A job outlives a provider quota. The planner prompt carries the goal, the
 * tool schemas and the whole history on every step, so when a model refuses
 * (quota, billing, credential) the next one is picked and the same prompt is
 * replayed in a fresh session. Nothing is lost but the chat wrapper, and a
 * twenty-minute job does not die because a free tier ran out mid-way.
 */

import type { PlannerFactory, PlannerSession } from "./jobs.ts";
import type { PlannerCall } from "./planner.ts";
import {
  askJobSession,
  closeJobSession,
  createJobSession,
  isModelFailure,
  rotateModel,
} from "./opencode.ts";

/** A planning turn should be quick; a slow one means the model is wandering. */
const PLANNER_STEP_TIMEOUT_MS = 120_000;

export function openCodePlanner(): PlannerFactory {
  return async (job): Promise<PlannerSession> => {
    const title = `NUMA job: ${job.goal.slice(0, 60)}`;
    let sessionId = await createJobSession(title);

    const call: PlannerCall = async (prompt, signal) => {
      const options = {
        ...(signal ? { signal } : {}),
        timeoutMs: PLANNER_STEP_TIMEOUT_MS,
      };
      try {
        return await askJobSession(sessionId, prompt, options);
      } catch (error) {
        if (!isModelFailure(error) || !rotateModel()) throw error;
        await closeJobSession(sessionId).catch(() => {});
        sessionId = await createJobSession(title);
        return await askJobSession(sessionId, prompt, options);
      }
    };

    return {
      call,
      close: () => closeJobSession(sessionId).catch(() => {}),
    };
  };
}
