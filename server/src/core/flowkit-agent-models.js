import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FLOWKIT_AGENT_ROLE_LIST = [
  {
    id: 'flowkit-analyst',
    label: 'flowkit-analyst（调研与技术方案）',
    hint: '只读查源码/接口/Figma 并起草完整技术方案，适合强推理模型'
  },
  {
    id: 'flowkit-implementer',
    label: 'flowkit-implementer（代码实现与修复）',
    hint: '按确认方案写代码与修阻断项，适合主力编码模型'
  },
  {
    id: 'flowkit-reviewer',
    label: 'flowkit-reviewer（静态代码盲审）',
    hint: '独立只读 Code Review，可配与写代码不同的异构推理模型交叉挑错'
  },
  {
    id: 'flowkit-tester',
    label: 'flowkit-tester（测试用例与自测卡片）',
    hint: '生成用例与 self-test.json 及按需浏览器验收，docs-only 可配快速轻量模型'
  }
];

const VALID_ROLE_ID_SET = new Set(FLOWKIT_AGENT_ROLE_LIST.map((item) => item.id));

function resolveFlowkitConfigPath(customConfigPath) {
  return customConfigPath || process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');
}

function resolveCodeBuddyHomeDir(customCodeBuddyDir) {
  return customCodeBuddyDir || path.join(os.homedir(), '.codebuddy');
}

function resolveCodeBuddyAgentsDir(customAgentsDir, customCodeBuddyDir) {
  return customAgentsDir || path.join(resolveCodeBuddyHomeDir(customCodeBuddyDir), 'agents');
}

function sanitizeModelName(rawValue) {
  if (typeof rawValue !== 'string') return '';
  return rawValue.replace(/[\r\n]/g, '').trim();
}

/**
 * 在角色 Markdown 的 YAML frontmatter 中注入、更新或移除 `model:` 字段。
 * modelName 为空字符串时移除 `model:` 行（恢复跟随主会话模型）。
 */
export function applyModelToAgentFrontmatter(markdownContent, modelName) {
  const cleanModel = sanitizeModelName(modelName);
  const frontmatterMatch = String(markdownContent || '').match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!frontmatterMatch) {
    return markdownContent;
  }
  const lineEnding = markdownContent.includes('\r\n') ? '\r\n' : '\n';
  const bodyLines = frontmatterMatch[1]
    .split(/\r?\n/)
    .filter((line) => !/^model\s*:/.test(line));

  if (cleanModel) {
    bodyLines.push(`model: ${cleanModel}`);
  }

  const newFrontmatter = `---${lineEnding}${bodyLines.join(lineEnding)}${lineEnding}---${frontmatterMatch[2]}`;
  return newFrontmatter + markdownContent.slice(frontmatterMatch[0].length);
}

/** 从已部署角色文件的 frontmatter 读取当前生效的 model 字段（兜底回显） */
function readModelFromDeployedAgentFile(agentFilePath) {
  if (!fs.existsSync(agentFilePath)) return '';
  try {
    const content = fs.readFileSync(agentFilePath, 'utf8');
    const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatterMatch) return '';
    const modelLine = frontmatterMatch[1].split(/\r?\n/).find((line) => /^model\s*:/.test(line));
    if (!modelLine) return '';
    return sanitizeModelName(modelLine.replace(/^model\s*:/, ''));
  } catch {
    return '';
  }
}

/**
 * 自动从本机 ~/.codebuddy 配置中只读提取用户实际可用的模型候选列表：
 * - settings.json 的 model（当前默认主模型）
 * - chat-model-preferences-v2.json / chat-model-preferences.json 的 global 与 workspaces 模型记录
 * - agents/*.md 中已配置过的 model 字段
 * 同时附带跨 CLI（如 Claude Code）常用模型别名。
 */
export function detectAvailableAgentModelOptions({ codebuddyHomeDir, agentsDir } = {}) {
  const cbHome = resolveCodeBuddyHomeDir(codebuddyHomeDir);
  const resolvedAgentsDir = resolveCodeBuddyAgentsDir(agentsDir, cbHome);

  const detectedMap = new Map(); // modelId -> { contextLength, isDefault }
  let currentDefaultModel = '';

  const recordModel = (rawId, meta = {}) => {
    const id = sanitizeModelName(rawId);
    if (!id) return;
    const prev = detectedMap.get(id) || { contextLength: '', isDefault: false };
    detectedMap.set(id, {
      contextLength: meta.contextLength || prev.contextLength || '',
      isDefault: Boolean(meta.isDefault || prev.isDefault)
    });
  };

  // 1. settings.json
  const settingsPath = path.join(cbHome, 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const settingsObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (typeof settingsObj?.model === 'string' && settingsObj.model.trim()) {
        currentDefaultModel = sanitizeModelName(settingsObj.model);
        recordModel(currentDefaultModel, { isDefault: true });
      }
    } catch {
      // 忽略损坏配置
    }
  }

  // 2. chat-model-preferences-v2.json
  const prefV2Path = path.join(cbHome, 'chat-model-preferences-v2.json');
  if (fs.existsSync(prefV2Path)) {
    try {
      const prefV2 = JSON.parse(fs.readFileSync(prefV2Path, 'utf8'));
      const globalLast = sanitizeModelName(prefV2?.global?.lastModelId);
      if (globalLast) {
        if (!currentDefaultModel) currentDefaultModel = globalLast;
        recordModel(globalLast, { isDefault: globalLast === currentDefaultModel });
      }
      const collectByModel = (byModelObj) => {
        if (!byModelObj || typeof byModelObj !== 'object') return;
        for (const [modelId, info] of Object.entries(byModelObj)) {
          recordModel(modelId, {
            contextLength: typeof info?.contextLength === 'string' ? info.contextLength.trim() : '',
            isDefault: sanitizeModelName(modelId) === currentDefaultModel
          });
        }
      };
      collectByModel(prefV2?.global?.byModel);
      if (prefV2?.workspaces && typeof prefV2.workspaces === 'object') {
        for (const wsInfo of Object.values(prefV2.workspaces)) {
          if (wsInfo?.lastModelId) recordModel(wsInfo.lastModelId);
          collectByModel(wsInfo?.byModel);
        }
      }
    } catch {
      // 忽略
    }
  }

  // 3. chat-model-preferences.json (v1)
  const prefV1Path = path.join(cbHome, 'chat-model-preferences.json');
  if (fs.existsSync(prefV1Path)) {
    try {
      const prefV1 = JSON.parse(fs.readFileSync(prefV1Path, 'utf8'));
      if (prefV1?.lastModelId) recordModel(prefV1.lastModelId);
      if (prefV1?.byModel && typeof prefV1.byModel === 'object') {
        for (const [modelId, info] of Object.entries(prefV1.byModel)) {
          recordModel(modelId, {
            contextLength: typeof info?.contextLength === 'string' ? info.contextLength.trim() : ''
          });
        }
      }
    } catch {
      // 忽略
    }
  }

  // 4. agents/*.md 中已使用过的自定义 model
  if (fs.existsSync(resolvedAgentsDir)) {
    try {
      for (const entry of fs.readdirSync(resolvedAgentsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const usedModel = readModelFromDeployedAgentFile(path.join(resolvedAgentsDir, entry.name));
        if (usedModel) recordModel(usedModel);
      }
    } catch {
      // 忽略
    }
  }

  const localOptions = Array.from(detectedMap.entries())
    .sort(([idA, metaA], [idB, metaB]) => {
      if (metaA.isDefault !== metaB.isDefault) return metaA.isDefault ? -1 : 1;
      return idA.localeCompare(idB);
    })
    .map(([modelId, meta]) => {
      const tags = [];
      if (meta.isDefault) tags.push('当前默认');
      if (meta.contextLength) tags.push(meta.contextLength);
      return {
        value: modelId,
        label: tags.length > 0 ? `${modelId}（${tags.join(' · ')}）` : modelId,
        group: '本机已检测模型（CodeBuddy）',
        isDefault: meta.isDefault
      };
    });

  const claudeAliasList = [
    { value: 'sonnet', label: 'sonnet（Claude Code 均衡主力）', group: '其他 CLI 常用别名' },
    { value: 'opus', label: 'opus（Claude Code 深度推理）', group: '其他 CLI 常用别名' },
    { value: 'haiku', label: 'haiku（Claude Code 快速轻量）', group: '其他 CLI 常用别名' }
  ].filter((item) => !detectedMap.has(item.value));

  return [...localOptions, ...claudeAliasList];
}

function resolveCodexHomeDir(customCodexDir) {
  return customCodexDir || path.join(os.homedir(), '.codex');
}

function resolveClaudeHomeDir(customClaudeDir) {
  return customClaudeDir || path.join(os.homedir(), '.claude');
}

function resolveFlowkitSourceAgentsDir() {
  const repoAgentsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../ai-tools/flowkit/agents');
  if (fs.existsSync(repoAgentsDir)) return repoAgentsDir;
  const deployedCb = path.join(os.homedir(), '.codebuddy', 'flowkit', 'agents');
  if (fs.existsSync(deployedCb)) return deployedCb;
  return '';
}

function parseAgentMarkdownSource(mdContent) {
  const text = String(mdContent || '');
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let name = '';
  let description = '';
  let body = text;
  if (fmMatch) {
    body = text.slice(fmMatch[0].length).trim();
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1].trim().toLowerCase();
      const val = m[2].trim().replace(/^["']|["']$/g, '');
      if (key === 'name') name = val;
      else if (key === 'description') description = val;
    }
  }
  return { name, description, body };
}

function escapeTomlBasicString(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}

function formatTomlMultilineString(value) {
  const safe = String(value || '').replace(/\r\n/g, '\n').replace(/"""/g, '\\"\\"\\"');
  return `"""\n${safe}\n"""`;
}

/** 生成 Codex 原生子角色配置文件（~/.codex/agents/<role>.toml） */
export function buildCodexAgentToml({ name, description, model = '', instructions = '' }) {
  const lines = [
    `name = "${escapeTomlBasicString(name)}"`,
    `description = "${escapeTomlBasicString(description)}"`
  ];
  const cleanModel = sanitizeModelName(model);
  if (cleanModel) {
    lines.push(`model = "${escapeTomlBasicString(cleanModel)}"`);
  }
  lines.push(`developer_instructions = ${formatTomlMultilineString(instructions)}`);
  return `${lines.join('\n')}\n`;
}

function readModelFromCodexAgentToml(tomlPath) {
  if (!fs.existsSync(tomlPath)) return '';
  try {
    const text = fs.readFileSync(tomlPath, 'utf8');
    const m = text.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
    return m ? sanitizeModelName(m[1]) : '';
  } catch {
    return '';
  }
}

/** 从本机 ~/.codex/config.toml 与 agents/*.toml 检测可用 Codex 模型候选 */
export function detectAvailableCodexModelOptions({ codexHomeDir } = {}) {
  const codexHome = resolveCodexHomeDir(codexHomeDir);
  const detectedMap = new Map();
  let defaultModel = '';

  const record = (rawId, isDefault = false) => {
    const id = sanitizeModelName(rawId);
    if (!id) return;
    const prev = detectedMap.get(id) || { isDefault: false };
    detectedMap.set(id, { isDefault: Boolean(isDefault || prev.isDefault) });
  };

  const cfgPath = path.join(codexHome, 'config.toml');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfgText = fs.readFileSync(cfgPath, 'utf8');
      const m = cfgText.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
      if (m && m[1]) {
        defaultModel = sanitizeModelName(m[1]);
        record(defaultModel, true);
      }
    } catch {
      // 忽略
    }
  }

  const codexAgentsDir = path.join(codexHome, 'agents');
  if (fs.existsSync(codexAgentsDir)) {
    try {
      for (const ent of fs.readdirSync(codexAgentsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.toml')) continue;
        const used = readModelFromCodexAgentToml(path.join(codexAgentsDir, ent.name));
        if (used) record(used, used === defaultModel);
      }
    } catch {
      // 忽略
    }
  }

  const presets = ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5', 'o3'];
  const localOptions = Array.from(detectedMap.entries())
    .sort(([a, ma], [b, mb]) => (ma.isDefault !== mb.isDefault ? (ma.isDefault ? -1 : 1) : a.localeCompare(b)))
    .map(([id, meta]) => ({
      value: id,
      label: meta.isDefault ? `${id}（Codex 当前默认）` : id,
      group: '本机已检测模型（Codex）',
      isDefault: meta.isDefault
    }));

  const presetOptions = presets
    .filter((id) => !detectedMap.has(id))
    .map((id) => ({
      value: id,
      label: `${id}（Codex 常用模型）`,
      group: 'Codex 常用模型'
    }));

  return [...localOptions, ...presetOptions];
}

function syncCodexAgentTomlFiles(normalizedModels, { codexHomeDir } = {}) {
  const codexHome = resolveCodexHomeDir(codexHomeDir);
  if (!fs.existsSync(codexHome)) return [];
  const codexAgentsDir = path.join(codexHome, 'agents');
  const codexFlowkitRoot = path.join(codexHome, 'flowkit');
  const srcAgentsDir = resolveFlowkitSourceAgentsDir();
  fs.mkdirSync(codexAgentsDir, { recursive: true });

  const updatedFiles = [];
  for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
    const targetTomlPath = path.join(codexAgentsDir, `${roleItem.id}.toml`);
    const srcMdPath = srcAgentsDir ? path.join(srcAgentsDir, `${roleItem.id}.md`) : '';
    let meta = {
      name: roleItem.id,
      description: roleItem.hint || roleItem.label,
      body: `You are ${roleItem.id}. Follow the flowkit workflow rules in ${codexFlowkitRoot}.`
    };
    if (srcMdPath && fs.existsSync(srcMdPath)) {
      try {
        const rawMd = fs.readFileSync(srcMdPath, 'utf8').replaceAll('${CLAUDE_PLUGIN_ROOT}', codexFlowkitRoot);
        const parsed = parseAgentMarkdownSource(rawMd);
        meta = {
          name: parsed.name || roleItem.id,
          description: parsed.description || meta.description,
          body: parsed.body || meta.body
        };
      } catch {
        // 容错回退
      }
    }
    const nextToml = buildCodexAgentToml({
      name: meta.name,
      description: meta.description,
      model: normalizedModels[roleItem.id] || '',
      instructions: meta.body
    });
    const prevToml = fs.existsSync(targetTomlPath) ? fs.readFileSync(targetTomlPath, 'utf8') : '';
    if (nextToml !== prevToml) {
      fs.writeFileSync(targetTomlPath, nextToml, 'utf8');
    }
    updatedFiles.push(targetTomlPath);
  }
  return updatedFiles;
}

/** 读取本机 flowkit 四角色模型配置（支持按不同 Agent CLI 独立配置，向后兼容旧扁平结构） */
export function readFlowkitAgentModels({ configPath, agentsDir, codebuddyHomeDir, codexHomeDir, claudeHomeDir } = {}) {
  const resolvedConfigPath = resolveFlowkitConfigPath(configPath);
  const resolvedCbAgentsDir = resolveCodeBuddyAgentsDir(agentsDir, codebuddyHomeDir);
  const resolvedCodexHome = resolveCodexHomeDir(codexHomeDir);
  const resolvedCodexAgentsDir = path.join(resolvedCodexHome, 'agents');
  const resolvedClaudeAgentsDir = path.join(resolveClaudeHomeDir(claudeHomeDir), 'agents');

  let parsedConfig = {};
  if (fs.existsSync(resolvedConfigPath)) {
    try {
      parsedConfig = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8')) || {};
    } catch {
      parsedConfig = {};
    }
  }

  const savedByCli =
    parsedConfig.agentModelsByCli && typeof parsedConfig.agentModelsByCli === 'object'
      ? parsedConfig.agentModelsByCli
      : {};
  const legacySavedMap =
    parsedConfig.agentModels && typeof parsedConfig.agentModels === 'object'
      ? parsedConfig.agentModels
      : {};

  const cbSaved = savedByCli.codebuddy && typeof savedByCli.codebuddy === 'object' ? savedByCli.codebuddy : legacySavedMap;
  const codexSaved = savedByCli.codex && typeof savedByCli.codex === 'object' ? savedByCli.codex : {};
  const claudeSaved = savedByCli.claude && typeof savedByCli.claude === 'object' ? savedByCli.claude : {};

  const readCliModels = (savedMap, fileReader) => {
    const result = {};
    for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
      const fromConfig = sanitizeModelName(savedMap[roleItem.id]);
      const fromFile = fileReader(roleItem.id);
      result[roleItem.id] = Object.prototype.hasOwnProperty.call(savedMap, roleItem.id) ? fromConfig : fromFile;
    }
    return result;
  };

  const cbModels = readCliModels(cbSaved, (roleId) =>
    readModelFromDeployedAgentFile(path.join(resolvedCbAgentsDir, `${roleId}.md`))
  );
  const codexModels = readCliModels(codexSaved, (roleId) =>
    readModelFromCodexAgentToml(path.join(resolvedCodexAgentsDir, `${roleId}.toml`))
  );
  const claudeModels = readCliModels(claudeSaved, (roleId) =>
    readModelFromDeployedAgentFile(path.join(resolvedClaudeAgentsDir, `${roleId}.md`))
  );

  const cbAvailable = detectAvailableAgentModelOptions({ codebuddyHomeDir, agentsDir: resolvedCbAgentsDir });
  const codexAvailable = detectAvailableCodexModelOptions({ codexHomeDir: resolvedCodexHome });
  const claudeAvailable = [
    { value: 'sonnet', label: 'sonnet（Claude Code 均衡主力）', group: 'Claude Code 常用别名' },
    { value: 'opus', label: 'opus（Claude Code 深度推理）', group: 'Claude Code 常用别名' },
    { value: 'haiku', label: 'haiku（Claude Code 快速轻量）', group: 'Claude Code 常用别名' }
  ];

  const byCli = {
    codebuddy: {
      cliId: 'codebuddy',
      label: 'CodeBuddy CLI',
      models: cbModels,
      availableModels: cbAvailable,
      agentsDir: resolvedCbAgentsDir,
      agentsDeployed: FLOWKIT_AGENT_ROLE_LIST.some((r) => fs.existsSync(path.join(resolvedCbAgentsDir, `${r.id}.md`)))
    },
    codex: {
      cliId: 'codex',
      label: 'Codex CLI',
      models: codexModels,
      availableModels: codexAvailable,
      agentsDir: resolvedCodexAgentsDir,
      agentsDeployed: FLOWKIT_AGENT_ROLE_LIST.some((r) => fs.existsSync(path.join(resolvedCodexAgentsDir, `${r.id}.toml`)))
    },
    claude: {
      cliId: 'claude',
      label: 'Claude Code',
      models: claudeModels,
      availableModels: claudeAvailable,
      agentsDir: resolvedClaudeAgentsDir,
      agentsDeployed: FLOWKIT_AGENT_ROLE_LIST.some((r) => fs.existsSync(path.join(resolvedClaudeAgentsDir, `${r.id}.md`)))
    }
  };

  return {
    roles: FLOWKIT_AGENT_ROLE_LIST,
    models: cbModels,
    availableModels: cbAvailable,
    agentsDir: resolvedCbAgentsDir,
    agentsDeployed: byCli.codebuddy.agentsDeployed,
    supportedClis: ['codebuddy', 'codex', 'claude'],
    byCli
  };
}

/**
 * 保存本机 flowkit 四角色模型配置（支持按 CLI 独立保存并同步落盘到对应 CLI 的 agents 目录）：
 * - 兼容旧格式：saveFlowkitAgentModels({ 'flowkit-analyst': '...' })（默认写入 codebuddy）
 * - 支持新格式：saveFlowkitAgentModels({ cliId: 'codex', models: { ... } }) 或 { byCli: { codebuddy: {...}, codex: {...} } }
 */
export function saveFlowkitAgentModels(inputPayload = {}, { configPath, agentsDir, codexHomeDir, claudeHomeDir } = {}) {
  const resolvedConfigPath = resolveFlowkitConfigPath(configPath);
  const resolvedCbAgentsDir = resolveCodeBuddyAgentsDir(agentsDir);
  const resolvedClaudeAgentsDir = path.join(resolveClaudeHomeDir(claudeHomeDir), 'agents');

  let configObject = {};
  if (fs.existsSync(resolvedConfigPath)) {
    try {
      configObject = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8')) || {};
    } catch {
      configObject = {};
    }
  }

  const existingByCli =
    configObject.agentModelsByCli && typeof configObject.agentModelsByCli === 'object'
      ? { ...configObject.agentModelsByCli }
      : {};
  if (!existingByCli.codebuddy && configObject.agentModels && typeof configObject.agentModels === 'object') {
    existingByCli.codebuddy = { ...configObject.agentModels };
  }

  const normalizeRoleMap = (rawMap) => {
    const normalized = {};
    for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
      const rawVal = rawMap && VALID_ROLE_ID_SET.has(roleItem.id) ? rawMap[roleItem.id] : '';
      normalized[roleItem.id] = sanitizeModelName(rawVal);
    }
    return normalized;
  };

  const targetCliSet = new Set();
  if (inputPayload && typeof inputPayload.cliId === 'string' && inputPayload.models && typeof inputPayload.models === 'object') {
    const cliKey = inputPayload.cliId.trim().toLowerCase();
    if (['codebuddy', 'codex', 'claude'].includes(cliKey)) {
      existingByCli[cliKey] = normalizeRoleMap(inputPayload.models);
      targetCliSet.add(cliKey);
    }
  } else if (inputPayload && inputPayload.byCli && typeof inputPayload.byCli === 'object') {
    for (const cliKey of ['codebuddy', 'codex', 'claude']) {
      if (inputPayload.byCli[cliKey] && typeof inputPayload.byCli[cliKey] === 'object') {
        existingByCli[cliKey] = normalizeRoleMap(inputPayload.byCli[cliKey]);
        targetCliSet.add(cliKey);
      }
    }
  } else {
    existingByCli.codebuddy = normalizeRoleMap(inputPayload || {});
    targetCliSet.add('codebuddy');
  }

  configObject.agentModelsByCli = existingByCli;
  if (existingByCli.codebuddy) {
    configObject.agentModels = existingByCli.codebuddy;
  }

  fs.mkdirSync(path.dirname(resolvedConfigPath), { recursive: true });
  fs.writeFileSync(resolvedConfigPath, `${JSON.stringify(configObject, null, 2)}\n`, 'utf8');

  const updatedFiles = [];
  const syncMarkdownAgents = (dirPath, modelMap) => {
    if (!fs.existsSync(dirPath)) return;
    for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
      const targetAgentPath = path.join(dirPath, `${roleItem.id}.md`);
      if (!fs.existsSync(targetAgentPath)) continue;
      const originalText = fs.readFileSync(targetAgentPath, 'utf8');
      const nextText = applyModelToAgentFrontmatter(originalText, modelMap[roleItem.id]);
      if (nextText !== originalText) {
        fs.writeFileSync(targetAgentPath, nextText, 'utf8');
      }
      updatedFiles.push(targetAgentPath);
    }
  };

  if (targetCliSet.has('codebuddy') && existingByCli.codebuddy) {
    syncMarkdownAgents(resolvedCbAgentsDir, existingByCli.codebuddy);
  }
  if (targetCliSet.has('codex') && existingByCli.codex) {
    updatedFiles.push(...syncCodexAgentTomlFiles(existingByCli.codex, { codexHomeDir }));
  }
  if (targetCliSet.has('claude') && existingByCli.claude) {
    syncMarkdownAgents(resolvedClaudeAgentsDir, existingByCli.claude);
  }

  return {
    ...readFlowkitAgentModels({
      configPath: resolvedConfigPath,
      agentsDir: resolvedCbAgentsDir,
      codexHomeDir,
      claudeHomeDir
    }),
    updatedFiles
  };
}
