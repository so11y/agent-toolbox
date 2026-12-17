import { createInterface } from 'node:readline';
import { isMainEntry } from '../../../shared/worker/cli.mjs';
import { createTranscript, summarize } from '../../../shared/worker/result.mjs';
import { workerProxyEnv, proxyRedactor } from '../../../shared/worker/windows-proxy.mjs';
import { acquireSlot, rememberSession } from '../../../shared/worker/state.mjs';
import { bindCodexTurn } from '../scripts/codex-turn.mjs';
import { buildGeminiInvocation, geminiAdapter } from './gemini-adapter.mjs';
import { spawnAgy } from './spawn-agy.mjs';
import { createProbe } from '../scripts/retrieval-probe.mjs';

// Private to the bound Windows Worker. Exiting it also closes the Job handle,
// including on a broken parent pipe or while a descendant holds AGY's pipes.
export function serveTask(validateRequest) {
  if (!isMainEntry(new URL('./run-gemini.mjs', import.meta.url).href) ||
      process.env.CODEX_GEMINI_CHILD !== 'worker' || !process.send) throw new Error('Internal Worker only.');
  const env = { ...process.env, CODEX_GEMINI_CHILD: 'agy' };
  let binding, child, session, active, round;
  let closing = false, stopped = false;

  function end(message, code) {
    if (stopped) return;
    stopped = true;
    clearInterval(active?.timer);
    if (!process.connected) process.exit(1);
    process.send(message, () => process.exit(code));
  }
  function fail(error) {
    end({ type: 'failure', reason: error.message }, 1);
  }
  function send(message) {
    if (!process.connected) process.exit(1);
    process.send({ ...message, round }, error => { if (error) process.exit(1); });
  }

  function consume(result, event) {
    if (!event?.event || typeof event.event !== 'string') throw new Error('Invalid AGY event.');
    for (const id of [event.conversation_id, event.step_update?.conversation_id, event.result?.conversation_id]) {
      if (id == null) continue;
      if (typeof id !== 'string' || !id || /^-|\s/.test(id) || (session && session !== id)) {
        throw new Error('missing_or_changed_session');
      }
      session = id;
    }
    const error = geminiAdapter.consume(result, event, data => {
      if (active.probe) data.retrieval = active.probe(data, event.step_update);
      send({ type: 'activity', ...data });
    }, active.invocation.cwd, active.invocation.addDir, active.invocation.checkCommands, active.invocation.skillFiles);
    active.complete = result.completed;
    return error;
  }

  function receive(line, diagnostic, redact) {
    if (stopped || !line.trim()) return;
    if (diagnostic && geminiAdapter.isModelAtCapacityText(line)) throw new Error('model_at_capacity');
    if (!active) {
      if (!diagnostic) throw new Error('Unexpected AGY output after result.');
      return;
    }
    const { transcript, invocation, started, timer } = active;
    active.lastActivity = Date.now();
    if (diagnostic) {
      active.stderr = (active.stderr + line + '\n').slice(-4000);
      return;
    }
    const count = transcript.events;
    const error = transcript.push(line);
    if (geminiAdapter.isModelAtCapacityText(error)) throw new Error('model_at_capacity');
    if (count === transcript.events) throw new Error('Malformed AGY output.');
    if (!active.complete) return;
    binding.check();
    if (stopped) return;
    clearInterval(timer);
    const parsed = transcript.finish();
    parsed.events = transcript.events;
    parsed.idleMs = 0;
    const result = summarize(invocation, parsed, {
      live: true, durationMs: Date.now() - started, stderr: active.stderr
    });
    if (result.ok && (!parsed.sessionId || parsed.sessionId !== session)) throw new Error('missing_or_changed_session');
    if (result.ok) rememberSession('gemini', invocation, session);
    result.usage = parsed.usage;
    active = undefined;
    send({ type: 'result', result: geminiAdapter.finalize(result, invocation, redact) });
  }

  function launch(invocation) {
    // acquireSlot releases on the dedicated Worker's exit, even on cancellation.
    acquireSlot('gemini');
    const childEnv = workerProxyEnv(env);
    const redact = proxyRedactor(childEnv);
    child = spawnAgy(invocation.command, invocation.args, {
      cwd: invocation.cwd, env: childEnv, windowsHide: true, stdio: 'pipe'
    });
    child.once('spawn', () => send({ type: 'activity', agyStarts: 1, agyReuses: 0 }));
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('exit', code => {
      if (!closing) fail(new Error('AGY exited unexpectedly (' + code + '). Inspect partial edits.'));
      else if (code !== 0) fail(new Error('AGY shutdown failed (' + code + '). Inspect partial edits.'));
    });
    child.once('close', code => {
      // A clean exit still has to drain the output streams before handoff.
      end({ type: 'closed', exitCode: code }, 0);
    });
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on('error', fail);
      lines.on('line', line => {
        const diagnostic = stream === child.stderr;
        try { receive(diagnostic ? redact(line) : line, diagnostic, redact); } catch (error) { fail(error); }
      });
    }
    child.stdout.once('close', () => {
      if (!closing) fail(new Error('AGY output closed unexpectedly. Inspect partial edits.'));
    });
  }

  function request(message) {
    if (stopped) return;
    binding.check();
    if (stopped) return;
    if (active || closing) throw new Error('Wait for the current Gemini result.');
    if (message.type === 'close' && child) {
      closing = true;
      child.stdin.end();
      return;
    }
    if (message.type !== 'request' || !Number.isSafeInteger(message.round) || message.round < 1) {
      throw new Error('Invalid task request.');
    }
    const options = message.request;
    validateRequest(options);
    const { mode, sessionId, prompt, taskAction } = options;
    if (child || options.workflowMode !== 'collaborate' || !['plan', 'execute'].includes(taskAction) ||
        options.capacityThreshold !== 1 || options.progress !== true || !options.outputSchema ||
        options.model || (taskAction === 'plan' ? options.effort !== 'medium' : options.effort != null) ||
        options.dryRun || (mode !== 'resume' && sessionId !== undefined) ||
        typeof prompt !== 'string' || !prompt.trim()) throw new Error('Expected one collaborative request.');
    const invocation = buildGeminiInvocation(options, env);
    session = invocation.sessionId;
    launch(invocation);
    round = message.round;
    const started = Date.now();
    const transcript = createTranscript(consume);
    const probe = createProbe(message.retrievalKey, [invocation.cwd, ...(invocation.addDir ?? [])]);
    active = { invocation, transcript, started, lastActivity: started, stderr: '', probe };
    active.timer = setInterval(() => {
      send({ type: 'activity', events: transcript.events, toolCalls: transcript.toolCalls, toolFailures: transcript.toolFailures,
        elapsedMs: Date.now() - started, idleMs: Date.now() - active.lastActivity });
    }, 60000);
    // Process queued disconnects and cancellation after synchronous Windows shell probes.
    setImmediate(() => {
      binding.check();
      if (stopped || !process.connected) return;
      child.stdin.write(invocation.stdinPayload, 'utf8');
    });
  }

  process.once('disconnect', () => process.exit(1));
  process.on('error', fail);
  try { binding = bindCodexTurn(process.argv.slice(2), () => fail(new Error('user_interrupt'))); }
  catch (error) { return fail(error); }
  process.on('message', message => {
    if (message?.type === 'cancel') process.exit(1);
    try { request(message); } catch (error) { fail(error); }
  });
}
