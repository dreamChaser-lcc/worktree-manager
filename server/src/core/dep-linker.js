import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertSameVolume } from './validators.js';
import { ValidationError } from './errors.js';

/** lockfile → 包管理器 检测规则（按顺序优先匹配） */
const LOCK_FILE_DETECTION_RULES = [
  { lockFileName: 'pnpm-lock.yaml', packageManagerName: 'pnpm' },
  { lockFileName: 'package-lock.json', packageManagerName: 'npm' },
  { lockFileName: 'yarn.lock', packageManagerName: 'yarn' }
];

const SUPPORTED_PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn']);

/** 从 package.json 的 packageManager 字段（如 "pnpm@9.1.0"）提取支持的包管理器名 */
function readPackageManagerField(repoPath) {
  const packageJsonPath = path.join(repoPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return { hasPackageJson: false, declaredPackageManager: null };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const rawField = typeof manifest?.packageManager === 'string' ? manifest.packageManager.trim() : '';
    if (rawField) {
      const normalizedName = rawField.split('@')[0].trim().toLowerCase();
      if (SUPPORTED_PACKAGE_MANAGERS.has(normalizedName)) {
        return { hasPackageJson: true, declaredPackageManager: normalizedName };
      }
    }
  } catch {
    // package.json 解析失败时仍按存在处理，交由后续兜底
  }
  return { hasPackageJson: true, declaredPackageManager: null };
}

/**
 * 检测仓库包管理器详情：
 * 1. 优先 lockfile（pnpm-lock.yaml → package-lock.json → yarn.lock）
 * 2. 无 lockfile 时读 package.json 的 packageManager 字段
 * 3. 仍有 package.json 时兜底 npm（标记 hasLockFile: false）
 * 4. 连 package.json 都没有（非 Node 仓库）返回 packageManager: null
 */
export function detectPackageManagerDetails(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { packageManager: null, hasLockFile: false, hasPackageJson: false, source: null };
  }
  for (const detectionRule of LOCK_FILE_DETECTION_RULES) {
    if (fs.existsSync(path.join(repoPath, detectionRule.lockFileName))) {
      return {
        packageManager: detectionRule.packageManagerName,
        hasLockFile: true,
        hasPackageJson: fs.existsSync(path.join(repoPath, 'package.json')),
        source: 'lockfile'
      };
    }
  }

  const { hasPackageJson, declaredPackageManager } = readPackageManagerField(repoPath);
  if (declaredPackageManager) {
    return {
      packageManager: declaredPackageManager,
      hasLockFile: false,
      hasPackageJson: true,
      source: 'package-json-field'
    };
  }
  if (hasPackageJson) {
    return {
      packageManager: 'npm',
      hasLockFile: false,
      hasPackageJson: true,
      source: 'package-json-fallback'
    };
  }
  return { packageManager: null, hasLockFile: false, hasPackageJson: false, source: null };
}

/** 检测仓库使用的包管理器；无 lockfile 且无 package.json 时返回 null */
export function detectPackageManager(repoPath) {
  return detectPackageManagerDetails(repoPath).packageManager;
}

/**
 * 解析独立安装执行计划（仅在执行独立安装时调用）：
 * - 先看 worktree 自身，再看主仓库（优先任一处有 lockfile 的结论）
 * - 无 lockfile 走 npm 时自动附带 --no-package-lock，避免生成未跟踪的 package-lock.json 污染工作区
 * - 若两处均既无 lockfile 也无 package.json，返回 null（非 Node 仓库，跳过独立安装）
 */
export function resolveIndependentInstallPlan({ worktreePath, repoPath } = {}) {
  const worktreeDetails = detectPackageManagerDetails(worktreePath);
  const mainRepoDetails = repoPath && repoPath !== worktreePath
    ? detectPackageManagerDetails(repoPath)
    : { packageManager: null, hasLockFile: false, hasPackageJson: false, source: null };

  let chosenDetails = null;
  let origin = 'worktree';

  if (worktreeDetails.hasLockFile) {
    chosenDetails = worktreeDetails;
    origin = 'worktree';
  } else if (mainRepoDetails.hasLockFile) {
    chosenDetails = mainRepoDetails;
    origin = 'main-repo';
  } else if (worktreeDetails.packageManager) {
    chosenDetails = worktreeDetails;
    origin = 'worktree';
  } else if (mainRepoDetails.packageManager) {
    chosenDetails = mainRepoDetails;
    origin = 'main-repo';
  }

  if (!chosenDetails || !chosenDetails.packageManager) {
    return null;
  }

  const commandArguments = chosenDetails.packageManager === 'npm' && !chosenDetails.hasLockFile
    ? ['install', '--no-package-lock']
    : ['install'];

  return {
    packageManager: chosenDetails.packageManager,
    commandArguments,
    hasLockFile: chosenDetails.hasLockFile,
    source: `${origin}:${chosenDetails.source}`,
    commandLine: `${chosenDetails.packageManager} ${commandArguments.join(' ')}`
  };
}

/**
 * 给出默认推荐策略：统一推荐独立安装。
 * 目录链接共享要求操作系统允许普通权限进程遍历该链接，部分 Windows 安全更新后会拒绝遍历
 * （链接建得出但读不到依赖），为避免"显示共享成功、实际用不了"，默认不再推荐共享；
 * 用户仍可在创建表单里手动选择共享。
 */
export function recommendDependencyStrategy(packageManagerName) {
  return packageManagerName ? 'install' : null;
}

/**
 * junction 共享：把主仓库 node_modules 以目录联接方式挂到 worktree。
 * 前置：主仓库 node_modules 存在；同磁盘卷；worktree 内无占用内容。
 */
export function applySharedDependencyLink({ repoPath, worktreePath }) {
  const mainNodeModulesPath = path.join(repoPath, 'node_modules');
  const worktreeNodeModulesPath = path.join(worktreePath, 'node_modules');

  if (!fs.existsSync(mainNodeModulesPath)) {
    throw new ValidationError(`主仓库尚未安装依赖(node_modules 不存在)，请先在主目录完成安装: ${mainNodeModulesPath}`);
  }
  if (!fs.statSync(mainNodeModulesPath).isDirectory()) {
    throw new ValidationError(`主仓库 node_modules 不是目录: ${mainNodeModulesPath}`);
  }
  assertSameVolume(repoPath, worktreePath);

  if (fs.existsSync(worktreeNodeModulesPath)) {
    const existingEntries = fs.readdirSync(worktreeNodeModulesPath);
    if (existingEntries.length > 0) {
      throw new ValidationError(`worktree 内已存在非空 node_modules，拒绝覆盖: ${worktreeNodeModulesPath}`);
    }
    fs.rmdirSync(worktreeNodeModulesPath);
  }

  fs.symlinkSync(mainNodeModulesPath, worktreeNodeModulesPath, 'junction');

  // 链接可读性自检：能列目录才算建链成功
  fs.readdirSync(worktreeNodeModulesPath);

  return { status: 'linked', linkPath: worktreeNodeModulesPath, targetPath: mainNodeModulesPath };
}

/**
 * 独立安装：在 worktree 内用对应包管理器安装依赖。
 * 返回子进程（由调用方消费输出流，如 job-runner），不在此等待完成。
 */
export function startIndependentInstall({ worktreePath, repoPath, packageManagerName }) {
  const installPlan = resolveIndependentInstallPlan({ worktreePath, repoPath });
  const effectivePackageManager = packageManagerName || installPlan?.packageManager;
  if (!effectivePackageManager) {
    throw new ValidationError('未检测到 package.json 或 lockfile，无法独立安装');
  }

  const installArguments = packageManagerName
    ? (packageManagerName === 'npm' && installPlan && !installPlan.hasLockFile
      ? ['install', '--no-package-lock']
      : ['install'])
    : installPlan.commandArguments;

  const installProcess = spawn(effectivePackageManager, installArguments, {
    cwd: worktreePath,
    windowsHide: true,
    shell: process.platform === 'win32' // Windows 下 pnpm/npm 多为 .cmd，需要 shell 解析
  });

  return {
    installProcess,
    packageManagerName: effectivePackageManager,
    commandArguments: installArguments,
    commandLine: `${effectivePackageManager} ${installArguments.join(' ')}`
  };
}
