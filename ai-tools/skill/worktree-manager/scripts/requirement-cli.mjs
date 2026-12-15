#!/usr/bin/env node
/**
 * worktree-manager Skill 极简 CLI（零依赖，Node >= 18）
 *
 * 两个子命令直调平台一站式接口，省去常驻 MCP 的 token 开销，也避免 Windows 下 curl JSON 转义问题：
 *   node requirement-cli.mjs prepare [--projects userlive,vzanlivemobile]
 *   node requirement-cli.mjs create --file <payload.json>
 */
import fs from 'node:fs';
import path from 'node:path';

const API_BASE_URL = (process.env.WORKTREE_MANAGER_API || 'http://127.0.0.1:5210').replace(/\/+$/, '');

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }, null, 2));
  process.exit(1);
}

async function callJsonApi(method, requestPath, requestBody, timeoutMs = 90000) {
  let response;
  try {
    response = await fetch(`${API_BASE_URL}${requestPath}`, {
      method,
      headers: requestBody ? { 'Content-Type': 'application/json' } : undefined,
      body: requestBody ? JSON.stringify(requestBody) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    fail(`无法连接 worktree-manager 平台（${API_BASE_URL}）：${err.message}`);
  }
  const rawText = await response.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = { rawText };
  }
  if (!response.ok) {
    fail((parsed && (parsed.error || parsed.message)) || `HTTP ${response.status}`);
  }
  return parsed;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'prepare') {
    const projectsIndex = rest.indexOf('--projects');
    const projectsValue = projectsIndex >= 0 ? String(rest[projectsIndex + 1] || '').trim() : '';
    const query = projectsValue ? `?projects=${encodeURIComponent(projectsValue)}` : '';
    const data = await callJsonApi('GET', `/api/agent-commander/prepare-requirement${query}`, null, 15000);
    console.log(JSON.stringify({ ok: true, ...data }, null, 2));
    return;
  }

  if (command === 'create') {
    const fileIndex = rest.indexOf('--file');
    const filePath = fileIndex >= 0 ? String(rest[fileIndex + 1] || '').trim() : '';
    if (!filePath) fail('请用 --file <json路径> 指定创建参数文件');
    const resolvedFile = path.resolve(filePath);
    if (!fs.existsSync(resolvedFile)) fail(`参数文件不存在：${resolvedFile}`);
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'));
    } catch (err) {
      fail(`参数文件 JSON 解析失败：${err.message}`);
    }
    const result = await callJsonApi('POST', '/api/agent-commander/create-requirement-one-stop', payload, 120000);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  fail('用法：node requirement-cli.mjs prepare [--projects a,b] | create --file <payload.json>');
}

main();
