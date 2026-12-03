import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = new Set(['analyze', 'execute', 'review', 'resume']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max']);
const DEFAULT_EFFORT = { analyze: 'medium', review: 'high', execute: 'max', resume: 'max' };
const DEFAULT_CAPACITY_THRESHOLD = 2;
const MODEL_CAPACITY_RE = /selected model is at capacity\b/i;
const BLOCKED_RECURSIVE_SKILLS = ['codex-worker', 'claude-consult', 'claude-web'];
const BLOCKED_SKILLS_CONFIG = `skills.config=[${BLOCKED_RECURSIVE_SKILLS.map((name) => `{name="${name}",enabled=false}`).join(',')}]`;

export function buildWorkerPreamble(keepSkills = true) {
  const skillRules = keepSkills
    ? [
        '- Priority order: (1) explicit goals, scope, constraints, and decisions in this prompt > (2) repository AGENTS.md > (3) installed or repository skills (SKILL.md).',
        '- You may discover, read, and apply relevant non-recursive skills (SKILL.md) to guide execution and self-checks, but never let a skill widen scope or override decisions in this prompt.'
      ]
    : [
        '- Follow engineering rules in the repository AGENTS.md, but never discover, read, load, or apply any skills (host, repository, or bundled SKILL.md files).',
        '- If AGENTS.md or repository docs instruct using a skill (such as decision-lock, audit-refactor-project, tidy-code, concise-plan-docs, or code-analysis), that skill belongs strictly to the calling agent, not to you. Follow only the concrete constraints given in this prompt.'
      ];
  return [
    'Worker execution rules:',
    '- Execute only the assigned task within the stated goals, scope, and command boundaries.',
    ...skillRules,
    '- Never invoke recursive delegation skills (such as codex-worker, claude-consult, or claude-web) or delegate to other agents.',
    '- Do not widen scope, redesign unrelated code, or perform unrequested refactors.',
    '- Self-check before finishing: review your own diff and run the relevant verification commands (or state clearly why verification was not run).',
    '- If a requirement is ambiguous, conflicts with AGENTS.md or existing code, or requires a product/architecture decision outside your brief, stop and report the conflict and options back to the caller instead of guessing.',
    '- Report concise, concrete facts: what changed (exact file paths and key symbols), commands run and exit codes, self-check findings, and any blockers or open questions.'
  ].join('\n');
}

export const WORKER_PREAMBLE = buildWorkerPreamble(true);

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function readExistingDeveloperInstructions(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return '';
  const raw = fs.readFileSync(configPath, 'utf8');
  const firstTableIdx = raw.search(/^\s*\[/m);
  const topLevel = firstTableIdx === -1 ? raw : raw.slice(0, firstTableIdx);

  const match = topLevel.match(/^\s*developer_instructions\s*=\s*/m);
  if (!match) return '';
  const rest = topLevel.slice(match.index + match[0].length);

  if (rest.startsWith("'''")) {
    const end = rest.indexOf("'''", 3);
    if (end === -1) return '';
    return rest.slice(3, end).replace(/^\r?\n/, '').trim();
  }
  if (rest.startsWith('"""')) {
    const end = rest.indexOf('"""', 3);
    if (end === -1) return '';
    return rest.slice(3, end).replace(/^\r?\n/, '').trim();
  }
  if (rest.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        try {
          return JSON.parse(rest.slice(0, i + 1)).trim();
        } catch {
          return rest.slice(1, i).trim();
        }
      }
    }
    return '';
  }
  if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    return end === -1 ? '' : rest.slice(1, end).trim();
  }
  return '';
}

export function discoverConfigSuppressions(codexHome, { keepPlugins = false, keepMcp = false } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return [];
  const raw = fs.readFileSync(configPath, 'utf8');
  const overrides = [];
  const seen = new Set();

  if (!keepPlugins) {
    for (const match of raw.matchAll(/^\s*\[plugins\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) {
      const key = match[1];
      const expr = `plugins.${key}.enabled=false`;
      if (!seen.has(expr)) {
        seen.add(expr);
        overrides.push(expr);
      }
    }
  }

  if (!keepMcp) {
    for (const match of raw.matchAll(/^\s*\[mcp_servers\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) {
      const key = match[1];
      const expr = `mcp_servers.${key}.enabled=false`;
      if (!seen.has(expr)) {
        seen.add(expr);
        overrides.push(expr);
      }
    }
  }

  return overrides;
}

export function buildPrompt(prompt, { rawPrompt = false, keepSkills = true } = {}) {
  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('prompt is required and must be non-empty.');
  return rawPrompt ? text : `${buildWorkerPreamble(keepSkills)}\n\n---\n\n${text}`;
}

export function buildCodexInvocation(options = {}, env = process.env) {
  const mode = options.mode || 'analyze';
  if (!MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${[...MODES].join(', ')}.`);
  }
  if (options.dangerouslyBypass) {
    throw new Error('dangerouslyBypass is disabled in codex-worker.');
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  const effort = options.effort || DEFAULT_EFFORT[mode];
  if (!EFFORTS.has(effort)) {
    throw new Error(`Invalid effort "${effort}". Expected one of: ${[...EFFORTS].join(', ')}.`);
  }

  const persist = mode === 'resume' ? true : Boolean(options.persist);
  const keepSkills = options.keepSkills !== false;
  const rawPrompt = Boolean(options.rawPrompt);
  const codexHome = resolveCodexHome(env);
  const existingDeveloperInstructions = readExistingDeveloperInstructions(codexHome);
  const reviewPromptText = mode === 'review' ? String(options.prompt ?? '').trim() : '';
  const review = mode === 'review' ? (options.review || {}) : {};
  const reviewTargetCount = mode === 'review'
    ? [Boolean(review.uncommitted), Boolean(review.base), Boolean(review.commit)].filter(Boolean).length
    : 0;
  if (reviewTargetCount > 1) {
    throw new Error('review accepts at most one of uncommitted, base, or commit.');
  }
  const hasExplicitReviewTarget = reviewTargetCount === 1;
  const inlineReviewFocus = mode === 'review' && hasExplicitReviewTarget && reviewPromptText
    ? `Review focus:\n${reviewPromptText}`
    : '';
  const preamble = rawPrompt ? '' : buildWorkerPreamble(keepSkills);
  const mergedDeveloperInstructions = [
    existingDeveloperInstructions,
    preamble,
    inlineReviewFocus
  ].filter(Boolean).join('\n\n');

  const args = ['exec'];

  if (mode === 'resume') {
    args.push('resume');
  } else if (mode === 'review') {
    args.push('review');
  }

  // Common isolation flags (non-recursive skills enabled by default; keepSkills: false enables strict no-skills mode)
  args.push('--json');
  args.push('--disable', 'hooks');
  if (keepSkills) {
    args.push('-c', BLOCKED_SKILLS_CONFIG);
  } else {
    args.push('--enable', 'skip_host_skill_discovery');
    args.push('-c', 'skills.include_instructions=false');
    args.push('-c', 'suppress_unstable_features_warning=true');
  }
  args.push('-c', 'notify=[]');
  args.push('-c', `model_reasoning_effort="${effort}"`);
  if (preamble || inlineReviewFocus) {
    args.push('-c', `developer_instructions=${JSON.stringify(mergedDeveloperInstructions)}`);
  }

  for (const expr of discoverConfigSuppressions(codexHome, {
    keepPlugins: Boolean(options.keepPlugins),
    keepMcp: Boolean(options.keepMcp)
  })) {
    args.push('-c', expr);
  }

  if (options.model) {
    args.push('-m', String(options.model));
  }

  if (mode === 'analyze' || mode === 'execute') {
    const sandbox = mode === 'analyze' ? 'read-only' : 'workspace-write';
    args.push('-s', sandbox);
    args.push('-C', cwd);
    if (Array.isArray(options.addDir)) {
      for (const dir of options.addDir) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }
  } else if (mode === 'review') {
    args.push('-c', 'sandbox_mode="read-only"');
    if (review.uncommitted) args.push('--uncommitted');
    else if (review.base) args.push('--base', String(review.base));
    else if (review.commit) args.push('--commit', String(review.commit));
    else if (!reviewPromptText) args.push('--uncommitted');
    if (review.title) args.push('--title', String(review.title));
  }

  if (options.worktree) args.push('--worktree');
  if (!persist) args.push('--ephemeral');
  if (options.skipGitRepoCheck !== false && mode !== 'review') {
    args.push('--skip-git-repo-check');
  }
  if (options.outputSchema) {
    args.push('--output-schema', path.resolve(options.outputSchema));
  }

  let stdinPrompt = null;
  if (mode === 'resume') {
    const sessionId = String(options.sessionId || '').trim();
    if (!sessionId || sessionId === '--last') {
      throw new Error('resume mode requires an explicit sessionId (never --last).');
    }
    stdinPrompt = buildPrompt(options.prompt, { rawPrompt, keepSkills });
    args.push(sessionId, '-');
  } else if (mode === 'review') {
    if (reviewPromptText && !hasExplicitReviewTarget) {
      stdinPrompt = buildPrompt(reviewPromptText, { rawPrompt, keepSkills });
      args.push('-');
    }
  } else {
    stdinPrompt = buildPrompt(options.prompt, { rawPrompt, keepSkills });
    args.push('-');
  }

  return {
    command: env.CODEX_BIN || 'codex',
    args,
    cwd,
    mode,
    effort,
    persist,
    stdinPrompt,
    capacityThreshold: Number.isInteger(options.capacityThreshold) && options.capacityThreshold >= 1
      ? options.capacityThreshold
      : DEFAULT_CAPACITY_THRESHOLD
  };
}

function extractErrorTextFromLine(line, isStdout) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (isStdout) {
    try {
      const event = JSON.parse(trimmed);
      if (event.type === 'error' && typeof event.message === 'string') return event.message;
      if (event.type === 'turn.failed' && typeof event.error?.message === 'string') return event.error.message;
      if (event.type === 'item.completed' && event.item?.type === 'error' && typeof event.item.message === 'string') {
        return event.item.message;
      }
      return null;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && MODEL_CAPACITY_RE.test(text);
}

export function parseJsonlOutput(stdout) {
  let sessionId = null;
  let lastMessage = '';
  let usage = null;
  const errors = [];
  const nonJsonLines = [];

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      nonJsonLines.push(line);
      continue;
    }
    if (event.type === 'thread.started' && event.thread_id) {
      sessionId = event.thread_id;
    } else if (event.type === 'item.completed' && event.item) {
      if (event.item.type === 'agent_message' && typeof event.item.text === 'string') {
        lastMessage = event.item.text;
      } else if (event.item.type === 'error' && event.item.message) {
        errors.push(event.item.message);
      }
    } else if (event.type === 'turn.completed' && event.usage) {
      usage = event.usage;
    } else if (event.type === 'error' && event.message) {
      errors.push(event.message);
    } else if (event.type === 'turn.failed' && event.error?.message) {
      errors.push(event.error.message);
    }
  }

  if (!lastMessage && nonJsonLines.length) {
    lastMessage = nonJsonLines.join('\n');
  }

  return { sessionId, lastMessage, usage, errors };
}

function killProcessTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore'
    });
  } else {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 2000).unref();
  }
}

export async function runCodex(options = {}, env = process.env) {
  const invocation = buildCodexInvocation(options, env);
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: invocation.mode,
      effort: invocation.effort,
      persisted: invocation.persist,
      cwd: invocation.cwd,
      command: invocation.command,
      args: invocation.args,
      stdinPrompt: invocation.stdinPrompt
    };
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let stdoutCapacityHits = 0;
    let stderrCapacityHits = 0;
    let capacityAborted = false;
    let settled = false;

    const checkCapacityLine = (line, isStdout) => {
      if (settled || capacityAborted) return;
      const errText = extractErrorTextFromLine(line, isStdout);
      if (!isModelAtCapacityText(errText)) return;
      if (isStdout) stdoutCapacityHits += 1;
      else stderrCapacityHits += 1;
      if (Math.max(stdoutCapacityHits, stderrCapacityHits) >= invocation.capacityThreshold) {
        capacityAborted = true;
        killProcessTree(child);
      }
    };

    const consumeLines = (chunk, isStdout) => {
      const combined = (isStdout ? stdoutLineBuf : stderrLineBuf) + chunk;
      const lines = combined.split(/\r?\n/);
      const tail = lines.pop() ?? '';
      if (isStdout) stdoutLineBuf = tail;
      else stderrLineBuf = tail;
      for (const line of lines) checkCapacityLine(line, isStdout);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      consumeLines(chunk, true);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      consumeLines(chunk, false);
    });

    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (stdoutLineBuf) checkCapacityLine(stdoutLineBuf, true);
      if (stderrLineBuf) checkCapacityLine(stderrLineBuf, false);
      const parsed = parseJsonlOutput(stdout);
      const errors = [...parsed.errors];
      const capacityErrorCount = Math.max(stdoutCapacityHits, stderrCapacityHits);
      if (spawnError) errors.push(spawnError.message);
      if (capacityAborted) {
        errors.push(`Aborted after ${capacityErrorCount} model-at-capacity errors ("Selected model is at capacity. Please try a different model.").`);
      }
      const trimmedStderr = stderr.trim();
      resolve({
        ok: !capacityAborted && !spawnError && exitCode === 0,
        mode: invocation.mode,
        effort: invocation.effort,
        exitCode: exitCode ?? 1,
        ...(capacityAborted ? { abortedReason: 'model_at_capacity' } : {}),
        ...(capacityErrorCount > 0 ? { capacityErrorCount } : {}),
        sessionId: parsed.sessionId,
        persisted: invocation.persist,
        durationMs: Date.now() - startedAt,
        lastMessage: parsed.lastMessage,
        usage: parsed.usage,
        ...(errors.length ? { errors } : {}),
        ...(trimmedStderr ? { stderr: trimmedStderr.slice(0, 4000) } : {})
      });
    };

    child.on('error', (error) => finish(1, error));
    child.on('close', (code) => finish(code));

    if (invocation.stdinPrompt != null) {
      child.stdin.end(invocation.stdinPrompt, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

async function main() {
  const raw = await readStdin();
  if (!raw) {
    process.stderr.write('Expected a JSON request object on stdin. See references/usage.md.\n');
    process.exitCode = 1;
    return;
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`Invalid JSON on stdin: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    const result = await runCodex(request);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainEntry()) {
  await main();
}
