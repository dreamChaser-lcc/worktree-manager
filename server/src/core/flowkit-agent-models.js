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

/** 读取本机 flowkit 四角色模型配置（全空代表全部跟随主会话模型） */
export function readFlowkitAgentModels({ configPath, agentsDir, codebuddyHomeDir } = {}) {
  const resolvedConfigPath = resolveFlowkitConfigPath(configPath);
  const resolvedAgentsDir = resolveCodeBuddyAgentsDir(agentsDir, codebuddyHomeDir);

  let savedMap = {};
  if (fs.existsSync(resolvedConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'));
      if (parsed && typeof parsed.agentModels === 'object' && parsed.agentModels !== null) {
        savedMap = parsed.agentModels;
      }
    } catch {
      savedMap = {};
    }
  }

  const models = {};
  for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
    const fromConfig = sanitizeModelName(savedMap[roleItem.id]);
    const fromDeployedFile = readModelFromDeployedAgentFile(path.join(resolvedAgentsDir, `${roleItem.id}.md`));
    models[roleItem.id] = Object.prototype.hasOwnProperty.call(savedMap, roleItem.id) ? fromConfig : fromDeployedFile;
  }

  return {
    roles: FLOWKIT_AGENT_ROLE_LIST,
    models,
    availableModels: detectAvailableAgentModelOptions({ codebuddyHomeDir, agentsDir: resolvedAgentsDir }),
    agentsDir: resolvedAgentsDir,
    agentsDeployed: FLOWKIT_AGENT_ROLE_LIST.some((roleItem) =>
      fs.existsSync(path.join(resolvedAgentsDir, `${roleItem.id}.md`))
    )
  };
}

/**
 * 保存本机 flowkit 四角色模型配置：
 * 1. 写入本机 ~/.flowkit/config.json 的 agentModels（保留原有 workspaceDir 等其他字段）；
 * 2. 同步更新本机 ~/.codebuddy/agents/flowkit-*.md 的 frontmatter `model:` 行（绝不修改仓库源码）。
 */
export function saveFlowkitAgentModels(inputModels = {}, { configPath, agentsDir } = {}) {
  const resolvedConfigPath = resolveFlowkitConfigPath(configPath);
  const resolvedAgentsDir = resolveCodeBuddyAgentsDir(agentsDir);

  let configObject = {};
  if (fs.existsSync(resolvedConfigPath)) {
    try {
      configObject = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8')) || {};
    } catch {
      configObject = {};
    }
  }

  const normalizedModels = {};
  for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
    const rawVal =
      inputModels && VALID_ROLE_ID_SET.has(roleItem.id) ? inputModels[roleItem.id] : '';
    normalizedModels[roleItem.id] = sanitizeModelName(rawVal);
  }

  configObject.agentModels = normalizedModels;
  fs.mkdirSync(path.dirname(resolvedConfigPath), { recursive: true });
  fs.writeFileSync(resolvedConfigPath, `${JSON.stringify(configObject, null, 2)}\n`, 'utf8');

  const updatedFiles = [];
  if (fs.existsSync(resolvedAgentsDir)) {
    for (const roleItem of FLOWKIT_AGENT_ROLE_LIST) {
      const targetAgentPath = path.join(resolvedAgentsDir, `${roleItem.id}.md`);
      if (!fs.existsSync(targetAgentPath)) continue;
      const originalText = fs.readFileSync(targetAgentPath, 'utf8');
      const nextText = applyModelToAgentFrontmatter(originalText, normalizedModels[roleItem.id]);
      if (nextText !== originalText) {
        fs.writeFileSync(targetAgentPath, nextText, 'utf8');
      }
      updatedFiles.push(targetAgentPath);
    }
  }

  return {
    ...readFlowkitAgentModels({ configPath: resolvedConfigPath, agentsDir: resolvedAgentsDir }),
    updatedFiles
  };
}
