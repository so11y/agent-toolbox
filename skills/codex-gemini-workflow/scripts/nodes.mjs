import { setImmediate } from 'node:timers/promises';
import path from 'node:path';
import { interrupt } from '@langchain/langgraph';
import { beginWrite, reserveWorkspace } from './checkpoints.mjs';
import { activityData, counters, stageMetrics, tokens } from './events.mjs';
import { parseOutput, reportSchema, session, validate, workerSchema } from './contracts.mjs';
import { workerRequest } from './gemini.mjs';
import { workerFailure } from './provider-status.mjs';
import { runWorkerOnce } from './worker-client.mjs';
import { initial, stop } from './state.mjs';
import { allowed, inspectWorkspace, workspaceDigest, workspaces } from './workspace.mjs';

// Compare only exact declared commands. The Worker sends their zero-based
// indices privately. Public diagnostics use one-based numbers, never raw URLs.
function checkGaps(commands, checks, reportedGates, steps) {
  const latest = new Map();
  checks.forEach(({ command, exitCode }, index) => {
    const gate = reportedGates ? reportedGates[index] : commands.indexOf(command);
    if (gate >= 0) latest.set(gate, exitCode);
  });
  const observed = new Map();
  for (const [step, value] of steps ?? []) {
    if (value.gate == null || observed.get(value.gate)?.step >= step) continue;
    observed.set(value.gate, { ...value, step });
  }
  return commands.flatMap((command, gate) => {
    if (commands.indexOf(command) !== gate) return [];
    const label = 'Check #' + (gate + 1);
    const actual = observed.get(gate);
    const code = latest.get(gate);
    if (code == null) return [label + ' was not reported'];
    if (actual && ((actual.exitCode != null && actual.exitCode !== code) || (actual.failed && code === 0))) {
      const evidence = actual.exitCode == null || (actual.failed && actual.exitCode === 0) ? 'failure' : 'exit ' + actual.exitCode;
      return [label + ' reported exit ' + code + ', observed ' + evidence];
    }
    return code === 0 ? [] : [label + ' exited ' + code];
  });
}

// These are the only replayable nodes. No model calls or side effects before
// interrupt. All resume inputs have been verified and claimed by the caller.
export function waitForDesktop(kind) {
  return state => {
    const { task, action, changedFiles, message } = interrupt(kind);
    const resumed = { ...initial(task), stage: kind, changedFiles, message: message ?? '',
      roundsUsed: state.roundsUsed, sessionId: state.sessionId };
    if (action === 'cancel') return { ...resumed, ...stop('cancelled', 'user_interrupt') };
    return resumed;
  };
}

export function createNodes(runtime) {
  const { poll, emit, threadId, turnId } = runtime;
  const worker = runtime.worker ?? runtime.gemini?.run ?? runWorkerOnce;

  // Keep the in-flight operation available for cleanup if LangGraph observes
  // abort first. Each node receives a fresh usage accumulator for this step.
  function node(name, run) {
    return (state, config) => {
      const dispatch = name === 'dispatch';
      const stage = dispatch ? (state.task.action === 'plan' ? 'plan' : 'execute') : name;
      const usage = { gemini: [...state.usage.gemini] };
      const current = { ...state, stage, usage };
      runtime.last = current;
      runtime.active = (async () => {
        poll();
        const round = current.roundsUsed + Number(dispatch);
        const source = dispatch ? 'gemini' : 'workflow';
        const start = Date.now();
        const data = {};
        const activity = value => {
          if (config.signal.aborted) return;
          if (value.tool === 'read' && Number.isSafeInteger(value.skillIndex) && Number.isSafeInteger(value.step) &&
              ['completed', 'failed'].includes(value.status)) {
            const skill = runtime.skillReads?.[value.skillIndex];
            if (skill) {
              skill.steps.set(value.step, value.status);
              skill.status = [...skill.steps.values()].includes('completed') ? 'observed' : 'failed';
            }
          }
          if (value.tool === 'test' && Number.isSafeInteger(value.step) &&
              ['completed', 'failed'].includes(value.status)) {
            const gate = Number.isSafeInteger(value.gate) && value.gate >= 0 &&
              value.gate < current.task.checks?.length ? value.gate : undefined;
            (runtime.testSteps ??= new Map()).set(value.step, {
              gate, failed: value.status === 'failed',
              exitCode: Number.isSafeInteger(value.exitCode) ? value.exitCode : null
            });
          }
          runtime.retrieval?.observe(stage, round, value);
          Object.assign(data, counters(value));
          emit('activity', stage, round, activityData(value), source);
        };
        if (!dispatch) {
          emit('stage_started', stage, round, {}, source);
          poll();
        }
        let update;
        try {
          update = await run(current, config.signal, activity);
          poll();
        } catch (error) {
          emit('stage_failed', stage, round, { elapsedMs: Date.now() - start, cancelled: config.signal.aborted }, source);
          throw error;
        } finally {
          Object.assign(data, counters(update?.workerResult?.result));
          data.elapsedMs = Date.now() - start;
          // A preflight stop or abort before dispatch is not a Gemini request.
          if (!dispatch || usage.gemini.length > state.usage.gemini.length) {
            runtime.stages.push(stageMetrics(stage, round, source, data));
          }
        }
        if (dispatch && !update.workerResult) return { stage, usage, ...update };
        if (update.workerResult) {
          const result = update.workerResult.result;
          data.usage = usage.gemini.at(-1).usage;
          if (['completed', 'failed', 'incomplete', 'model_at_capacity', 'needs_review'].includes(result.outcome)) {
            data.outcome = result.outcome;
          }
        }
        if (stage === 'baseline') data.valid = !update.status;
        if (update.status) data.outcome ??= update.status;
        emit(stage === 'baseline' ? 'baseline_checked' : 'stage_completed', stage, round, data, source);
        return { stage, usage, ...update };
      })();
      return runtime.active;
    };
  }

  return {
    baseline: node('baseline', ({ task }) => {
      const { changedFiles, conflicts, expected } = inspectWorkspace(runtime);
      if (task.baseline && expected !== workspaceDigest(workspaces(task).map(scope => scope.baseline))) {
        return { changedFiles, ...stop('blocked', 'baseline_changed', changedFiles) };
      }
      if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      return { changedFiles, expected };
    }),

    dispatch: node('dispatch', async (state, signal, activity) => {
      const { task, sessionId, roundsUsed, usage, stage } = state;
      if (roundsUsed && !sessionId) throw new Error('Missing Gemini session.');
      if (task.action === 'execute') {
        const reason = reserveWorkspace(runtime);
        if (reason) return stop('blocked', reason);
        const outside = task.paths?.filter(file => !allowed(task, file));
        if (outside?.length) return stop('blocked', 'scope_conflict', outside);
        // Recheck after lock acquisition and any earlier planning phase.
        const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
        if (expected !== state.expected) return { changedFiles, ...stop('blocked', 'workspace_changed') };
        if (conflicts.length) return { changedFiles, ...stop('blocked', 'scope_conflict', conflicts) };
      }
      const request = workerRequest(task, sessionId, state.changedFiles, state.message);
      runtime.skillReads = request.skillFiles?.map(file => ({
        name: path.basename(path.dirname(file)), status: 'unverified', steps: new Map()
      }));
      const round = roundsUsed + 1;
      emit('stage_started', stage, round, { action: request.mode, readOnly: request.readOnly }, 'gemini');
      // Let pending IPC cancellation run after synchronous Git and skill discovery.
      await setImmediate();
      poll();
      const reset = { roundsUsed: round, report: null, workerResult: null };
      runtime.last = { ...state, ...reset };
      if (!request.readOnly) beginWrite(runtime);
      const entry = { stage, round, usage: null };
      usage.gemini.push(entry);
      const response = await worker(request, { threadId, turnId, signal, activity, task, round, retrievalKey: runtime.retrieval?.key });
      runtime.received = response?.result;
      poll();
      const workerResult = validate(response, workerSchema, 'worker');
      entry.usage = tokens(workerResult.result.usage);
      return { ...reset, workerResult };
    }),

    inspect: node('inspect', state => {
      const { task, workerResult, roundsUsed } = state;
      const { result } = workerResult;
      const { sessionId, outcome, error, errors = [], deniedActions = [], abortedReason } = result;
      const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
      const valid = session.safeParse(sessionId).success;
      const update = { changedFiles, expected, sessionId: state.sessionId ?? (valid ? sessionId : null) };
      runtime.last = { ...state, ...update };
      const failure = workerFailure(workerResult, task.action !== 'execute', Boolean(runtime.gemini));
      // Preserve checks on a denied or unsuccessful run without masking transport errors.
      try { update.report = parseOutput(result.structuredOutput ?? result.lastMessage, reportSchema); }
      catch (cause) { if (!failure) throw cause; }
      const { report } = update;
      const gaps = report ? checkGaps(task.checks ?? [], report.checks, result.reportedGates, runtime.testSteps) : [];
      if (report && task.action === 'execute') {
        const failed = report.checks.filter(check => check.exitCode !== 0).length;
        emit('checks_completed', 'checks', roundsUsed,
          { files: changedFiles.length, checks: report.checks.length, failed, gaps: gaps.length }, 'gemini');
      }
      if (!failure || failure === 'needs_review') {
        if (!valid || update.sessionId !== sessionId) return { ...update, ...stop('failed', 'missing_or_changed_session') };
        if (conflicts.length) return { ...update, ...stop('blocked', 'scope_conflict', conflicts) };
      }
      if (failure) {
        const reason = abortedReason || (outcome === 'completed' ? 'worker_error' : outcome) || 'worker_error';
        const unresolved = [error, ...errors, ...deniedActions, ...conflicts, ...gaps].filter(Boolean);
        return { ...update, ...stop(failure, reason, unresolved) };
      }
      if (report.status === 'blocked') return { ...update, ...stop('blocked', 'decision_required', report.questions) };
      if (report.status === 'failed') return { ...update, ...stop('failed', 'gemini_failed') };
      if (gaps.length) return { ...update, ...stop('failed', 'checks_not_passed', gaps) };
      const unverified = runtime.skillReads?.filter(skill =>
        task.requiredSkills?.includes(skill.name) && skill.status !== 'observed');
      if (unverified?.length) {
        return { ...update, ...stop('needs_review', 'skill_read_unverified',
          unverified.map(skill => skill.name + ': ' + skill.status)) };
      }
      if (task.action === 'plan') return { ...update, ...stop('planned', 'app_brief_required') };
      return { ...update, ...stop('completed', 'gemini_completed') };
    })
  };
}
