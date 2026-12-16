// Decode each line once, keeping the final response instead of the full tool transcript.
export function createTranscript(consume) {
  const result = {
    sessionId: null, lastMessage: '', usage: null, errors: [], completed: false, failed: false
  };
  let fallback = '';
  let events = 0;
  return {
    get events() { return events; },
    get toolCalls() { return result.toolCalls; },
    get toolFailures() { return result.toolFailures; },
    push(line) {
      const text = line.trim();
      if (!text) return;
      let event;
      try { event = JSON.parse(text); }
      catch {
        fallback = (fallback + text + '\n').slice(0, 4000);
        return text;
      }
      if (!event || typeof event !== 'object') return;
      events++;
      const error = consume(result, event);
      if (typeof error === 'string' && error) {
        result.errors.push(error);
        return error;
      }
    },
    finish() {
      result.lastMessage = (result.lastMessage || result.streamedMessage || '').trimEnd();
      delete result.streamedMessage;
      result.hasOutput = Boolean(result.lastMessage) || result.structuredOutput != null;
      if (!result.lastMessage) result.lastMessage = fallback.trimEnd();
      return result;
    }
  };
}

export function parseTranscript(consume, stdout) {
  const transcript = createTranscript(consume);
  for (const line of String(stdout ?? '').split(/\r?\n/)) transcript.push(line);
  return transcript.finish();
}

// "ok" describes the CLI exchange. Only the lead can accept the underlying work.
export function summarize(invocation, parsed, { exitCode, durationMs, stderr, error, hits, aborted, live = false }) {
  const { mode, effort, proxy, readOnly, persist } = invocation;
  const { status, sessionId, lastMessage, usage, structuredOutput, numTurns, deniedActions } = parsed;
  const errors = [...parsed.errors];
  if (error) errors.push(error.message);
  if (aborted) errors.push(`Aborted after ${hits} model-at-capacity or rate-limit errors.`);

  let outcome = 'completed';
  if (aborted) outcome = 'model_at_capacity';
  else if (error || (!live && exitCode !== 0) || parsed.failed) outcome = 'failed';
  else if (!parsed.completed || !parsed.hasOutput) outcome = 'incomplete';
  else if (deniedActions?.length || errors.length) outcome = 'needs_review';

  if (outcome === 'incomplete') errors.push('Missing completion event or usable worker output.');
  return {
    ok: outcome === 'completed' || outcome === 'needs_review',
    outcome, mode, effort,
    ...(proxy ? { proxy } : {}),
    readOnly, ...(!live && { exitCode: exitCode ?? 1 }),
    ...(status ? { status } : {}),
    ...(aborted ? { abortedReason: 'model_at_capacity' } : {}),
    ...(hits ? { capacityErrorCount: hits } : {}),
    sessionId: sessionId ?? (invocation.workflowMode ? null : invocation.sessionId),
    ...(persist !== undefined ? { persisted: persist } : {}),
    durationMs, lastMessage, usage,
    ...(parsed.events != null ? { events: parsed.events, idleMs: parsed.idleMs } : {}),
    ...(parsed.toolCalls != null ? { toolCalls: parsed.toolCalls } : {}),
    ...(parsed.toolFailures != null ? { toolFailures: parsed.toolFailures } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(numTurns != null ? { numTurns } : {}),
    ...(deniedActions?.length ? { deniedActions } : {}),
    ...(errors.length ? { errors } : {}),
    ...(stderr.trim() ? { stderr: stderr.trim().slice(0, 4000) } : {})
  };
}
