import path from 'node:path';
import { canonicalizePath } from '../../../hooks/skill-gate.mjs';
import { commandOperation, failureCause, planTitle, searchFocus, sourceName } from '../scripts/activity.mjs';

// Only inspect known fields. Neither shell arguments nor tool output leave the Worker.
function fileParameter(parameters) {
  return parameters?.Path ?? parameters?.TargetFile ?? parameters?.AbsolutePath ??
    parameters?.FilePath ?? parameters?.File ?? parameters?.path ?? parameters?.file_path ?? parameters?.SearchPath;
}

function filename(file, cwd, addDir = []) {
  if (typeof file !== 'string' || !file || !cwd) return;
  const target = path.resolve(cwd, file);
  if (![cwd, ...addDir].some(dir => {
    const relative = path.relative(dir, target);
    return relative && !path.isAbsolute(relative) && !relative.split(path.sep).some(p => p.startsWith('.'));
  })) return;
  const name = path.basename(target);
  if (sourceName(name)) return name;
}

function planOperation(item) {
  const title = item?.step ?? item?.title ?? item?.description ?? item?.Step ?? item?.Title ?? item?.Description;
  if (typeof title !== 'string') return;
  if (/调用链|call (?:chain|graph)/i.test(title)) return 'trace';
  if (/根因|root cause/i.test(title)) return 'diagnose';
  if (/回归测试|regression test/i.test(title)) return 'regression';
  if (/(?:编写|新增|补充).*测试|(?:add|write).*test/i.test(title)) return 'writeTests';
  if (/类型检查|type.?check/i.test(title)) return /测试|test/i.test(title) ? 'testTypes' : 'typecheck';
  if (/测试|test/i.test(title)) return 'test';
  if (/分析|排查|调查|investigate|analy[sz]e|inspect/i.test(title)) return 'investigate';
  if (/审查|复核|review/i.test(title)) return 'review';
  if (/修复|fix/i.test(title)) return 'fix';
  if (/实现|修改|implement|edit/i.test(title)) return 'implement';
  if (/验证|verify|validate/i.test(title)) return 'verify';
  if (/计划|方案|plan/i.test(title)) return 'plan';
}

function planUpdate(params) {
  const steps = params?.Steps ?? params?.steps ?? params?.plan;
  if (!Array.isArray(steps) || !steps.length) return {};
  const plan = steps.map(item => {
    const status = String(item?.status ?? item?.Status ?? item?.state ?? item?.State ?? '').toLowerCase();
    const state = ['in_progress', 'active', 'running'].includes(status) ? 'active' :
      ['done', 'completed'].includes(status) ? 'done' : ['pending', 'todo', 'not_started'].includes(status) ? 'pending' : undefined;
    const title = planTitle(item?.title ?? item?.Title);
    return title ? { state, title } : { state, operation: planOperation(item) };
  });
  const summary = { planTotal: steps.length };
  const active = plan.filter(item => item.state === 'active');
  if (active.length === 1) {
    if (active[0].title) summary.focus = active[0].title;
    else summary.operation = active[0].operation;
  }
  if (plan.every(item => item.state)) {
    summary.planDone = plan.filter(item => item.state === 'done').length;
    if (active.length === 1 && plan.length <= 6 && plan.every(item => item.title || item.operation)) summary.plan = plan;
  }
  return summary;
}

export function toolActivity(step, cwd, retry, addDir, checkCommands, skillFiles) {
  const info = step.tool_info;
  let params = info?.parameters;
  if (typeof params === 'string') {
    try { params = JSON.parse(params); } catch { params = undefined; }
  }
  const name = step.tool_name ?? info?.name;
  const exit = info?.exit_code ?? info?.exitCode ??
    (name === 'run_command' || !name ? info?.output?.exit_code ?? info?.output?.exitCode : undefined);
  const failed = Boolean(info?.error) || ['ERROR', 'FAILED'].includes(step.state) || (Number.isInteger(exit) && exit !== 0);
  const status = failed ? 'failed' : step.state === 'ACTIVE' ? 'in_progress' : step.state === 'DONE' ? 'completed' : undefined;
  const data = { status, step: step.step_index };
  if (Number.isSafeInteger(exit)) data.exitCode = exit;
  if (failed) data.cause = failureCause(info?.error);
  let tool, key;
  switch (name) {
    case 'read_file': case 'view_file': case 'view_file_outline':
      tool = 'read';
      if (name === 'view_file_outline') data.operation = 'outline';
      break;
    case 'write_file': case 'edit_file': case 'write_to_file': case 'replace_file_content':
    case 'multi_replace_file_content': tool = 'edit'; break;
    case 'grep_search': case 'find_by_name': case 'search_files': case 'list_dir':
      tool = 'search';
      data.operation = name === 'list_dir' ? 'directory' : name === 'find_by_name' ? 'files' :
        searchFocus(params?.Query ?? params?.query ?? params?.pattern);
      break;
    case 'run_command': {
      const command = params?.CommandLine ?? params?.commandLine ?? params?.command;
      const gate = checkCommands?.indexOf(command) ?? -1;
      if (gate >= 0) data.gate = gate;
      const operation = commandOperation(command);
      if (operation) data.operation = operation;
      tool = ['search', 'files', 'references', 'definitions', 'defaults', 'tests'].includes(operation) ? 'search' :
        ['test', 'vitest', 'jest', 'pytest', 'nodeTest', 'goTest', 'cargoTest'].includes(operation) ? 'test' : 'command';
      if (gate >= 0) tool = 'test';
      if (typeof command === 'string' && command.trim()) key = JSON.stringify([name, params]);
      if (exit === 1 && !info?.error && typeof command === 'string' &&
          /^\s*(?:rg(?:\.exe)?|git\s+grep|grep)\s/i.test(command) && !/[&|;\r\n]/.test(command)) data.cause = 'noMatch';
      break;
    }
    case 'update_steps': case 'update_plan': tool = 'steps'; Object.assign(data, planUpdate(params)); break;
    default: tool = 'other';
  }
  const file = fileParameter(params);
  if (['read', 'edit', 'search'].includes(tool)) data.file = filename(file, cwd, addDir);
  if (skillFiles?.length && ['read_file', 'view_file'].includes(name) &&
      typeof file === 'string' && path.basename(file).toLowerCase() === 'skill.md') {
    const target = canonicalizePath(file, cwd);
    const index = skillFiles.findIndex(skill => canonicalizePath(skill) === target);
    if (index >= 0) data.skillIndex = index;
  }
  if ((tool === 'read' && data.file) || (tool === 'search' && name !== 'run_command' && params && Object.keys(params).length)) {
    key = JSON.stringify([name, params]);
  }
  if (tool === 'search' || name === 'run_command') {
    const count = info?.match_count ?? info?.output?.match_count ?? info?.output?.matchCount;
    if (Number.isSafeInteger(count) && count >= 0) data.matches = count;
  }
  retry?.(data, key, name === 'run_command');
  return { tool, ...data };
}
