import path from 'node:path';
import { parseTranscript } from '../../../shared/worker/result.mjs';
import { normalizeRequest, reviewTarget } from '../../../shared/worker/request.mjs';
import { buildPrompt } from '../../../shared/worker/prompt.mjs';
import { isModelAtCapacityText } from '../scripts/provider-status.mjs';
import { toolActivity } from './tool-activity.mjs';
import { trackRetries } from '../scripts/activity.mjs';

export { isModelAtCapacityText };

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

const RECURSION_DENY_RULES = [
  'command(codex)',
  'command(agy)',
  'command(regex:.*run-codex\\.mjs.*)',
  'command(regex:.*run-gemini\\.mjs.*)'
];

const GIT_OUTPUT_DENY = 'command(regex:^git[ \\t].*[ \\t]--(output|ext-diff|textconv|exec-path).*$)';
// On Windows a literal command rule only matches the full line, without arguments.
const AGENT_CLI_DENY = 'command(regex:^(agy|codex)(\\.(exe|cmd|bat|ps1))?([ \\t]+.*)?$)';
const READ_ONLY_RULES = [
  '- This task is read-only. Do not modify files or run commands that change local or remote state. Use Git only for inspection. Never change the worktree, index, refs, configuration or remotes.',
  '- Use built-in tools, rg or PowerShell pipelines for read-only workspace queries. Never write via shell. Report denials without retrying.',
  '- Run each Git command directly in its own tool call. Do not wrap commands in `cmd /c` or another shell.'
];

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function dedupe(items) {
  return [...new Set(items)];
}

export function buildReviewPrompt(review = {}, promptText = '') {
  review = reviewTarget(review);
  const parts = [
    'Perform an independent read-only code review. Do not modify any files.'
  ];
  if (review.title) {
    parts.push(`Review title: ${String(review.title).trim()}`);
  }
  if (review.uncommitted) {
    parts.push('Target diff: inspect current uncommitted working-tree and staged changes (use `git status`, `git diff`, and `git diff --cached`).');
  } else if (review.base) {
    const base = String(review.base).trim();
    parts.push(`Target diff: inspect changes against base ref \`${base}\` (use \`git diff ${base}...HEAD\` and \`git log --oneline ${base}..HEAD\`).`);
  } else if (review.commit) {
    const commit = String(review.commit).trim();
    parts.push(`Target diff: inspect commit \`${commit}\` (use \`git show ${commit}\`).`);
  }

  if (promptText) {
    parts.push(`Review focus:\n${promptText}`);
  }
  parts.push('Report concrete findings with exact file paths, line numbers, severity, and reproduction/impact. Skip pure style nits unless they hide bugs.');
  return parts.join('\n\n');
}

export function buildSessionSettings({
  readOnly,
  keepMcp = false,
  allowCommands = [],
  denyRules = [],
  sandbox = true
}) {
  // Headless terminal approval is independent of file tools. Shell commands
  // can still write, so retain the read-only prompt and workflow drift check.
  const allow = readOnly ? ['command(*)'] : normalizeStringList(allowCommands);
  const deny = [...RECURSION_DENY_RULES];
  if (readOnly) {
    deny.push('write_file(*)', 'edit_file(*)', GIT_OUTPUT_DENY, AGENT_CLI_DENY);
  }
  if (!keepMcp) {
    deny.push('mcp(*)');
  }
  deny.push(...normalizeStringList(denyRules));

  const permissions = {};
  if (allow.length) permissions.allow = dedupe(allow);
  if (deny.length) permissions.deny = dedupe(deny);

  const settings = {
    notifications: false,
    disableSlashCommands: true,
    artifactReviewPolicy: 'always-proceed',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: Boolean(sandbox),
    permissions
  };

  if (!readOnly) {
    // Allow build/test commands in execute mode while keeping Deny > Ask > Allow active.
    settings.toolPermission = 'always-proceed';
  }

  return settings;
}

export function buildGeminiInvocation(options = {}, env = process.env) {
  const { mode, cwd, effort, keepSkills, rawPrompt, readOnly, review, sessionId, capacityThreshold } =
    normalizeRequest(options, 'gemini', EFFORTS, null);
  const keepMcp = Boolean(options.keepMcp);
  const sandbox = options.sandbox !== false;

  const body = mode === 'review'
    ? buildReviewPrompt(review, String(options.prompt ?? '').trim())
    : options.prompt;
  const userPrompt = buildPrompt(body, {
    rawPrompt, keepSkills, readOnly, briefChecks: true, delegated: options.workflowMode === 'delegate', extraRules: readOnly ? READ_ONLY_RULES : []
  });

  const settings = buildSessionSettings({
    readOnly,
    keepMcp,
    allowCommands: options.allowCommands,
    denyRules: options.denyRules,
    sandbox
  });

  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--print-timeout', '0s',
    '--disable-slash-commands'
  ];
  // Writable calls and follow-ups keep the selected AGY variant.
  if (effort !== null) args.push('--effort', effort);

  if (sandbox) {
    args.push('--sandbox');
  }

  if (!readOnly) {
    args.push('--mode', 'accept-edits');
  }

  if (options.model) {
    args.push('--model', String(options.model));
  }

  if (sessionId) {
    args.push('--conversation', sessionId);
  }

  if (Array.isArray(options.addDir)) {
    for (const dir of options.addDir) {
      if (dir) args.push('--add-dir', path.resolve(dir));
    }
  }

  if (options.outputSchema) {
    const rawSchema = String(options.outputSchema).trim();
    if (rawSchema) {
      const schemaArg = rawSchema.startsWith('{') ? rawSchema : path.resolve(rawSchema);
      args.push('--json-schema', schemaArg);
    }
  }

  args.push('--settings', JSON.stringify(settings));

  const stdinPayload = `${JSON.stringify({
    event: 'user',
    message: { content: userPrompt }
  })}\n`;

  return {
    command: env.AGY_BIN || 'agy',
    args,
    cwd, addDir: options.addDir, checkCommands: options.checkCommands, skillFiles: options.skillFiles,
    mode,
    effort,
    readOnly,
    settings,
    stdinPrompt: userPrompt,
    stdinPayload,
    sessionId, capacityThreshold, workflowMode: options.workflowMode ?? 'collaborate'
  };
}

const toolSteps = new WeakMap();
function consume(result, event, report, cwd, addDir, checkCommands, skillFiles) {
  result.deniedActions ??= [];
  result.status ??= null;
  result.numTurns ??= null;
  if (event.event === 'init') {
    result.sessionId = event.conversation_id ?? null;
  } else if (event.event === 'step_update' && event.step_update) {
    const step = event.step_update;
    if ((step.tool_info || step.tool_name || toolSteps.get(result)?.calls.has(step.step_index)) &&
        Number.isSafeInteger(step.step_index) && step.step_index >= 0) {
      if (!toolSteps.has(result)) toolSteps.set(result, { calls: new Map(), failures: new Set(), retry: trackRetries() });
      const { calls, failures, retry } = toolSteps.get(result);
      const current = toolActivity(step, cwd, retry, addDir, checkCommands, skillFiles);
      const previous = calls.get(step.step_index);
      if (current.tool === 'other' && previous) current.tool = previous.tool;
      if (current.tool === 'command' && ['test', 'search'].includes(previous?.tool)) current.tool = previous.tool;
      if (current.operation === 'search' && previous?.operation) current.operation = previous.operation;
      for (const key of ['file', 'operation', 'focus', 'plan', 'planTotal', 'planDone', 'gate', 'exitCode', 'matches', 'cause', 'skillIndex']) {
        if (previous?.[key] != null) current[key] ??= previous[key];
      }
      if (current.status === 'failed') failures.add(step.step_index);
      const finished = previous && ['completed', 'failed'].includes(previous.status);
      // AGY may supply the command, terminal state and exit code in separate updates.
      if (current.gate != null) current.tool = 'test';
      if (finished && current.status !== 'failed') current.status = previous.status;
      const changed = !previous || (!finished && Object.keys(current).some(key => current[key] !== previous[key])) ||
        current.gate !== previous.gate || current.exitCode !== previous.exitCode || current.skillIndex !== previous.skillIndex ||
        (current.status === 'failed' && previous.status !== 'failed');
      if (changed) calls.set(step.step_index, current);
      result.toolCalls = calls.size;
      result.toolFailures = failures.size;
      if (changed) report?.({ ...current, toolCalls: calls.size, toolFailures: failures.size });
    }
    result.sessionId ??= step.conversation_id ?? null;
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
      result.streamedMessage = (result.streamedMessage || '') + step.text_delta;
    }
    return step.tool_info?.error?.message;
  } else if (event.event === 'result' && event.result) {
    const data = event.result;
    result.completed = true;
    result.status = data.status ?? null;
    result.failed = Boolean(data.error) || data.status !== 'SUCCESS';
    result.sessionId = data.conversation_id ?? result.sessionId;
    if (typeof data.response === 'string') result.lastMessage = data.response;
    result.structuredOutput = data.structured_output;
    result.usage = data.usage ?? null;
    result.numTurns = data.num_turns ?? null;
    if (Array.isArray(data.denied_actions)) result.deniedActions = data.denied_actions;
    return data.error;
  } else if (event.event === 'error') {
    return event.message;
  }
}

export function parseStreamJsonOutput(stdout) {
  return parseTranscript(consume, stdout);
}

// Match commands inside the Worker before masking. Only the ordinal crosses
// the private transport, so two distinct proxies cannot become the same gate.
function finalize(result, invocation, redact) {
  const commands = invocation.checkCommands;
  const field = result.structuredOutput != null ? 'structuredOutput' : 'lastMessage';
  let report = result[field];
  if (typeof report === 'string' && report.trimStart().startsWith('{')) {
    try { report = JSON.parse(report); } catch { /* workflow validates the response */ }
  }
  if (Array.isArray(report?.checks)) {
    if (commands?.length) result.reportedGates = report.checks.map(check => commands.indexOf(check?.command));
    // Normalize escaped characters in a JSON string before matching proxy URLs.
    if (typeof result[field] === 'string') result[field] = JSON.stringify(report);
  }
  return JSON.parse(JSON.stringify(result, (_, value) => typeof value === 'string' ? redact(value) : value));
}

export const geminiAdapter = {
  provider: 'gemini', build: buildGeminiInvocation, consume, finalize, isModelAtCapacityText
};
