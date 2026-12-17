import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { expectsCleanExit, terminalStatuses, terminalType } from './events.mjs';
import { createProgress } from './progress.mjs';
import { serveTerminal } from './terminal.mjs';
export { connect } from './terminal.mjs';
export { snapshot, workspace } from './workspace.mjs';

const cli = fileURLToPath(new URL('./workflow.mjs', import.meta.url));

// Only the desktop caller has live request metadata. Never cache it in a task.
export function launch(requestMeta, task, { card = true, retrieval = true } = {}) {
  if (globalThis.process?.env?.CODEX_GEMINI_CHILD) throw new Error('Nested workflow is forbidden.');
  const { thread_id: threadId, turn_id: turnId } = requestMeta?.['x-codex-turn-metadata'] ?? {};
  if (!threadId || !turnId) throw new Error('Current desktop turn metadata required.');
  const input = JSON.stringify(task);
  const child = spawn('node', [cli, '--desktop', '--codex-turn', threadId, turnId], {
    ...(!retrieval && { env: { ...process.env, GEMINI_RETRIEVAL_STATS: '0' } }),
    cwd: task.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  });
  const roots = [task.baseline?.root ?? task.cwd];
  if (Array.isArray(task.additionalWorkspaces)) {
    for (const scope of task.additionalWorkspaces) roots.push(scope?.baseline?.root);
  }
  const run = observe(child, card ? createProgress(threadId, roots) : undefined);
  child.stdin.end(input, 'utf8');
  return run;
}

// Keep the full result and its single-use credentials local. A terminal summary
// carries the deliverable, verification evidence or decisions, never telemetry.
export function summary(result) {
  const { status, stage, reason, message, questions, changedFiles, checks, unresolved } = result;
  const output = { status };
  if (!expectsCleanExit(status)) Object.assign(output, { stage, reason });
  if (message) output.message = message;
  if (questions?.length) output.questions = questions;
  if (changedFiles?.length) output.changedFiles = changedFiles;
  if (checks?.length) output.checks = checks;
  if (result.skillReads?.length) output.skillReads = result.skillReads;
  if (result.observedChecks && (status !== 'completed' || result.testReportGap)) output.observedChecks = result.observedChecks;
  if (result.testReportGap) output.testReportGap = result.testReportGap;
  if (unresolved?.length && !(reason === 'decision_required' && questions?.length)) {
    // Provider errors can contain a raw tool payload or many repeated attempts.
    // Keep structured workflow decisions, conflicts and missing checks intact.
    if (result.worker && ['needs_review', 'failed', 'model_at_capacity'].includes(status)) {
      const messages = unresolved.map(item => typeof item === 'string' ? item : item?.message);
      output.issues = [...new Set(messages.filter(text => typeof text === 'string').map(text => text.slice(0, 240)))].slice(0, 3);
      if (result.worker.deniedActions?.length) output.permissionDenied = true;
      if (output.issues.length < unresolved.length || messages.some(text => text?.length > 240)) output.moreDetails = true;
    } else output.unresolved = unresolved;
  }
  if (result.continuation) output.canContinue = true;
  return output;
}

// Internal transport observer. No ability to start a model or dispatch work.
export function observe(child, card) {
  const queue = [];
  const { promise: finished, resolve, reject } = Promise.withResolvers();
  finished.catch(() => {}); // A caller may await the terminal event first.
  let pending, last, failure, exitTimer;
  let started = false, closed = false, cancelling = false, stdout = '';
  let progress = { status: 'starting' };

  function deliver(event) {
    if (pending) {
      const resolveEvent = pending;
      pending = undefined;
      resolveEvent(event);
    } else {
      queue.push(event);
    }
  }

  function waitForEvent() {
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(null);
    if (pending) throw new Error('Only one event wait can be active.');
    return new Promise(resolveEvent => { pending = resolveEvent; });
  }

  const lines = createInterface({ input: child.stderr });
  function onLine(line) {
    if (closed || cancelling) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event?.workflowId || !Number.isSafeInteger(event.sequence) || event.sequence <= (last?.sequence ?? 0) ||
        !['workflow', 'gemini'].includes(event.source) ||
        (last && event.workflowId !== last.workflowId)) return;
    last = event;
    if (event.source === 'workflow' && event.data?.status) return; // terminal, released on close
    card?.update(event);
    progress = { status: 'running', stage: event.stage, round: event.round };
    // Only the initial launch and process exit can ever wake a desktop waiter.
    if (!started && event.source === 'workflow' && event.type === 'workflow_started') {
      started = true;
      const cardId = !event.data?.resuming && card?.id;
      deliver(cardId ? { type: 'workflow_started', cardId } : { type: 'workflow_started' });
    }
  }
  function onData(data) { stdout += data; }
  function onError(error) {
    if (closed || failure) return;
    failure = error;
    if (child.pid && child.exitCode === null) child.kill();
    drain();
  }
  // Normal exit drains stdout and stderr before close. Bound the wait for a
  // broken pipe, spawn failure or a descendant holding an inherited handle.
  function drain() {
    exitTimer ??= setTimeout(() => {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        onError(new Error('Workflow pipe disconnected. Inspect partial edits.'));
      }
      child.stdout.destroy();
      child.stderr.destroy();
      onClose(child.exitCode);
    }, 2000);
  }
  function onClose(code) {
    if (closed) return;
    closed = true;
    clearTimeout(exitTimer);
    lines.off('line', onLine);
    lines.close();
    child.stdout.off('data', onData);
    child.off('exit', drain);
    child.off('disconnect', drain);
    for (const pipe of [child.stdout, child.stderr]) pipe.off('close', drain);
    child.off('close', onClose);
    for (const stream of [child, child.stdin, child.stdout, lines]) stream.off('error', onError);
    let result;
    try { result = JSON.parse(stdout); } catch { /* no complete result */ }
    if (!terminalStatuses.includes(result?.status) || failure || (expectsCleanExit(result.status) && code !== 0) ||
        (last && result.workflowId !== last.workflowId)) {
      const error = failure ?? new Error('Workflow stopped without a valid result (exit ' + code + '). Inspect partial edits.');
      reject(error);
      result = { status: 'failed', stage: last?.stage ?? 'input', roundsUsed: last?.round ?? 0 };
    } else {
      if (cancelling && result.status !== 'cancelled') {
        result = { status: 'cancelled', reason: 'user_interrupt', abortedReason: 'user_interrupt',
          workflowId: result.workflowId, stage: result.stage, roundsUsed: result.roundsUsed, changedFiles: result.changedFiles,
          durationMs: result.durationMs, metrics: result.metrics, usage: result.usage,
          checks: result.checks, observedChecks: result.observedChecks, testReportGap: result.testReportGap,
          skillReads: result.skillReads };
      }
      resolve({ code, result });
    }
    // Wait for stdout and process cleanup before releasing the terminal event.
    const type = terminalType(result);
    const terminal = last?.source === 'workflow' && last.type === type && last.data?.status === result.status ? last : {
      workflowId: result.workflowId ?? last?.workflowId ?? randomUUID(), sequence: (last?.sequence ?? 0) + 1,
      source: 'workflow', type, stage: result.stage, round: result.roundsUsed,
      timestamp: new Date().toISOString(), data: { status: result.status }
    };
    progress = { status: result.status, stage: result.stage, round: result.roundsUsed };
    card?.update(terminal, result);
    deliver({ type, data: { status: result.status } });
    stdout = '';
  }
  lines.on('line', onLine);
  child.stdout.setEncoding('utf8').on('data', onData);
  for (const stream of [child, child.stdin, child.stdout, lines]) stream.on('error', onError);
  child.once('exit', drain);
  child.once('disconnect', drain);
  for (const pipe of [child.stdout, child.stderr]) pipe.once('close', drain);
  child.once('close', onClose);
  return {
    finished, waitForEvent,
    get cardId() { return card?.id; },
    progress() { return { ...progress }; },
    cancel() {
      if (closed || cancelling) return;
      cancelling = true;
      queue.length = 0;
      if (child.connected) child.send('cancel', error => { if (error && !closed) child.kill(); });
      else child.kill();
    }
  };
}

if (globalThis.process?.argv && isMainEntry(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--terminal') throw new Error('Use desktop.mjs --terminal.');
  await serveTerminal(launch, summary);
}
