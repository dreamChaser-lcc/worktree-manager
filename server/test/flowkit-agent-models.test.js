import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyModelToAgentFrontmatter,
  detectAvailableAgentModelOptions,
  readFlowkitAgentModels,
  saveFlowkitAgentModels
} from '../src/core/flowkit-agent-models.js';

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-fk-models-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('flowkit-agent-models', () => {
  it('applyModelToAgentFrontmatter 能注入、替换并在留空时移除 model 字段', () => {
    const rawMd = [
      '---',
      'name: flowkit-reviewer',
      'description: 静态代码审查',
      'enabled: true',
      '---',
      '',
      '# 正文标题'
    ].join('\n');

    const withModel = applyModelToAgentFrontmatter(rawMd, 'deepseek-v4-pro');
    expect(withModel).toContain('model: deepseek-v4-pro\n---');
    expect(withModel).toContain('# 正文标题');

    const replacedModel = applyModelToAgentFrontmatter(withModel, 'glm-5.1');
    expect(replacedModel).toContain('model: glm-5.1\n---');
    expect(replacedModel).not.toContain('deepseek-v4-pro');

    const clearedModel = applyModelToAgentFrontmatter(replacedModel, '   ');
    expect(clearedModel).not.toContain('model:');
    expect(clearedModel).toBe(rawMd);
  });

  it('saveFlowkitAgentModels 只写本机隔离目录的 config.json 与角色文件，保留原有 workspaceDir', () => {
    const tempRoot = makeTempDir();
    const configPath = path.join(tempRoot, '.flowkit', 'config.json');
    const agentsDir = path.join(tempRoot, '.codebuddy', 'agents');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    fs.writeFileSync(configPath, JSON.stringify({ workspaceDir: 'D:/data/flowkit' }, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(agentsDir, 'flowkit-reviewer.md'),
      '---\nname: flowkit-reviewer\nenabled: true\n---\n\n# Reviewer\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentsDir, 'flowkit-tester.md'),
      '---\nname: flowkit-tester\nenabled: true\nmodel: old-model\n---\n\n# Tester\n',
      'utf8'
    );

    const saved = saveFlowkitAgentModels(
      {
        'flowkit-reviewer': 'deepseek-v4-pro',
        'flowkit-tester': ''
      },
      { configPath, agentsDir }
    );

    expect(saved.models['flowkit-reviewer']).toBe('deepseek-v4-pro');
    expect(saved.models['flowkit-tester']).toBe('');
    expect(saved.agentsDeployed).toBe(true);

    const persistedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(persistedConfig.workspaceDir).toBe('D:/data/flowkit');
    expect(persistedConfig.agentModels['flowkit-reviewer']).toBe('deepseek-v4-pro');

    const reviewerContent = fs.readFileSync(path.join(agentsDir, 'flowkit-reviewer.md'), 'utf8');
    expect(reviewerContent).toContain('model: deepseek-v4-pro');

    const testerContent = fs.readFileSync(path.join(agentsDir, 'flowkit-tester.md'), 'utf8');
    expect(testerContent).not.toContain('model:');

    const reloaded = readFlowkitAgentModels({ configPath, agentsDir });
    expect(reloaded.models['flowkit-reviewer']).toBe('deepseek-v4-pro');
    expect(reloaded.models['flowkit-tester']).toBe('');
  });

  it('detectAvailableAgentModelOptions 自动从本机 .codebuddy 配置提取可用模型并置顶当前默认模型', () => {
    const tempHome = makeTempDir();
    const cbHome = path.join(tempHome, '.codebuddy');
    const agentsDir = path.join(cbHome, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });

    fs.writeFileSync(
      path.join(cbHome, 'settings.json'),
      JSON.stringify({ model: 'deepseek-v4.1-flash' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cbHome, 'chat-model-preferences-v2.json'),
      JSON.stringify({
        global: {
          lastModelId: 'deepseek-v4.1-flash',
          byModel: {
            'deepseek-v4.1-flash': { contextLength: '1M' },
            'deepseek-v4-pro': { contextLength: '1M' },
            'glm-5.4': { contextLength: '1M' }
          }
        }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentsDir, 'custom-role.md'),
      '---\nname: custom\nmodel: glm-5.1\n---\n',
      'utf8'
    );

    const options = detectAvailableAgentModelOptions({ codebuddyHomeDir: cbHome, agentsDir });
    expect(options[0]).toMatchObject({
      value: 'deepseek-v4.1-flash',
      isDefault: true,
      group: '本机已检测模型（CodeBuddy）'
    });
    expect(options[0].label).toContain('当前默认');
    expect(options.map((item) => item.value)).toEqual(
      expect.arrayContaining(['deepseek-v4.1-flash', 'deepseek-v4-pro', 'glm-5.4', 'glm-5.1', 'sonnet'])
    );
  });
});
