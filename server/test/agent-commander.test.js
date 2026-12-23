import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { persistenceManager } from '../src/storage/persistence-manager.js';
import {
  buildAgentLaunchArgv,
  detectCodeBuddySubagentFocus,
  detectHerdrTerminalAgentInfo,
  hasUnsubmittedCodexDraft
} from '../src/core/herdr-agent-runner.js';
import { startTestServer } from './helpers/test-server.js';

let tempRootDirectory;
let workspaceDirectory;
let configFilePath;
let serverInstance;

async function requestJson(method, pathWithQuery, requestBody) {
  const options = { method, headers: { 'Content-Type': 'application/json' } };
  if (requestBody !== undefined) options.body = JSON.stringify(requestBody);
  const response = await fetch(`${serverInstance.baseUrl}${pathWithQuery}`, options);
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  tempRootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-commander-'));
  workspaceDirectory = path.join(tempRootDirectory, 'flowkit-ws');
  configFilePath = path.join(tempRootDirectory, 'flowkit-config.json');
  fs.mkdirSync(path.join(workspaceDirectory, 'tasks', 'T-20261214-demo'), { recursive: true });
  fs.writeFileSync(configFilePath, JSON.stringify({ workspaceDir: workspaceDirectory }), 'utf8');
  fs.writeFileSync(
    path.join(workspaceDirectory, 'tasks', 'T-20261214-demo', 'task.json'),
    JSON.stringify(
      {
        id: 'T-20261214-demo',
        title: '测试接力需求',
        taskType: 'requirement',
        phase: 'P2-plan',
        verifyLevel: 'L2',
        gates: { g1: false, g2: false },
        repos: [{ name: 'demo-web', worktreePath: path.join(tempRootDirectory, 'wt', 'demo-web') }],
        createdAt: '2026-12-14T08:00:00.000Z',
        updatedAt: '2026-12-14T09:00:00.000Z'
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceDirectory, 'tasks', 'T-20261214-demo', 'input.md'),
    '# 输入\n\n## 需求澄清结论\n\n- 只改列表页筛选条件\n',
    'utf8'
  );
  process.env.FLOWKIT_CONFIG = configFilePath;
  serverInstance = await startTestServer(createApp());
});

afterAll(async () => {
  await serverInstance.close();
  fs.rmSync(tempRootDirectory, { recursive: true, force: true });
  delete process.env.FLOWKIT_CONFIG;
});

describe('Agent 指挥台接口', () => {
  it('overview 返回环境状态、CLI 列表与 KPI', async () => {
    const { status, body } = await requestJson('GET', '/api/agent-commander/overview');
    expect(status).toBe(200);
    expect(Array.isArray(body.agentCliList)).toBe(true);
    expect(body.agentCliList.length).toBeGreaterThanOrEqual(4);
    expect(body.kpi).toHaveProperty('runningTerminals');
    expect(body.kpi).toHaveProperty('waitingGates');
    expect(body.kpi).toHaveProperty('highTurnTerminals');
    expect(Array.isArray(body.items)).toBe(true);
  });

  it('handoff 接口可按 taskId 或 cwd 返回精简交接摘要', async () => {
    const byId = await requestJson('GET', '/api/agent-commander/handoff?taskId=T-20261214-demo');
    expect(byId.status).toBe(200);
    expect(byId.body.taskId).toBe('T-20261214-demo');
    expect(byId.body.promptText).toContain('只改列表页筛选条件');

    const wtPath = path.join(tempRootDirectory, 'wt', 'demo-web');
    const byCwd = await requestJson(
      'GET',
      `/api/agent-commander/handoff?cwd=${encodeURIComponent(wtPath)}`
    );
    expect(byCwd.status).toBe(200);
    expect(byCwd.body.taskId).toBe('T-20261214-demo');
  });

  it('dispatch 缺少 requirementTaskId 时返回 400', async () => {
    const { status } = await requestJson('POST', '/api/agent-commander/dispatch', { action: 'fix' });
    expect(status).toBe(400);
  });

  it('prepare-requirement 返回基于 git user.name 的推荐分支格式与默认配置', async () => {
    const { status, body } = await requestJson('GET', '/api/agent-commander/prepare-requirement');
    expect(status).toBe(200);
    expect(typeof body.branchPrefix).toBe('string');
    expect(body.branchPrefix.length).toBeGreaterThan(0);
    expect(body.suggestedBranchPattern).toContain(body.branchPrefix);
    expect(body.defaultDependencyStrategy).toBe('install');
    expect(body.defaultStageTag).toBe('待开发');
    expect(Array.isArray(body.knownProjects)).toBe(true);
  });

  it('detectHerdrTerminalAgentInfo 能准确区分 Agent 终端与普通命令行/dev server 终端', () => {
    const normalShell = detectHerdrTerminalAgentInfo(
      { agent: 'powershell.exe', tabName: '2', turn: 0, labels: {}, paneApp: '' },
      { outputText: '[@vue/compiler-sfc] ready built in 0.85s' }
    );
    expect(normalShell.isAgentTerminal).toBe(false);
    expect(normalShell.agentKind).toBe('shell');

    const namedAgent = detectHerdrTerminalAgentInfo({
      agent: 'powershell.exe',
      tabName: '需求开发(codebuddy)',
      turn: 0,
      labels: {},
      paneApp: ''
    });
    expect(namedAgent.isAgentTerminal).toBe(true);
    expect(namedAgent.agentKind).toBe('codebuddy');

    const manuallyLaunchedAgent = detectHerdrTerminalAgentInfo(
      { agent: 'powershell.exe', tabName: '2', turn: 0, labels: {}, paneApp: '' },
      { outputText: 'deepseek-v4.1-flash high   bypass permissions on (meta+m to cycle)' }
    );
    expect(manuallyLaunchedAgent.isAgentTerminal).toBe(true);
    expect(manuallyLaunchedAgent.reason).toBe('screen-signature');
  });

  it('requirements/:id/usage 接口不存在需求时返回 404，存在需求时返回结构化统计结果', async () => {
    const missing = await requestJson('GET', '/api/agent-commander/requirements/nonexistent-id/usage');
    expect(missing.status).toBe(404);

    const reqId = 'req-usage-test-1';
    const spy = vi.spyOn(persistenceManager, 'findRequirementTaskById').mockResolvedValueOnce({
      id: reqId,
      requirementName: '用量统计测试需求',
      branchName: 'feat/usage-test',
      projectList: [
        {
          projectName: 'demo-web',
          repoPath: path.join(tempRootDirectory, 'repo', 'demo-web'),
          worktreePath: path.join(tempRootDirectory, 'wt', 'demo-web')
        }
      ]
    });

    try {
      const usageRes = await requestJson('GET', `/api/agent-commander/requirements/${encodeURIComponent(reqId)}/usage`);
      expect(usageRes.status).toBe(200);
      expect(usageRes.body.requirementTaskId).toBe(reqId);
      expect(usageRes.body.summary).toBeTruthy();
      expect(Array.isArray(usageRes.body.models)).toBe(true);
      expect(Array.isArray(usageRes.body.sessions)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('detectCodeBuddySubagentFocus 能准确区分主会话输入与停留在子 Agent 焦点的终端屏幕', () => {
    const subagentPromptScreen = [
      '────────────────────────────────────────────',
      '> Message @flowkit-analyst-1...          @flowkit-analyst-1',
      '────────────────────────────────────────────',
      'custom-local:auto/gpt-6-astra high   bypass permissions on'
    ].join('\n');
    const r1 = detectCodeBuddySubagentFocus(subagentPromptScreen);
    expect(r1.inSubagentFocus).toBe(true);
    expect(r1.targetAgent).toBe('flowkit-analyst-1');

    const pickerScreen = [
      '↑/↓ to select · Enter to view · x to stop/clear',
      '  • main',
      '  1 flowkit-implementer agent running',
      '> • flowkit-implementer @flowkit-implementer 修订代码'
    ].join('\n');
    const r2 = detectCodeBuddySubagentFocus(pickerScreen);
    expect(r2.inSubagentFocus).toBe(true);
    expect(r2.targetAgent).toBe('flowkit-implementer');

    const mainScreen = [
      '────────────────────────────────────────────',
      '> 下一步                                     ↵ send',
      '────────────────────────────────────────────',
      'custom-local:auto/gpt-6.2-sol high · ← for agents'
    ].join('\n');
    const r3 = detectCodeBuddySubagentFocus(mainScreen);
    expect(r3.inSubagentFocus).toBe(false);
  });

  it('buildAgentLaunchArgv 正确拼装 Codex CLI 的普通启动与 resume --last 参数', () => {
    const codexCli = { id: 'codex', command: 'codex', args: [] };
    expect(buildAgentLaunchArgv(codexCli, 'bypass', { continueLastSession: false })).toEqual([
      'codex',
      '--dangerously-bypass-approvals-and-sandbox'
    ]);
    expect(buildAgentLaunchArgv(codexCli, 'bypass', { continueLastSession: true })).toEqual([
      'codex',
      'resume',
      '--last',
      '--dangerously-bypass-approvals-and-sandbox'
    ]);
    expect(buildAgentLaunchArgv(codexCli, 'acceptEdits', { continueLastSession: true })).toEqual([
      'codex',
      'resume',
      '--last',
      '--full-auto'
    ]);
  });

  it('hasUnsubmittedCodexDraft 能准确检测 Codex 输入行中滞留未提交的草稿', () => {
    const stuckScreen = [
      '• 哈喽～ 今天有什么需要我帮忙的？',
      '› 请帮我看一下这个接口报错原因',
      '  vz/gpt-6.2-astra high · D:\\ws'
    ].join('\n');
    expect(hasUnsubmittedCodexDraft(stuckScreen, '请帮我看一下这个接口报错原因')).toBe(true);

    const submittedScreen = [
      '› 请帮我看一下这个接口报错原因',
      '• 好的，我来查一下',
      '› ',
      '  vz/gpt-6.2-astra high · D:\\ws'
    ].join('\n');
    expect(hasUnsubmittedCodexDraft(submittedScreen, '请帮我看一下这个接口报错原因')).toBe(false);
  });
});
