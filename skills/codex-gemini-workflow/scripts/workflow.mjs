import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Command, MemorySaver } from '@langchain/langgraph';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { bindCodexTurn, interruptMarker } from './codex-turn.mjs';
import { consume, readPause, reserveWorkspace, restorePause, savePause } from './checkpoints.mjs';
import { eventStream, expectsCleanExit, summarizeStages, terminalType } from './events.mjs';
import { parseRequest, planningScope, recoverChecks } from './contracts.mjs';
import { isCapacityError } from './provider-status.mjs';
import { createGeminiTask } from './worker-client.mjs';
import { buildGraph } from './graph.mjs';
import { inspectWorkspace } from './workspace.mjs';
import { initial, resultOf, stop } from './state.mjs';
import { createRetrieval } from './retrieval.mjs';

async function prepareResume(runtime, resume, saver, config) {
  const { task, threadId, directory, last, poll } = runtime;
  const handoff = resume.action === 'execute';
  const saved = readPause(resume, handoff ? { ...runtime, task: planningScope(task) } : runtime);
  if (!saved) return stop('blocked', 'stale_continuation');
  runtime.pendingResume = resume;
  poll();
  const { turnId, writeId, checkpoint, kind } = saved;
  const action = resume.action ?? 'reply';
  if (fs.existsSync(interruptMarker(threadId, turnId)) || runtime.wasInterrupted?.(turnId)) {
    consume(resume, directory);
    return stop('cancelled', 'user_interrupt');
  }
  if (action !== 'cancel') {
    if (handoff && kind !== 'plan_ready') return stop('blocked', 'plan_not_ready');
    if (task.action === 'execute') {
      if (!handoff && !writeId) return stop('blocked', 'unverifiable_write');
      const reason = reserveWorkspace(runtime, writeId);
      if (reason) return stop('blocked', reason);
    }
    const { changedFiles, expected, conflicts } = inspectWorkspace(runtime);
    last.changedFiles = changedFiles;
    if (expected !== checkpoint.channel_values.expected) return stop('blocked', 'stale_continuation');
    if (conflicts.length) return stop('blocked', 'scope_conflict', conflicts);
  }
  await restorePause(saver, config, saved);
  poll();
  if (!consume(resume, directory)) return stop('blocked', 'stale_continuation');
  runtime.pendingResume = undefined;
  return new Command({ resume: { task, action, message: resume.message, changedFiles: last.changedFiles } });
}

export async function runWorkflow(input, options = {}) {
  const start = Date.now();
  const { threadId, turnId, signal: userSignal = new AbortController().signal, check, stderr = process.stderr,
    progress = event => stderr.write(JSON.stringify(event) + '\n') } = options;
  // Transport failures interrupt the active graph invocation.
  const failureSignal = new AbortController();
  const signal = AbortSignal.any([userSignal, failureSignal.signal]);
  const poll = () => { check?.(); signal.throwIfAborted(); };
  const runtime = { ...options, poll, last: initial(), gemini: null, stages: [] };
  let ticket, workerExit;
  function finish(state, { rescan = state.status === 'cancelled' } = {}) {
    runtime.workflowId ??= randomUUID();
    runtime.emit ??= eventStream(runtime.workflowId, progress);
    const result = { ...resultOf(state, workerExit), workflowId: runtime.workflowId,
      mode: runtime.task?.mode, action: runtime.task?.action };
    let scanFailed = false;
    if (runtime.task && rescan) {
      try { result.changedFiles = inspectWorkspace(runtime).changedFiles; }
      catch (cause) {
        scanFailed = true;
        result.unresolved = [...result.unresolved, cause.message];
      }
    }
    if (!state.report) result.checks = recoverChecks(runtime.received);
    if (runtime.skillReads?.length) {
      result.skillReads = runtime.skillReads.map(({ name, status }) => ({ name, status }));
    }
    // Preserve observed exits even when the report is missing or disagrees.
    const observed = [...(runtime.testSteps ?? [])].sort(([a], [b]) => a - b)
      .flatMap(([, row]) => row.gate == null ? [] : [{
        gate: row.gate + 1, exitCode: row.exitCode, failed: row.failed
      }]);
    if (observed.length) result.observedChecks = observed;
    // An activity label can reveal an omitted test, never prove that a gate passed.
    if (runtime.testSteps?.size > result.checks.length) {
      result.testReportGap = { observed: runtime.testSteps.size, reported: result.checks.length };
    }
    result.durationMs = Date.now() - start;
    result.metrics = summarizeStages(runtime.stages);
    if (ticket) result.continuation = ticket;
    runtime.retrieval?.save(result);
    runtime.emit(terminalType(result), state.stage, state.roundsUsed, {
      status: state.status, files: scanFailed ? null : result.changedFiles.length,
      unresolved: result.unresolved.length, elapsedMs: result.durationMs
    });
    return result;
  }

  try {
    if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
    const { task, resume } = parseRequest(input);
    if (!resume) poll();
    if (!isMainEntry(import.meta.url) && !options.worker) {
      throw new Error('Use the desktop workflow to start production providers.');
    }
    runtime.task = task;
    const workflowId = resume?.workflowId ?? randomUUID();
    runtime.workflowId = workflowId;
    runtime.emit = eventStream(workflowId, progress);
    if (task.mode === 'collaborate' && !options.worker) {
      runtime.gemini = createGeminiTask({ threadId, turnId, signal, fail: error => failureSignal.abort(error) });
    }
    const saver = new MemorySaver();
    const config = { configurable: { thread_id: workflowId }, signal, durability: 'sync' };
    const graph = buildGraph(runtime, saver);
    runtime.last = initial(task);
    let entry = runtime.last;
    if (resume) {
      Object.assign(runtime.last, { stage: 'resume', roundsUsed: resume.roundsUsed, sessionId: resume.sessionId });
      entry = await prepareResume(runtime, resume, saver, config);
      poll();
      if (!(entry instanceof Command)) return finish({ ...runtime.last, ...entry });
    }
    // A rejected or replayed ticket must never replace a live progress card.
    if (!options.worker || options.retrievalDirectory) {
      runtime.retrieval = createRetrieval({ task, workflowId, threadId, directory: options.retrievalDirectory,
        expected: runtime.lastExpected });
    }
    runtime.emit('workflow_started', 'workflow', resume?.roundsUsed ?? 0,
      { mode: task.mode, action: task.action, resuming: Boolean(resume),
        planned: resume?.action === 'execute', gates: task.checks?.length ?? 0 });

    const state = await graph.invoke(entry, config);
    runtime.last = state;
    // Do not issue a ticket until both AGY and its Worker have exited cleanly.
    if (runtime.gemini && state.usage.gemini.length) {
      runtime.last = { ...state, stage: 'shutdown' };
      runtime.emit('stage_started', 'shutdown', state.roundsUsed);
    }
    workerExit = await runtime.gemini?.close();
    poll();
    runtime.last = state;
    const kind = state.__interrupt__?.[0]?.value;
    if (kind) {
      const current = inspectWorkspace(runtime);
      poll();
      if (current.expected !== state.expected || current.conflicts.length) {
        return finish({ ...state, changedFiles: current.changedFiles,
          ...stop('blocked', 'workspace_changed', current.conflicts) });
      }
      ticket = await savePause(saver, config, kind, {
        workflowId, task: state.task, threadId, turnId, writeId: runtime.writeId, directory: options.directory,
        root: (task.baseline ?? runtime.readBaseline).root
      });
      poll();
    }
    return finish(state);
  } catch (error) {
    // LangGraph may reject on abort while an adapter still owns a process.
    failureSignal.abort(error);
    await runtime.gemini?.close();
    await runtime.active?.catch(() => {});
    if (ticket) { consume(ticket, options.directory); ticket = undefined; }
    check?.();
    const cause = failureSignal.signal.reason;
    const cancelled = userSignal.aborted || cause?.message === 'user_interrupt';
    if (cancelled && runtime.pendingResume) consume(runtime.pendingResume, options.directory);
    const failure = cancelled ? stop('cancelled', 'user_interrupt') :
      stop(isCapacityError(cause?.message) ? 'model_at_capacity' : 'failed', cause?.message ?? String(cause));
    return finish({ ...runtime.last, ...failure }, { rescan: true });
  } finally {
    for (const lease of runtime.leases ?? []) lease.release();
  }
}

if (isMainEntry(import.meta.url)) {
  // Keep local task data out of inherited LangChain/LangSmith tracing. These
  // changes live only in this dedicated child process.
  for (const key of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2']) {
    delete process.env[key];
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  process.on('message', message => { if (message === 'cancel') cancel(); });
  process.once('disconnect', cancel);
  process.channel?.unref();
  let turn;
  try {
    if (process.env.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
    if (process.argv[2] !== '--desktop') throw new Error('Use @gemini through desktop.mjs.');
    const args = process.argv.slice(3);
    if (!args.length) throw new Error('Pass --codex-turn <thread_id> <turn_id>.');
    turn = bindCodexTurn(args, cancel);
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    const result = await runWorkflow(JSON.parse(raw), {
      threadId: args[1], turnId: args[2], check: turn.check, wasInterrupted: turn.wasInterrupted, signal: controller.signal
    });
    const output = JSON.stringify(result) + '\n';
    if (['cancelled', 'failed', 'model_at_capacity'].includes(result.status)) {
      // Flush the result and close the workflow's kill-on-close Job handle.
      process.stdout.write(output, () => process.exit(1));
    } else process.stdout.write(output);
    if (!expectsCleanExit(result.status)) process.exitCode = 1;
  } catch (error) {
    const workflowId = randomUUID();
    eventStream(workflowId, event => console.error(JSON.stringify(event)))('failed', 'input', 0, { status: 'failed' });
    console.log(JSON.stringify({ workflowId, stage: 'input', status: 'failed', reason: error.message, roundsUsed: 0 }));
    process.exitCode = 1;
  } finally {
    turn?.close();
    if (process.connected) process.disconnect();
  }
}
