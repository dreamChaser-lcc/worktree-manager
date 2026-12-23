#!/usr/bin/env node
/**
 * ai-tools 安装脚本：部署 skill，并输出 MCP 注册配置。
 *
 * 用法（在仓库根目录执行）：
 *   node ai-tools/install.mjs                     装到当前项目（.codebuddy/skills）
 *   node ai-tools/install.mjs --global            装到用户目录（所有项目可用）
 *   node ai-tools/install.mjs --install-deps      额外执行 mcp-server 的 npm install
 *   node ai-tools/install.mjs --print-only        只打印配置，不改磁盘
 *   node ai-tools/install.mjs --deploy-flowkit    额外部署 flowkit：完整副本到 ~/.codebuddy/flowkit，
 *                                                  skill 到 ~/.codebuddy/skills/，角色到 ~/.codebuddy/agents/
 *                                                  （skill 和角色里的 ${CLAUDE_PLUGIN_ROOT} 会替换成副本目录）
 *   node ai-tools/install.mjs --deploy-flowkit-only  只部署 flowkit，跳过 worktree-manager 的 skill 和 MCP 部分
 *
 * flowkit 的完整安装方式（插件 / 手动复制 / 本脚本）见 ai-tools/flowkit/README.md。
 *
 * 全局安装会额外把 mcp-server 复制到 ~/.codebuddy/mcp-servers/worktree-manager/，
 * 与仓库解耦：仓库移动或删除都不影响已装的工具；升级时重跑本脚本覆盖即可。
 *
 * 换电脑后的完整流程见 ai-tools/README.md。
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const aiToolsDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRootDirectory = path.resolve(aiToolsDirectory, '..');
const skillSourceDirectory = path.join(aiToolsDirectory, 'skill', 'worktree-manager');
const mcpSourceDirectory = path.join(aiToolsDirectory, 'mcp-server');

const argumentList = process.argv.slice(2);
const flagSet = new Set(argumentList.filter((argumentItem) => argumentItem.startsWith('--')));

const printOnly = flagSet.has('--print-only');
const installDeps = flagSet.has('--install-deps');
const globalInstall = flagSet.has('--global');
const deployFlowkit = flagSet.has('--deploy-flowkit') || flagSet.has('--deploy-flowkit-only');
const deployFlowkitOnly = flagSet.has('--deploy-flowkit-only');

const flowkitPluginSourceDirectory = path.join(aiToolsDirectory, 'flowkit');
const flowkitSkillSourceDirectory = path.join(aiToolsDirectory, 'flowkit', 'skills');
const flowkitSkillNameList = ['flowkit', 'fk-start', 'fk-fix', 'fk-test', 'fk-status', 'fk-next', 'fk-done', 'fk-handoff'];
const flowkitAgentNameList = ['flowkit-analyst', 'flowkit-implementer', 'flowkit-reviewer', 'flowkit-tester'];
/** skill 和角色文件里引用插件目录的变量，部署时替换成实际的副本目录 */
const flowkitPluginRootToken = '${CLAUDE_PLUGIN_ROOT}';

const userCodeBuddyDirectory = path.join(os.homedir(), '.codebuddy');
/** flowkit 的完整副本放这里：脚本、规则、模板都在其中，仓库移动或删除不影响已装的 flowkit */
const flowkitRuntimeDirectory = path.join(userCodeBuddyDirectory, 'flowkit');

/** skill 部署目标：项目级 .codebuddy/skills 或用户级 ~/.codebuddy/skills */
const skillTargetDirectory = globalInstall
  ? path.join(userCodeBuddyDirectory, 'skills', 'worktree-manager')
  : path.join(projectRootDirectory, '.codebuddy', 'skills', 'worktree-manager');

/** MCP 运行位置：全局安装时复制到用户目录，与仓库解耦 */
const mcpRuntimeDirectory = globalInstall
  ? path.join(userCodeBuddyDirectory, 'mcp-servers', 'worktree-manager')
  : mcpSourceDirectory;

const mcpEntryPath = path.join(mcpRuntimeDirectory, 'index.js');

function printHeader(titleText) {
  console.log(`\n=== ${titleText} ===`);
}

/** 1. 部署 skill：整体覆盖，避免残留旧文件 */
function deploySkill() {
  printHeader('部署 skill');
  if (!existsSync(skillSourceDirectory)) {
    console.error(`✗ 找不到 skill 源目录：${skillSourceDirectory}`);
    process.exitCode = 1;
    return;
  }
  if (printOnly) {
    console.log(`[dry-run] 将复制 ${skillSourceDirectory}`);
    console.log(`       →  ${skillTargetDirectory}`);
    return;
  }
  rmSync(skillTargetDirectory, { recursive: true, force: true });
  mkdirSync(path.dirname(skillTargetDirectory), { recursive: true });
  cpSync(skillSourceDirectory, skillTargetDirectory, { recursive: true });
  console.log(`✓ 已部署到 ${skillTargetDirectory}`);
  console.log(
    globalInstall
      ? '  所有项目都能识别这个 skill，无需在每个仓库里重复部署。'
      : '  重启 CodeBuddy（或重开项目）后，skill 会在本项目中自动加载。'
  );
}

/** 2. 全局安装时把 mcp-server 复制到用户目录，脱离仓库路径 */
function deployMcpServer() {
  if (!globalInstall) {
    return;
  }
  printHeader('复制 MCP server 到用户目录');
  if (printOnly) {
    console.log(`[dry-run] 将复制 ${mcpSourceDirectory}`);
    console.log(`       →  ${mcpRuntimeDirectory}`);
    return;
  }
  // 只覆盖源码，保留已有的 node_modules，避免每次都要重装依赖
  mkdirSync(mcpRuntimeDirectory, { recursive: true });
  cpSync(path.join(mcpSourceDirectory, 'index.js'), path.join(mcpRuntimeDirectory, 'index.js'));
  cpSync(path.join(mcpSourceDirectory, 'package.json'), path.join(mcpRuntimeDirectory, 'package.json'));
  console.log(`✓ 已部署到 ${mcpRuntimeDirectory}`);
  console.log('  该副本独立于仓库：仓库移动或删除都不影响已装的 MCP。');
}

/** 3. 打印 MCP 注册片段：路径按安装位置生成，直接粘进 mcp.json */
function printMcpConfig() {
  printHeader('MCP 注册配置');
  const configEntry = {
    command: 'node',
    args: [mcpEntryPath],
    env: { WORKTREE_MANAGER_API: 'http://127.0.0.1:5210' },
    type: 'stdio',
    timeout: 60000,
    disabled: false
  };
  const configFilePath =
    process.platform === 'win32'
      ? '%USERPROFILE%\\.codebuddy\\mcp.json'
      : '~/.codebuddy/mcp.json';
  console.log(`把下面这段加到 ${configFilePath} 的 mcpServers 里：\n`);
  console.log(`"worktree-manager": ${JSON.stringify(configEntry, null, 2)}`);
  console.log(
    globalInstall
      ? '\n该配置指向用户目录下的副本，注册一次对所有项目生效。配置本身是全局文件，添加前请先备份。'
      : '\n注意：mcp.json 是全局配置（所有项目共享），但这里的 args 指向本仓库路径，仓库移动后需要改这一行；想彻底解耦请用 --global。'
  );
}

/** 4. 可选：安装 MCP server 依赖 */
function installMcpDependencies() {
  printHeader('安装 MCP 依赖');
  if (printOnly) {
    console.log(`[dry-run] 将在 ${mcpRuntimeDirectory} 执行 npm install`);
    return;
  }
  if (!installDeps) {
    console.log('跳过（如需自动安装，追加 --install-deps；或手动执行）：');
    console.log(`  cd "${mcpRuntimeDirectory}" && npm install`);
    return;
  }
  if (!existsSync(path.join(mcpRuntimeDirectory, 'package.json'))) {
    console.error(`✗ 目标目录缺少 package.json：${mcpRuntimeDirectory}`);
    process.exitCode = 1;
    return;
  }
  const installResult = spawnSync('npm', ['install'], {
    cwd: mcpRuntimeDirectory,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (installResult.status === 0) {
    console.log('✓ 依赖安装完成');
  } else {
    console.error('✗ 依赖安装失败，请手动进入该目录执行 npm install');
    process.exitCode = 1;
  }
}

/** 把 skill / 角色文件里的插件目录变量替换成已部署的 flowkit 目录后写出（可选注入本机配置的 model 字段） */
function writeMarkdownWithResolvedRoot(
  sourceFilePath,
  targetFilePath,
  modelOverride = '',
  resolvedRootDirectory = flowkitRuntimeDirectory
) {
  let fileContent = readFileSync(sourceFilePath, 'utf8').replaceAll(flowkitPluginRootToken, resolvedRootDirectory);
  const cleanModel = typeof modelOverride === 'string' ? modelOverride.replace(/[\r\n]/g, '').trim() : '';
  if (cleanModel) {
    const fmMatch = fileContent.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
    if (fmMatch) {
      const eol = fileContent.includes('\r\n') ? '\r\n' : '\n';
      const lines = fmMatch[1].split(/\r?\n/).filter((line) => !/^model\s*:/.test(line));
      lines.push(`model: ${cleanModel}`);
      fileContent = `---${eol}${lines.join(eol)}${eol}---${fmMatch[2]}${fileContent.slice(fmMatch[0].length)}`;
    }
  }
  mkdirSync(path.dirname(targetFilePath), { recursive: true });
  writeFileSync(targetFilePath, fileContent, 'utf8');
}

/** 读取本机 ~/.flowkit/config.json 中用户可选配置的四角色模型映射，保证升级重部署时不丢配置 */
function readLocalFlowkitAgentModelMap() {
  const flowkitConfigPath = process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');
  if (!existsSync(flowkitConfigPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(flowkitConfigPath, 'utf8'));
    return parsed && typeof parsed.agentModels === 'object' && parsed.agentModels !== null ? parsed.agentModels : {};
  } catch {
    return {};
  }
}

/**
 * flowkit：不装插件时的完整部署方式。
 * 1. 整个插件复制到 ~/.codebuddy/flowkit（脚本、规则、模板都在这里）
 * 2. 5 个 skill 复制到用户级 skills 目录，并把插件目录变量替换成副本目录
 * 3. 3 个角色复制到用户级 agents 目录，同样替换变量
 */
function deployFlowkitPlugin() {
  if (!deployFlowkit) {
    return;
  }
  printHeader('部署 flowkit');
  if (!existsSync(flowkitPluginSourceDirectory)) {
    console.error(`✗ 找不到 flowkit 源目录：${flowkitPluginSourceDirectory}`);
    process.exitCode = 1;
    return;
  }
  const flowkitAgentTargetDirectory = path.join(userCodeBuddyDirectory, 'agents');
  if (printOnly) {
    console.log(`[dry-run] 将复制完整插件 ${flowkitPluginSourceDirectory}`);
    console.log(`       →  ${flowkitRuntimeDirectory}`);
    for (const skillName of flowkitSkillNameList) {
      console.log(`[dry-run] 将部署 skill ${skillName} → ${path.join(userCodeBuddyDirectory, 'skills', skillName)}`);
    }
    for (const agentName of flowkitAgentNameList) {
      console.log(`[dry-run] 将部署角色 ${agentName} → ${path.join(flowkitAgentTargetDirectory, agentName + '.md')}`);
    }
    console.log(`[dry-run] skill 和角色文件里的 ${flowkitPluginRootToken} 将替换为 ${flowkitRuntimeDirectory}`);
    return;
  }

  // 整体覆盖副本，避免升级时残留旧文件
  rmSync(flowkitRuntimeDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  cpSync(flowkitPluginSourceDirectory, flowkitRuntimeDirectory, { recursive: true });
  console.log(`✓ 完整副本 → ${flowkitRuntimeDirectory}`);

  for (const skillName of flowkitSkillNameList) {
    const sourceDirectory = path.join(flowkitSkillSourceDirectory, skillName);
    const targetDirectory = path.join(userCodeBuddyDirectory, 'skills', skillName);
    if (!existsSync(path.join(sourceDirectory, 'SKILL.md'))) {
      console.error(`✗ 找不到 flowkit skill：${sourceDirectory}`);
      process.exitCode = 1;
      continue;
    }
    // 先删旧目录再复制，避免覆盖时残留旧文件
    rmSync(targetDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    cpSync(sourceDirectory, targetDirectory, { recursive: true });
    writeMarkdownWithResolvedRoot(
      path.join(sourceDirectory, 'SKILL.md'),
      path.join(targetDirectory, 'SKILL.md')
    );
    console.log(`✓ skill ${skillName} → ${targetDirectory}`);
  }

  const localAgentModelMap = readLocalFlowkitAgentModelMap();
  for (const agentName of flowkitAgentNameList) {
    const sourceFilePath = path.join(flowkitPluginSourceDirectory, 'agents', `${agentName}.md`);
    if (!existsSync(sourceFilePath)) {
      console.error(`✗ 找不到 flowkit 角色：${sourceFilePath}`);
      process.exitCode = 1;
      continue;
    }
    const targetFilePath = path.join(flowkitAgentTargetDirectory, `${agentName}.md`);
    const configuredModel = typeof localAgentModelMap[agentName] === 'string' ? localAgentModelMap[agentName].trim() : '';
    writeMarkdownWithResolvedRoot(sourceFilePath, targetFilePath, configuredModel);
    console.log(
      `✓ 角色 ${agentName} → ${targetFilePath}${configuredModel ? ` (本机绑定模型: ${configuredModel})` : ' (跟随主会话模型)'}`
    );
  }

  if (!process.exitCode) {
    console.log(`  skill 和角色文件里的 ${flowkitPluginRootToken} 已替换为 ${flowkitRuntimeDirectory}`);
  }

  // 若本机已安装 Codex CLI（存在 ~/.codex 目录），同步部署 Flowkit 副本、8 个 Skill 与 4 个角色 .toml 到 ~/.codex/
  const userCodexDirectory = path.join(os.homedir(), '.codex');
  if (existsSync(userCodexDirectory)) {
    const codexFlowkitRuntimeDir = path.join(userCodexDirectory, 'flowkit');
    const codexSkillsDir = path.join(userCodexDirectory, 'skills');
    const codexAgentsDir = path.join(userCodexDirectory, 'agents');
    rmSync(codexFlowkitRuntimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    cpSync(flowkitPluginSourceDirectory, codexFlowkitRuntimeDir, { recursive: true });
    for (const skillName of flowkitSkillNameList) {
      const sourceDirectory = path.join(flowkitSkillSourceDirectory, skillName);
      const targetDirectory = path.join(codexSkillsDir, skillName);
      if (!existsSync(path.join(sourceDirectory, 'SKILL.md'))) continue;
      rmSync(targetDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      cpSync(sourceDirectory, targetDirectory, { recursive: true });
      writeMarkdownWithResolvedRoot(
        path.join(sourceDirectory, 'SKILL.md'),
        path.join(targetDirectory, 'SKILL.md'),
        '',
        codexFlowkitRuntimeDir
      );
    }

    // 同步 4 个 Flowkit 角色到 ~/.codex/agents/flowkit-*.toml（保留 ~/.flowkit/config.json 中为 codex 配置的模型）
    let codexAgentModels = {};
    try {
      const fkCfgPath = process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');
      if (existsSync(fkCfgPath)) {
        const fkCfg = JSON.parse(readFileSync(fkCfgPath, 'utf8'));
        if (fkCfg?.agentModelsByCli?.codex && typeof fkCfg.agentModelsByCli.codex === 'object') {
          codexAgentModels = fkCfg.agentModelsByCli.codex;
        }
      }
    } catch {
      codexAgentModels = {};
    }
    mkdirSync(codexAgentsDir, { recursive: true });
    const escToml = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n');
    for (const agentName of flowkitAgentNameList) {
      const srcMd = path.join(flowkitPluginSourceDirectory, 'agents', `${agentName}.md`);
      if (!existsSync(srcMd)) continue;
      const rawMd = readFileSync(srcMd, 'utf8').replaceAll(flowkitPluginRootToken, codexFlowkitRuntimeDir);
      const fmMatch = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      let desc = agentName;
      let body = rawMd;
      if (fmMatch) {
        body = rawMd.slice(fmMatch[0].length).trim();
        const dm = fmMatch[1].match(/^description\s*:\s*(.*)$/m);
        if (dm) desc = dm[1].trim().replace(/^["']|["']$/g, '');
      }
      const configuredModel = typeof codexAgentModels[agentName] === 'string' ? codexAgentModels[agentName].replace(/[\r\n]/g, '').trim() : '';
      const tomlLines = [
        `name = "${escToml(agentName)}"`,
        `description = "${escToml(desc)}"`
      ];
      if (configuredModel) tomlLines.push(`model = "${escToml(configuredModel)}"`);
      tomlLines.push(`developer_instructions = """\n${body.replace(/\r\n/g, '\n').replace(/"""/g, '\\"\\"\\"')}\n"""`);
      writeFileSync(path.join(codexAgentsDir, `${agentName}.toml`), `${tomlLines.join('\n')}\n`, 'utf8');
    }
    console.log(`✓ 已同步部署 Flowkit（${flowkitSkillNameList.length} 个 Skill + ${flowkitAgentNameList.length} 个角色）→ ${userCodexDirectory}`);
  }
}

function printFlowkitVersionCheck() {
  try {
    const pluginObject = JSON.parse(readFileSync(path.join(flowkitPluginSourceDirectory, 'plugin.json'), 'utf8'));
    const versionText = readFileSync(path.join(flowkitPluginSourceDirectory, 'VERSION.md'), 'utf8');
    const changelogText = readFileSync(path.join(flowkitPluginSourceDirectory, 'CHANGELOG.md'), 'utf8');
    const versionHeadingMatch = versionText.match(/^## (\S+)/m);
    const changelogHeadingMatch = changelogText.match(/^## (\S+)/m);
    const versionList = [
      pluginObject.version,
      versionHeadingMatch ? versionHeadingMatch[1] : '(缺失)',
      changelogHeadingMatch ? changelogHeadingMatch[1] : '(缺失)',
    ];
    if (new Set(versionList).size === 1) {
      console.log(`flowkit 版本：${versionList[0]}（plugin.json / VERSION.md / CHANGELOG.md 一致）`);
    } else {
      console.log(
        `[警告] flowkit 版本不一致：plugin.json=${versionList[0]}，VERSION.md=${versionList[1]}，CHANGELOG.md=${versionList[2]}；改规则或命令后要三处同步`
      );
    }
  } catch (versionError) {
    console.log(`[警告] 无法校验 flowkit 版本：${versionError.message}`);
  }
}

function printFlowkitNextStep() {
  printHeader('flowkit 下一步');
  console.log('1. 重启 CodeBuddy，技能列表里应出现 flowkit、fk-start、fk-fix、fk-status、fk-next、fk-done');
  console.log('2. 角色列表里应出现 flowkit-analyst、flowkit-implementer、flowkit-reviewer');
  console.log('3. 新会话里说「按工作流做这个需求」或输入 /fk-start；缺陷用 /fk-fix');
  console.log(`4. 状态脚本在 ${path.join(flowkitRuntimeDirectory, 'scripts', 'flowkit.mjs')}`);
}

function main() {
  console.log('worktree-manager AI 工具安装');
  if (deployFlowkitOnly) {
    console.log('安装模式：仅 flowkit（跳过 worktree-manager 的 skill 与 MCP）');
    deployFlowkitPlugin();
    printFlowkitVersionCheck();
    if (process.exitCode) {
      console.log('\n存在失败项，请按上面的提示处理后重跑。');
      return;
    }
    printFlowkitNextStep();
    return;
  }
  console.log(`安装模式：${globalInstall ? '全局（用户目录，所有项目可用）' : '项目级（仅当前仓库）'}`);
  console.log(`仓库根目录：${projectRootDirectory}`);

  deploySkill();
  deployMcpServer();
  deployFlowkitPlugin();
  if (deployFlowkit) printFlowkitVersionCheck();
  printMcpConfig();
  installMcpDependencies();

  printHeader('下一步');
  if (process.exitCode) {
    console.log('存在失败项，请按上面的提示处理后重跑。');
    return;
  }
  console.log('1. 确认平台已启动（项目根目录 start.bat）');
  console.log('2. 编辑 mcp.json 加入上面的片段（如已存在同名项则替换）');
  console.log('3. 重启 CodeBuddy，在 MCP 面板确认 worktree-manager 已连接');
  console.log('4. 新会话里问「列出最近的需求任务」验证工具可用');
  if (deployFlowkit) {
    printFlowkitNextStep();
  } else {
    console.log('5. 需求开发工作流 flowkit：加 --deploy-flowkit-only 安装，说明见 ai-tools/flowkit/README.md');
  }
}

main();
