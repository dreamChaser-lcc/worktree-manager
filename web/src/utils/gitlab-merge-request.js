/**
 * GitLab 新建合并请求页链接构造工具。
 *
 * 只负责把「仓库网页地址 + 源分支 + 目标分支」拼成 GitLab 的新建 MR 页面地址，
 * 由浏览器打开后由人工确认创建；整个过程不调用 GitLab API，也不需要任何凭证。
 */

/** 已知不属于 GitLab 的代码托管平台域名（小写）；命中即视为暂不支持直接提 MR */
const UNSUPPORTED_PLATFORM_HOST_LIST = ['github.com', 'gitee.com', 'bitbucket.org', 'codeup.aliyun.com'];

/** 中文提示文案：暂不支持的平台 */
export const UNSUPPORTED_PLATFORM_MESSAGE = '暂不支持该代码托管平台，目前仅支持 GitLab';

/** 从仓库网页地址里取出主机名（小写，不含端口）；取不到时返回空串 */
function extractHostName(webUrl) {
  const urlText = String(webUrl || '').trim();
  if (urlText === '') {
    return '';
  }
  const hostMatch = urlText.match(/^https?:\/\/([^/:?#]+)/i);
  return hostMatch ? hostMatch[1].toLowerCase() : '';
}

/** 该仓库网页地址是否属于暂不支持的代码托管平台 */
export function isUnsupportedPlatformWebUrl(webUrl) {
  const hostName = extractHostName(webUrl);
  if (hostName === '') {
    return false;
  }
  return UNSUPPORTED_PLATFORM_HOST_LIST.some(
    (platformHostName) => hostName === platformHostName || hostName.endsWith(`.${platformHostName}`)
  );
}

/** 去掉地址末尾的 .git 与多余斜杠，保证可以直接拼接子路径 */
function normalizeRepositoryWebUrl(webUrl) {
  return String(webUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
}

/** GitLab 新建合并请求页的默认标题格式：From <源分支> into <目标分支> */
export function buildMergeRequestTitle(sourceBranch, targetBranch) {
  return `From ${sourceBranch} into ${targetBranch}`;
}

/**
 * 拼 GitLab 新建合并请求页地址，源分支、目标分支、标题三项一并预填。
 * 参数不足（缺仓库地址或缺分支）时返回 null。
 */
export function buildGitLabMergeRequestUrl({ repositoryWebUrl, sourceBranch, targetBranch }) {
  const normalizedWebUrl = normalizeRepositoryWebUrl(repositoryWebUrl);
  const normalizedSourceBranch = String(sourceBranch || '').trim();
  const normalizedTargetBranch = String(targetBranch || '').trim();
  if (normalizedWebUrl === '' || normalizedSourceBranch === '' || normalizedTargetBranch === '') {
    return null;
  }
  const queryParams = new URLSearchParams({
    'merge_request[source_branch]': normalizedSourceBranch,
    'merge_request[target_branch]': normalizedTargetBranch,
    'merge_request[title]': buildMergeRequestTitle(normalizedSourceBranch, normalizedTargetBranch)
  });
  return `${normalizedWebUrl}/-/merge_requests/new?${queryParams.toString()}`;
}
