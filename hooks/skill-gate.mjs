import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKSPACE_AGENT_DIRS = ['.agents', '.agent', '_agents', '_agent'];
const RUN_CODEX_RE = /(?:^|[\s|&;(])["']?(?:[^"'\r\n|&;]*[\\/])?node(?:\.exe)?["']?\s+[^\r\n|&;]*run-codex\.mjs\b/i;
const JSON_CWD_RE = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/;
const JSON_KEEP_SKILLS_FALSE_RE = /"keepSkills"\s*:\s*false\b/;

export function canonicalizePath(filePath, baseDir = process.cwd()) {
  const resolved = path.resolve(baseDir, filePath);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {}
  const normalized = real.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function displayPath(filePath) {
  return path.resolve(filePath).replaceAll('\\', '/');
}

function expandHome(rawPath, homeDir) {
  if (typeof rawPath !== 'string') return '';
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function isSameOrAncestor(ancestorDir, childDir) {
  const a = canonicalizePath(ancestorDir);
  const c = canonicalizePath(childDir);
  if (a === c) return true;
  const prefix = a.endsWith('/') ? a : `${a}/`;
  return c.startsWith(prefix);
}

function isDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(targetPath) {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

export function isRunCodexCommand(commandLine) {
  return typeof commandLine === 'string' && RUN_CODEX_RE.test(commandLine);
}

export function isCodexSkillsDisabled(commandLine) {
  return typeof commandLine === 'string' && JSON_KEEP_SKILLS_FALSE_RE.test(commandLine);
}

export function extractCodexCwd(commandLine, fallbackCwd) {
  if (typeof commandLine === 'string') {
    const match = commandLine.match(JSON_CWD_RE);
    if (match) {
      try {
        const parsed = JSON.parse(`"${match[1]}"`);
        if (parsed && typeof parsed === 'string') {
          return path.resolve(fallbackCwd || process.cwd(), parsed);
        }
      } catch {}
    }
  }
  return path.resolve(fallbackCwd || process.cwd());
}

export function findRepoRoot(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function findAgentsFiles(startDir) {
  const start = path.resolve(startDir);
  const repoRoot = findRepoRoot(start);
  const found = [];
  let current = start;

  while (true) {
    const candidate = path.join(current, 'AGENTS.md');
    if (isFile(candidate)) {
      found.push(candidate);
      if (!repoRoot) break;
    }
    if (repoRoot && canonicalizePath(current) === canonicalizePath(repoRoot)) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return found;
}

function addSkillEntry(registry, name, skillMdPath) {
  if (!name || !isFile(skillMdPath)) return;
  const canonical = canonicalizePath(skillMdPath);
  const existing = registry.get(name);
  if (existing) {
    existing.allCanonicalPaths.add(canonical);
    return;
  }
  registry.set(name, {
    name,
    primaryPath: displayPath(skillMdPath),
    allCanonicalPaths: new Set([canonical])
  });
}

function scanSkillsDirectory(registry, skillsRoot, { includeOnly = null, exclude = null } = {}) {
  if (!isDirectory(skillsRoot)) return;
  const allowSet = Array.isArray(includeOnly) ? new Set(includeOnly) : null;
  const denySet = Array.isArray(exclude) ? new Set(exclude) : null;

  let entries;
  try {
    entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (allowSet && !allowSet.has(name)) continue;
    if (denySet && denySet.has(name)) continue;
    const skillMd = path.join(skillsRoot, name, 'SKILL.md');
    addSkillEntry(registry, name, skillMd);
  }
}

function scanSkillsJson(registry, jsonPath, homeDir) {
  if (!isFile(jsonPath)) return;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch {
    return;
  }
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') continue;
    const expanded = expandHome(entry.path, homeDir);
    const resolved = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(path.dirname(jsonPath), expanded);
    scanSkillsDirectory(registry, resolved, {
      includeOnly: entry.include_only,
      exclude: entry.exclude
    });
  }
}

export function discoverInstalledSkills(targetDir, { homeDir = os.homedir() } = {}) {
  const registry = new Map();

  // 1. Target workspace / ancestor skills (highest priority)
  if (targetDir) {
    const start = path.resolve(targetDir);
    const repoRoot = findRepoRoot(start);
    let current = start;
    while (true) {
      for (const dirName of WORKSPACE_AGENT_DIRS) {
        scanSkillsDirectory(registry, path.join(current, dirName, 'skills'));
        scanSkillsJson(registry, path.join(current, dirName, 'skills.json'), homeDir);
      }
      if (repoRoot && canonicalizePath(current) === canonicalizePath(repoRoot)) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  // 2. Global Antigravity config skills (~/.gemini/config/skills & skills.json)
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  scanSkillsDirectory(registry, path.join(geminiConfigDir, 'skills'));
  scanSkillsDirectory(registry, path.join(homeDir, '.agents', 'skills'));
  scanSkillsJson(registry, path.join(geminiConfigDir, 'skills.json'), homeDir);

  return registry;
}

export function extractReferencedSkills(agentsMdContent, installedSkills) {
  const withoutFences = String(agentsMdContent || '').replace(/```[\s\S]*?```/g, '');
  const matched = [];
  const seen = new Set();

  for (const match of withoutFences.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (!token || seen.has(token)) continue;
    const skill = installedSkills.get(token);
    if (skill) {
      seen.add(token);
      matched.push(skill);
    }
  }

  return matched;
}

function unwrapArgString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return trimmed;
}

export function collectReadFilesFromTranscript(transcriptPath, { currentStepIdx = null, baseDir = process.cwd() } = {}) {
  const readPaths = new Set();
  if (!transcriptPath || !isFile(transcriptPath)) return readPaths;

  const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
  const statusByStep = new Map();
  const plannerSteps = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.step_index === 'number') {
      statusByStep.set(obj.step_index, obj.status);
    }
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      plannerSteps.push(obj);
    }
  }

  for (const planner of plannerSteps) {
    const stepIndex = typeof planner.step_index === 'number' ? planner.step_index : null;
    // Ignore read_file calls emitted in the same turn as the gated tool call:
    // the model has not seen their output yet when emitting this batch.
    if (
      typeof currentStepIdx === 'number' &&
      stepIndex !== null &&
      stepIndex + planner.tool_calls.length >= currentStepIdx
    ) {
      continue;
    }

    for (let i = 0; i < planner.tool_calls.length; i += 1) {
      const tc = planner.tool_calls[i];
      if (!tc || (tc.name !== 'read_file' && tc.name !== 'view_file')) continue;

      if (stepIndex !== null) {
        const resultStatus = statusByStep.get(stepIndex + 1 + i);
        if (resultStatus === 'ERROR') continue;
      }

      const args = tc.args || {};
      const rawPath = unwrapArgString(args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile);
      if (!rawPath) continue;
      readPaths.add(canonicalizePath(rawPath, baseDir));
    }
  }

  return readPaths;
}

function isAutoLoadedAgents(agentsFile, payload) {
  const agentsDir = path.dirname(agentsFile);
  const candidates = [];
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    candidates.push(payload.cwd);
  }
  if (Array.isArray(payload.workspacePaths)) {
    for (const ws of payload.workspacePaths) {
      if (typeof ws === 'string' && ws.trim()) candidates.push(ws);
    }
  }
  const agentsRepoRoot = findRepoRoot(agentsDir);
  return candidates.some((candidate) => {
    if (!isSameOrAncestor(agentsDir, candidate)) return false;
    if (agentsRepoRoot) {
      const candidateRepoRoot = findRepoRoot(candidate);
      if (candidateRepoRoot && canonicalizePath(candidateRepoRoot) !== canonicalizePath(agentsRepoRoot)) {
        return false;
      }
    }
    return true;
  });
}

export function evaluateSkillGate(payload, { homeDir = os.homedir() } = {}) {
  const toolCall = payload?.toolCall;
  const toolName = toolCall?.name;
  const args = toolCall?.args || {};
  const baseCwd = payload?.cwd || payload?.workspacePaths?.[0] || process.cwd();

  let targetDir = null;
  let requireReferencedSkills = true;

  if (toolName === 'edit_file' || toolName === 'write_file') {
    const rawTarget = unwrapArgString(args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile);
    if (!rawTarget) return { decision: 'allow' };
    const resolvedTarget = path.resolve(baseCwd, rawTarget);
    if (payload?.artifactDirectoryPath && isSameOrAncestor(payload.artifactDirectoryPath, resolvedTarget)) {
      return { decision: 'allow' };
    }
    targetDir = path.dirname(resolvedTarget);
  } else if (toolName === 'run_command') {
    const commandLine = typeof args.CommandLine === 'string' ? args.CommandLine : '';
    if (!isRunCodexCommand(commandLine)) return { decision: 'allow' };
    targetDir = extractCodexCwd(commandLine, baseCwd);
    // By default codex-worker enables non-recursive skill reading inside Codex;
    // only require the calling agent to read referenced SKILL.md files when keepSkills: false.
    requireReferencedSkills = isCodexSkillsDisabled(commandLine);
  } else {
    return { decision: 'allow' };
  }

  const agentsFiles = findAgentsFiles(targetDir);
  if (agentsFiles.length === 0) {
    return { decision: 'allow' };
  }

  const installedSkills = requireReferencedSkills
    ? discoverInstalledSkills(targetDir, { homeDir })
    : new Map();
  const requiredItems = [];
  const seenSkillNames = new Set();

  for (const agentsFile of agentsFiles) {
    if (!isAutoLoadedAgents(agentsFile, payload)) {
      requiredItems.push({
        label: 'AGENTS.md',
        primaryPath: displayPath(agentsFile),
        acceptedCanonicalPaths: new Set([canonicalizePath(agentsFile)])
      });
    }
    if (!requireReferencedSkills) continue;
    let content = '';
    try {
      content = fs.readFileSync(agentsFile, 'utf8');
    } catch {
      continue;
    }
    for (const skill of extractReferencedSkills(content, installedSkills)) {
      if (seenSkillNames.has(skill.name)) continue;
      seenSkillNames.add(skill.name);
      requiredItems.push({
        label: `skill \`${skill.name}\``,
        primaryPath: skill.primaryPath,
        acceptedCanonicalPaths: skill.allCanonicalPaths
      });
    }
  }

  if (requiredItems.length === 0) {
    return { decision: 'allow' };
  }

  const readFiles = collectReadFilesFromTranscript(payload?.transcriptPath, {
    currentStepIdx: typeof payload?.stepIdx === 'number' ? payload.stepIdx : null,
    baseDir: baseCwd
  });

  const missing = requiredItems.filter((item) => {
    for (const accepted of item.acceptedCanonicalPaths) {
      if (readFiles.has(accepted)) return false;
    }
    return true;
  });

  if (missing.length === 0) {
    return { decision: 'allow' };
  }

  const lines = [
    `Skill gate blocked \`${toolName}\` (target: ${displayPath(targetDir)}).`,
    'Call `read_file` on every required file below in a turn before editing files or invoking Codex, then retry:',
    ...missing.map((item) => `- ${item.label}: ${item.primaryPath}`)
  ];

  return {
    decision: 'deny',
    reason: lines.join('\n')
  };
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
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return;
  }
  const decision = evaluateSkillGate(payload);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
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
