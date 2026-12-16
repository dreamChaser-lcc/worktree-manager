# 浏览器验证环境与登录规则（`knowledge/verify-env.md` 模板）

> 本文件存放于**私有知识库目录**（`<任务目录>/knowledge/verify-env.md`），仅供本机与团队私有记录使用，切勿提交到公开插件仓库。
> `fk-test` 与 `flowkit-tester` 做浏览器验证（Pre-flight）前会自动读取本文件，结合 `knowledge/profiles/<项目名>.md` 自动推导访问 URL、映射生产环境到预发、以及执行同根域登录复用或根域 Cookie 注入。

## 一、集群与环境映射

> 全局约束：Prod 环境无可用测试账号，所有指向 Prod 的链接在验证时自动映射至对应集群的 `pre` 环境。

| 集群名称 | 识别标识（URL / TAPD 关键词） | 包含环境 | 顶级域名 | Prod 映射规则 |
| --- | --- | --- | --- | --- |
| 示例集群 A | 默认 / `.example.com` | `dev` / `test` / `pre` / `prod` | `.example.com` | `prod` → `pre` |
| 示例集群 B | `cluster-b` / `.example-b.cn` | 仅 `pre` / `prod` | `.example-b.cn`、`.example-h5.com` | `prod` → `pre` |

## 二、项目类型域名规律与登录策略

### 1. 后台管理端（如 `admin-web`，本地默认端口 `8080`）
- **登录模式**：`same-root-domain-reuse`（同顶级域名共享 Cookie / Token，不自动破解滑块验证码）
  1. 先访问目标 URL 探测是否已处于登录态，**已登录直接跳过登录**；
  2. 未登录时：打开同顶级域名的线上测试/预发登录页，保持浏览器窗口可见并挂起，由用户手动点击登录并完成验证码后回复「继续」；
  3. 验证本地地址时，切回**与登录页顶级域名一致**的本地 hosts 地址（如 `http://dev.example.com:8080/...`）刷新即可共享登录态（**不可用 `localhost`/`127.0.0.1`**）。

| 集群 | 远端域名（dev / test / pre） | 本地 hosts 域名（须与登录页同根域） | 登录跳板页（未登录时打开） |
| --- | --- | --- | --- |
| 示例集群 A | `admin-dev.example.com` / `admin-test.example.com` / `admin-pre.example.com` | `dev.example.com` | `https://admin-test.example.com/...` |

### 2. H5 移动端（如 `h5-app`）
- **登录模式**：`root-domain-cookie-inject`（无需 UI 表单登录，向对应根域名注入指定 UserID Cookie 后刷新即可）
  1. **UserID 与租户 ID 取值优先级**：本次对话 / TAPD 描述提取 → 任务 `self-test.json` 已有记录 → 下方默认测试值 → 仍缺失再问用户；
  2. 打开同根域目标 URL（本地须使用对应 hosts 域名而非 `localhost`），执行 `document.cookie = "<Cookie键>=<UserID>; domain=<根域名>; path=/"`（或浏览器 Cookie API）并刷新页面生效。

| 集群 | 远端域名 | 本地 hosts 域名 | Cookie 根域名 | Cookie 键名 |
| --- | --- | --- | --- | --- |
| 示例集群 A | `m-dev.example.com` / `m-test.example.com` / `m-pre.example.com` | `dev.example.com` | `.example.com` | `app_userid` |

## 三、默认自测参数（仅日常本地自测兜底用）

| 集群 | 默认租户 ID（如 `tenantId`） | 默认 H5 `UserID` | 备注 |
| --- | --- | --- | --- |
| 示例集群 A | `100001` | `DEMO_USER_ID` | 日常本地自测缺省使用 |
