#!/usr/bin/env node
/**
 * 幂等合并 / 卸载 CodeBuddy settings.json hooks 与 Herdr programs.json 配置。
 * 由 install.ps1 调用，规避 Windows PowerShell 5.1 的命令行引号转义差异。
 */
import fs from 'node:fs';

const HOOK_SPECS = [
  { event: 'SessionStart', matcher: 'startup|resume|clear|compact' },
  { event: 'UserPromptSubmit' },
  { event: 'PreToolUse' },
  { event: 'PostToolUse' },
  { event: 'PostToolUseFailure' },
  { event: 'PermissionDenied' },
  { event: 'Stop' },
  { event: 'StopFailure' },
  { event: 'Notification', matcher: 'permission_prompt' },
  { event: 'SessionEnd' }
];

function readJsonOrDefault(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  return raw ? JSON.parse(raw) : fallback;
}

function installConfig({ settingsPath, hookCmd, programsPath, templatePath, cmdPosix }) {
  // 1. 幂等合并 CodeBuddy settings.json hooks
  const settings = readJsonOrDefault(settingsPath, {});
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }
  let hooksChanged = false;
  for (const spec of HOOK_SPECS) {
    if (!Array.isArray(settings.hooks[spec.event])) {
      settings.hooks[spec.event] = [];
    }
    const list = settings.hooks[spec.event];
    const exists = list.some((entry) => {
      const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
      return hooks.some((h) => String(h?.command || '').includes('herdr-codebuddy-hook.js'));
    });
    if (!exists) {
      const item = { hooks: [{ type: 'command', command: hookCmd }] };
      if (spec.matcher) item.matcher = spec.matcher;
      list.unshift(item);
      hooksChanged = true;
    }
  }
  if (hooksChanged || !fs.existsSync(settingsPath)) {
    if (fs.existsSync(settingsPath)) {
      fs.copyFileSync(settingsPath, `${settingsPath}.herdr-codebuddy-${Date.now()}.bak`);
    }
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    console.log('HOOKS=UPDATED');
  } else {
    console.log('HOOKS=UNCHANGED');
  }

  // 2. 幂等合并 Herdr programs.json
  const tpl = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  if (Array.isArray(tpl.run)) {
    tpl.run = tpl.run.map((arg) => (arg === '{{USER_BIN_CMD}}' ? cmdPosix : arg));
  }
  const programs = readJsonOrDefault(programsPath, { programs: {} });
  if (!programs.programs || typeof programs.programs !== 'object') {
    programs.programs = {};
  }
  const prevStr = JSON.stringify(programs.programs.codebuddy || null);
  const nextStr = JSON.stringify(tpl);
  if (prevStr !== nextStr || !fs.existsSync(programsPath)) {
    programs.programs.codebuddy = tpl;
    fs.writeFileSync(programsPath, `${JSON.stringify(programs, null, 2)}\n`, 'utf8');
    console.log('PROGRAMS=UPDATED');
  } else {
    console.log('PROGRAMS=UNCHANGED');
  }
}

function uninstallConfig({ settingsPath, programsPath }) {
  if (fs.existsSync(settingsPath)) {
    const settings = readJsonOrDefault(settingsPath, {});
    if (settings.hooks && typeof settings.hooks === 'object') {
      let changed = false;
      for (const [ev, list] of Object.entries(settings.hooks)) {
        if (!Array.isArray(list)) continue;
        const filtered = list.filter((entry) => {
          const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
          return !hooks.some((h) => String(h?.command || '').includes('herdr-codebuddy-hook.js'));
        });
        if (filtered.length !== list.length) {
          changed = true;
          if (filtered.length > 0) settings.hooks[ev] = filtered;
          else delete settings.hooks[ev];
        }
      }
      if (changed) {
        fs.copyFileSync(settingsPath, `${settingsPath}.herdr-codebuddy-uninstall-${Date.now()}.bak`);
        fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
        console.log('HOOKS=REMOVED');
      }
    }
  }
  if (fs.existsSync(programsPath)) {
    const programs = readJsonOrDefault(programsPath, { programs: {} });
    if (programs.programs && programs.programs.codebuddy) {
      delete programs.programs.codebuddy;
      fs.writeFileSync(programsPath, `${JSON.stringify(programs, null, 2)}\n`, 'utf8');
      console.log('PROGRAMS=REMOVED');
    }
  }
}

const [, , mode, settingsPath, hookCmd, programsPath, templatePath, cmdPosix] = process.argv;
if (mode === 'install') {
  installConfig({ settingsPath, hookCmd, programsPath, templatePath, cmdPosix });
} else if (mode === 'uninstall') {
  uninstallConfig({ settingsPath, programsPath });
} else {
  console.error('Usage: node configure.mjs <install|uninstall> ...');
  process.exit(1);
}
