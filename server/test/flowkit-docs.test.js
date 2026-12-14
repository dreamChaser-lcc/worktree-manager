import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { startTestServer } from './helpers/test-server.js';

/**
 * flowkit 文档接口：读任务记录与知识库、路径越界与超限的拦截。
 * 用一个临时任务目录 + 临时位置指针，不碰真实的任务目录。
 */
let tempRootDirectory;
let workspaceDirectory;
let serverInstance;
let configFilePath;

function writeWorkspaceFile(relativePath, content) {
  const targetPath = path.join(workspaceDirectory, relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, 'utf8');
}

function writeTaskFile(taskId, taskObject, documentMap) {
  writeWorkspaceFile(`tasks/${taskId}/task.json`, JSON.stringify(taskObject, null, 2));
  for (const [fileName, fileContent] of Object.entries(documentMap)) {
    writeWorkspaceFile(`tasks/${taskId}/${fileName}`, fileContent);
  }
}

async function requestJson(method, pathWithQuery, requestBody) {
  const requestOptions = { method, headers: { 'Content-Type': 'application/json' } };
  if (requestBody !== undefined) requestOptions.body = JSON.stringify(requestBody);
  const response = await fetch(`${serverInstance.baseUrl}${pathWithQuery}`, requestOptions);
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  tempRootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'flowkit-docs-'));
  workspaceDirectory = path.join(tempRootDirectory, 'workspace');
  fs.mkdirSync(workspaceDirectory, { recursive: true });
  configFilePath = path.join(tempRootDirectory, 'config.json');
  fs.writeFileSync(configFilePath, JSON.stringify({ workspaceDir: workspaceDirectory }), 'utf8');
  process.env.FLOWKIT_CONFIG = configFilePath;

  writeTaskFile(
    'T-20261204-sample',
    {
      id: 'T-20261204-sample',
      title: '示例任务',
      taskType: 'bug',
      bugSeverity: '严重',
      phase: 'P2-plan',
      verifyLevel: 'L2',
      gates: { g1: false, g2: false },
      createdAt: '2026-12-04T10:00:00.000Z',
      updatedAt: '2026-12-04T10:30:00.000Z'
    },
    { 'input.md': '# 输入\n', 'plan.md': '# 方案\n', '测试用例与自测结果.md': '# 用例\n', 'apidoc-frontend.md': '# 接口文档\n' }
  );
  writeTaskFile(
    'T-20261205-newer',
    {
      id: 'T-20261205-newer',
      title: '更新的任务',
      taskType: 'requirement',
      phase: 'done',
      verifyLevel: 'L0',
      gates: { g1: true, g2: true },
      roundList: [
        { round: 1, type: 'requirement', startedAt: '2026-12-05T10:00:00.000Z', finishedAt: '2026-12-05T10:30:00.000Z' },
        { round: 2, type: 'bug', status: 'awaiting-confirm', severity: '一般', startedAt: '2026-12-05T10:30:00.000Z', finishedAt: null }
      ],
      createdAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T11:00:00.000Z'
    },
    { 'input.md': '# 输入2\n', '测试用例与自测结果.md': '# 用例2\n' }
  );
  writeWorkspaceFile('knowledge/INDEX.md', '# 知识库目录\n');
  writeWorkspaceFile('knowledge/profiles/sample-project.md', '# 项目画像\n');
  writeWorkspaceFile('knowledge/lessons/布局与样式.md', '# 通用经验\n');
  writeWorkspaceFile('huge.md', 'x'.repeat(2 * 1024 * 1024 + 1));
  fs.symlinkSync(os.homedir(), path.join(workspaceDirectory, 'outside-link'), 'junction');

  serverInstance = await startTestServer(createApp());
});

afterAll(async () => {
  await serverInstance.close();
  fs.rmSync(tempRootDirectory, { recursive: true, force: true });
  delete process.env.FLOWKIT_CONFIG;
});

describe('flowkit 文档接口', () => {
  it('未初始化时返回 initialized=false，不报错', async () => {
    fs.renameSync(configFilePath, `${configFilePath}.bak`);
    try {
      const { status, body } = await requestJson('GET', '/api/flowkit/overview');
      expect(status).toBe(200);
      expect(body.initialized).toBe(false);
    } finally {
      fs.renameSync(`${configFilePath}.bak`, configFilePath);
    }
  });

  it('任务列表按更新时间倒序，并带知识库概况', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/overview');
    expect(status).toBe(200);
    expect(body.initialized).toBe(true);
    expect(body.taskList.map((taskItem) => taskItem.id)).toEqual(['T-20261205-newer', 'T-20261204-sample']);
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261204-sample').taskType).toBe('bug');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261204-sample').bugSeverity).toBe('严重');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').taskType).toBe('requirement');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').bugSeverity).toBe(null);
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').roundCount).toBe(2);
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').bugRoundCount).toBe(1);
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').currentRoundType).toBe('bug');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').currentRoundStatus).toBe('awaiting-confirm');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261205-newer').currentRoundStatusLabel).toBe('待确认');
    expect(body.taskList.find((taskItem) => taskItem.id === 'T-20261204-sample').roundCount).toBe(1);
    expect(body.knowledge.profileNameList).toEqual(['sample-project']);
    expect(body.knowledge.lessonCategoryList).toEqual(['布局与样式']);
  });

  it('任务详情列出存在的文档，缺的标记 exists=false，目录里的其他文件也列出', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/tasks/T-20261204-sample');
    expect(status).toBe(200);
    const documentMap = Object.fromEntries(body.documentList.map((item) => [item.key, item]));
    expect(documentMap.input.exists).toBe(true);
    expect(documentMap.verification.exists).toBe(false);
    expect(documentMap.knowledgeDraft.exists).toBe(false);
    // 标准文档排在前，其余文件按文件名追加在后：接口文档副本、状态文件都能读
    expect(body.documentList.slice(0, 6).map((item) => item.key)).toEqual([
      'input',
      'plan',
      'cases',
      'selfTest',
      'verification',
      'knowledgeDraft'
    ]);
    expect(documentMap.selfTest.exists).toBe(false);
    expect(body.documentList.slice(6).map((item) => item.fileName)).toEqual(['apidoc-frontend.md', 'task.json']);
  });

  it('已完成的任务若没有 self-test.json，把测试用例页签放到第一位', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/tasks/T-20261205-newer');
    expect(status).toBe(200);
    expect(body.task.phase).toBe('done');
    expect(body.documentList[0].key).toBe('cases');
    expect(body.documentList[0].exists).toBe(true);
    expect(body.documentList[1].key).toBe('input');
  });

  it('进入验收或已完成且存在 self-test.json 时，把自测信息页签放到第一位', async () => {
    writeWorkspaceFile(
      'tasks/T-20261205-newer/self-test.json',
      JSON.stringify({ schemaVersion: 1, entries: [{ label: '管理台', url: 'http://dev.vzan.com:4547' }] }, null, 2)
    );
    try {
      const { status, body } = await requestJson('GET', '/api/flowkit/tasks/T-20261205-newer');
      expect(status).toBe(200);
      expect(body.documentList[0].key).toBe('selfTest');
      expect(body.documentList[0].exists).toBe(true);
      expect(body.documentList[0].label).toBe('自测信息');
    } finally {
      fs.rmSync(path.join(workspaceDirectory, 'tasks/T-20261205-newer/self-test.json'), { force: true });
    }
  });

  it('读文件返回内容', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/file?path=knowledge%2FINDEX.md');
    expect(status).toBe(200);
    expect(body.content).toContain('知识库目录');
  });

  it('拒绝 ../ 越界', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/file?path=..%2F..%2FWindows%2Fwin.ini');
    expect(status).toBe(400);
    expect(body.details.code).toBe('FLOWKIT_PATH_OUT_OF_WORKSPACE');
  });

  it('拒绝指向任务目录外的符号链接', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/file?path=outside-link');
    // 有权限时解析到目录外（SYMLINK_OUT_OF_WORKSPACE），无权限解析不了（PATH_UNRESOLVABLE），两种情况都必须拒绝
    expect(status).toBe(400);
    expect(['FLOWKIT_SYMLINK_OUT_OF_WORKSPACE', 'FLOWKIT_PATH_UNRESOLVABLE']).toContain(body.details.code);
  });

  it('超过 2 MB 的文件不返回内容', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/file?path=huge.md');
    expect(status).toBe(400);
    expect(body.details.code).toBe('FLOWKIT_FILE_TOO_LARGE');
  });

  it('读取不存在的任务返回 404', async () => {
    const { status, body } = await requestJson('GET', '/api/flowkit/tasks/T-not-exist');
    expect(status).toBe(404);
    expect(body.details.code).toBe('FLOWKIT_TASK_NOT_FOUND');
  });

  it('任务 ID 含非法字符时返回 400', async () => {
    const { status } = await requestJson('GET', '/api/flowkit/tasks/..%2Fsecret');
    expect(status).toBe(400);
  });

  it('打开编辑器只接受任务目录内的文件', async () => {
    const outsideResult = await requestJson('POST', '/api/flowkit/open-in-editor', { path: '../outside.md' });
    expect(outsideResult.status).toBe(400);
    expect(outsideResult.body.details.code).toBe('FLOWKIT_PATH_OUT_OF_WORKSPACE');
  });

  it('asset 接口正常返回任务目录内的图片，拒绝越界与非图片文件', async () => {
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const assetPath = path.join(workspaceDirectory, 'tasks/T-20261205-newer/assets/shot.png');
    fs.mkdirSync(path.dirname(assetPath), { recursive: true });
    fs.writeFileSync(assetPath, pngBytes);

    const okResponse = await fetch(
      `${serverInstance.baseUrl}/api/flowkit/asset?path=${encodeURIComponent('tasks/T-20261205-newer/assets/shot.png')}`
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers.get('content-type')).toContain('image/png');
    const bodyBuffer = Buffer.from(await okResponse.arrayBuffer());
    expect(bodyBuffer.equals(pngBytes)).toBe(true);

    const nonImageResult = await requestJson('GET', '/api/flowkit/asset?path=knowledge%2FINDEX.md');
    expect(nonImageResult.status).toBe(400);
    expect(nonImageResult.body.details.code).toBe('FLOWKIT_ASSET_UNSUPPORTED_TYPE');

    const outsideAssetResult = await requestJson('GET', '/api/flowkit/asset?path=..%2Fsecret.png');
    expect(outsideAssetResult.status).toBe(400);
    expect(outsideAssetResult.body.details.code).toBe('FLOWKIT_PATH_OUT_OF_WORKSPACE');
  });
});
