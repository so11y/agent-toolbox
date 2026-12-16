import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { parseTranscript } from '../../../shared/worker/result.mjs';
import { normalizeRequest } from '../../../shared/worker/request.mjs';
import { buildPrompt, buildWorkerPreamble } from '../../../shared/worker/prompt.mjs';

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max']);
const MODEL_CAPACITY_RE = /selected model is at capacity\b/i;
const BLOCKED_RECURSIVE_SKILLS = ['codex-worker', 'codex-gemini-workflow', 'claude-consult', 'claude-web'];
const BLOCKED_SKILLS_CONFIG = `skills.config=[${BLOCKED_RECURSIVE_SKILLS.map((name) => `{name="${name}",enabled=false}`).join(',')}]`;

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function findWindowsDesktopCodex(windowsAppsDir, { queryAppx = true, env = process.env } = {}) {
  if (windowsAppsDir && fs.existsSync(windowsAppsDir)) {
    try {
      const entries = fs.readdirSync(windowsAppsDir, { withFileTypes: true });
      const candidates = entries
        .filter(entry => entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of candidates) {
        const exe = path.join(windowsAppsDir, name, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(exe)) return exe;
      }
    } catch {
      // C:\Program Files\WindowsApps denies directory listing to standard users; fall through to Appx query.
    }
  }
  if (!queryAppx) return null;
  const probe = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation"],
    { env, windowsHide: true, encoding: 'utf8' }
  );
  if (probe.status !== 0 || !probe.stdout) return null;
  const locations = probe.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of locations) {
    const exe = path.join(dir, 'app', 'resources', 'codex.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

export function resolveCodexBin(env = process.env, {
  platform = process.platform,
  windowsAppsDir = path.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps'),
  checkPath = true,
  queryAppx = true
} = {}) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  if (platform !== 'win32') return 'codex';
  if (checkPath) {
    const probe = spawnSync('where.exe', ['codex'], { env, windowsHide: true, stdio: 'ignore' });
    if (probe.status === 0) return 'codex';
  }
  return findWindowsDesktopCodex(windowsAppsDir, { queryAppx, env }) || 'codex';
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

export function buildCodexInvocation(options = {}, env = process.env) {
  const { mode, cwd, effort, keepSkills, rawPrompt, readOnly, review, sessionId, capacityThreshold } =
    normalizeRequest(options, 'codex', EFFORTS, 'max');
  const persist = mode === 'resume' ? true : Boolean(options.persist);
  const codexHome = resolveCodexHome(env);
  const existingDeveloperInstructions = readExistingDeveloperInstructions(codexHome);
  const reviewPromptText = mode === 'review' ? String(options.prompt ?? '').trim() : '';
  const inlineReviewFocus = reviewPromptText ? `Review focus:\n${reviewPromptText}` : '';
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

  const sandbox = readOnly ? 'read-only' : 'workspace-write';
  if (mode === 'analyze' || mode === 'execute') {
    args.push('-s', sandbox);
    args.push('-C', cwd);
    if (Array.isArray(options.addDir)) {
      for (const dir of options.addDir) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }
  } else {
    args.push('-c', `sandbox_mode="${sandbox}"`);
  }
  if (review) {
    if (review.uncommitted) args.push('--uncommitted');
    else if (review.base) args.push('--base', String(review.base));
    else if (review.commit) args.push('--commit', String(review.commit));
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

  const stdinPrompt = review ? null : buildPrompt(options.prompt, { rawPrompt, keepSkills });
  if (sessionId) args.push(sessionId);
  if (stdinPrompt !== null) args.push('-');

  return {
    command: resolveCodexBin(env),
    args,
    cwd,
    mode,
    effort,
    persist,
    readOnly, sessionId, capacityThreshold,
    stdinPrompt
  };
}

export function isModelAtCapacityText(text) {
  return typeof text === 'string' && MODEL_CAPACITY_RE.test(text);
}

function consume(result, event) {
  switch (event.type) {
    case 'thread.started':
      result.sessionId = event.thread_id ?? null;
      break;
    case 'item.completed':
      if (event.item?.type === 'error') return event.item.message;
      if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        result.lastMessage = event.item.text;
      }
      break;
    case 'turn.completed':
      result.completed = true;
      result.usage = event.usage ?? null;
      break;
    case 'turn.failed':
      result.failed = true;
      return event.error?.message || 'Turn failed.';
    case 'error':
      return event.message;
  }
}

export function parseJsonlOutput(stdout) {
  return parseTranscript(consume, stdout);
}

export const codexAdapter = {
  provider: 'codex', build: buildCodexInvocation, consume, isModelAtCapacityText
};
