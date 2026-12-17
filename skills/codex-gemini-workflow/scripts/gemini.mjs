import fs from 'node:fs';
import path from 'node:path';
import { discoverInstalledSkills, extractReferencedSkills, findAgentsFiles } from '../../../hooks/skill-gate.mjs';
import { outputSchema, reportSchema } from './contracts.mjs';
import { additionalContext, allowed, pathInstructions, projectPath, workspaces } from './workspace.mjs';

const reportOutput = JSON.stringify(outputSchema(reportSchema));
const delegationSkills = new Set(['codex-gemini-workflow', 'codex-worker', 'claude-consult', 'claude-web', 'gemini-worker']);
const skillInstructions = 'Before starting, read each listed SKILL.md with read_file. Never delegate. ' +
  'If a required skill is inaccessible, return blocked without proceeding. In message, name the skills applied and how.';

function projectRules(task, paths) {
  const dirs = new Set(workspaces(task).map(scope => scope.cwd));
  for (const file of new Set(paths)) {
    if (!allowed(task, file)) continue;
    const target = path.resolve(task.cwd, file);
    dirs.add(fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : path.dirname(target));
  }
  const required = new Set();
  const missing = new Set(task.requiredSkills);
  // Ancestors are shared, but identically named skills can resolve differently
  // in each subdirectory. Cache only the text, only for this request.
  const rules = new Map();
  for (const dir of dirs) {
    const files = findAgentsFiles(dir);
    if (!files.length && !missing.size) continue;
    const installed = discoverInstalledSkills(dir);
    for (const name of missing) {
      if (delegationSkills.has(name)) throw new Error('Delegation skill not allowed: ' + name);
      const skill = installed.get(name);
      if (!skill) continue;
      required.add(skill.primaryPath);
      missing.delete(name);
    }
    for (const file of files) {
      if (!rules.has(file)) rules.set(file, fs.readFileSync(file, 'utf8'));
      for (const skill of extractReferencedSkills(rules.get(file), installed)) {
        if (!delegationSkills.has(skill.name)) required.add(skill.primaryPath);
      }
    }
  }
  if (missing.size) throw new Error('Required skills not found: ' + [...missing].join(', '));
  return { skills: [...required], agentsFiles: [...rules.keys()].map(file => file.replaceAll('\\', '/')) };
}

function implementationPrompt(task, rules, message) {
  const { action, goal, decisions, allowedPaths, excludedPaths, acceptance, baseline, paths, instructions, checks = [] } = task;
  const planning = action === 'plan';
  const context = { action, goal, decisions, allowedPaths, excludedPaths, protectedFiles: baseline.files.map(item => item.path),
    acceptance, ...rules, additionalWorkspaces: additionalContext(task), userReply: message };
  const common = [
    'Respect allowedPaths, exclusions, protected files, AGENTS.md and required skills. Never stage, commit or push.',
    'agentsFiles lists existing AGENTS.md files found for the project roots and supplied paths. ' +
    'Check existence before reading any other AGENTS.md. Do not probe missing files with read_file.',
    task.additionalWorkspaces ? pathInstructions : 'Use cwd-relative paths with forward slashes.',
    'Return blocked with questions for decisions outside authorization. Otherwise return completed or failed with empty questions.',
    'Put the full answer in message in the user’s language.'
  ];
  if (planning) return [
    'Read-only joint planning with Codex App. Do not edit, install packages or run tests. Return checks: [].',
    'Investigate the project. Give the App concrete evidence, proposed steps and paths, risks, objections, and any useful optional checks.',
    'The App decides the final brief. Stop after your proposal and wait for an explicit execution request.',
    ...common, JSON.stringify(context)
  ].join('\n');
  return [
    task.mode === 'delegate' ? 'You own this task. Choose the approach and implement within authorization.' :
      'Execute the final Codex App brief now. It supersedes prior planning proposals. Choose local details within its scope.',
    'Report actual changes and blockers.',
    checks.length ? 'Run only the exact test commands in checks. Explain any failure or missing command.' :
      'No test gate. Do not run tests or add verification commands.',
    'Report every check actually run in checks, in order, with its exact command and exit code, including failed attempts. ' +
      'Return checks: [] if none ran. Never invent a result.',
    ...common, JSON.stringify({ ...context, instructions, paths, checks })
  ].join('\n');
}

export function workerRequest(task, sessionId, changedFiles = [], message) {
  const { cwd, goal, action, review } = task;
  const readOnly = action !== 'execute';
  const planning = action === 'plan';
  const authorized = workspaces(task).flatMap(scope =>
    (scope.allowedPaths ?? []).map(file => projectPath(task, scope, file)));
  const rules = projectRules(task, [...(task.paths ?? []), ...changedFiles, ...authorized]);
  const hasSkills = rules.skills.length > 0;
  // The adapter already formats the review target for the initial review.
  const prompt = readOnly && !planning ? [
    'Do not install packages or run tests. Put the full answer in message, in the language of the user.',
    'If authorization or a decision is missing, return blocked with questions. Otherwise return completed or failed with questions: [].',
    'List only actual checks with exit codes.',
    JSON.stringify({ goal, action, review: sessionId ? review : undefined, userReply: message, ...(hasSkills && rules) })
  ].join('\n') : implementationPrompt(task, rules, message);
  return {
    workflowMode: task.mode, taskAction: action,
    mode: sessionId ? 'resume' : planning ? 'analyze' : action, ...(sessionId ? { sessionId } : {}),
    ...(review && !sessionId ? { review } : {}),
    ...(readOnly ? { effort: action === 'review' ? 'high' : task.effort ?? 'medium' } : {}),
    ...(task.additionalWorkspaces && { addDir: task.additionalWorkspaces.map(scope => scope.cwd) }),
    ...(task.checks?.length && { checkCommands: task.checks }),
    ...(hasSkills && { skillFiles: rules.skills }),
    cwd, prompt: hasSkills ? skillInstructions + '\n' + prompt : prompt,
    progress: true, readOnly, keepSkills: true, rawPrompt: false, capacityThreshold: 1,
    denyRules: ['command(regex:.*workflow\\.mjs.*)'],
    outputSchema: reportOutput
  };
}
