# 自测信息（`self-test.json`）

每个任务目录都有一份 `self-test.json`（需求任务由 `create` 生成，独立缺陷任务由 `create` 生成，老需求任务在 `fix` 开修复轮次时自动补上骨架）。它是平台「需求文档 → 自测信息」Tab 的结构化数据源，让用户跑完流程后可以直接一键打开页面、一键复制账号和租户 ID、对照核心要点逐条自测。

`self-test.json` 由 AI 按本规范维护，不受“`task.json` 只能由脚本修改”的限制；**必须保持合法 JSON 格式**（不要写注释或尾逗号）。

## 字段结构（`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-10T18:00:00+08:00",
  "safetyNotes": [
    "核销操作只验到弹窗，禁止点确认"
  ],
  "prerequisites": [
    "租户 847074673 已开启金币有效期灰度"
  ],
  "entries": [
    {
      "label": "管理台 · 金币商城基础设置",
      "env": "本地开发",
      "url": "http://dev.vzan.com:4547/admin/index.html?zbid=847074673#/Marketing/CoinMall/Index",
      "navPath": "金币商城 → 基础设置",
      "round": 1,
      "note": "默认回显永久有效"
    }
  ],
  "accounts": [
    {
      "label": "账号 A",
      "env": "本地开发",
      "tenantId": "847074673",
      "customerId": "",
      "userId": "28876225",
      "account": "13800000000",
      "role": "管理员",
      "loginMethod": "带 zbid 参数访问或账号密码登录",
      "credentials": {
        "password": "",
        "token": "",
        "cookie": ""
      },
      "source": "项目画像 / 现场确认",
      "round": 1,
      "note": ""
    }
  ],
  "checklists": [
    {
      "round": 1,
      "roundTitle": "需求开发",
      "roundType": "requirement",
      "items": [
        {
          "id": "A1",
          "title": "规则表格与默认值回显正常",
          "expected": "显示规则详情/更新时间/操作，默认永久有效",
          "entryLabel": "管理台 · 金币商城基础设置"
        }
      ]
    }
  ]
}
```

### 字段说明

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | number | 固定为 `1` |
| `updatedAt` | string | ISO 时间戳，每次更新时刷新 |
| `safetyNotes` | string[] | 测试安全约定（操作红线）；没有时留空数组 `[]`，不编造 |
| `prerequisites` | string[] | 前置条件、灰度开关、造数说明；没有时留空数组 `[]` |
| `entries` | object[] | 访问入口列表：`label`（端与页面名）、`env`（如「本地开发」「测试环境」）、`url`（完整可点击 URL，前期只有路由时也可先填路由占位）、`navPath`（菜单导航路径）、`round`（来源轮次号）、`note`（补充说明） |
| `accounts` | object[] | 环境与测试账号：`label`、`env`、`tenantId`、`customerId`、`userId`、`account`、`role`、`loginMethod`、`credentials`（可选 `{ password, token, cookie }`）、`source`、`round`、`note` |
| `checklists` | object[] | 按轮次分组的核心自测要点（精简版 3~8 条关键场景，不照搬全部细粒度用例）：每组含 `round`、`roundTitle`、`roundType`（`requirement` / `bug`）、`items`（`id`、`title`、`expected`、`entryLabel`） |

## 分阶段填充与多轮更新

1. **需求任务（`/fk-start`）**
   - **P2 方案阶段**：先从知识库项目画像预填已知的 `entries`（路由或地址）、`accounts`（定位信息）、`safetyNotes`、`prerequisites`，并提炼本轮的核心自测要点写入 `checklists`（第 1 轮）。
   - **P5 验收完成后（G2 之前）**：用实测验证过、可直接访问的完整 URL、实际用到的租户/账号、前置条件补全并覆盖 `self-test.json`，确保用户打开平台即可一键自测。
2. **缺陷修复（`/fk-fix`）**
   - **定位阶段（`locating`）**：独立缺陷任务按画像预填骨架；需求任务保留已有 `self-test.json`。
   - **验证完成（`verifying` → `awaiting-confirm`）**：将本轮缺陷用到的入口和账号**合并去重**写入 `entries` / `accounts`（相同 `url` 或相同账号更新 `round` 并排到前面，不同环境如本地/测试并存保留），在 `checklists` 中**追加本轮分组**（`round: N`，`roundType: "bug"`），更新 `updatedAt`。

## 敏感凭据（密码 / Token / Cookie）写入规则

- **不得静默写入**：任何密码、Token、Cookie 在写入 `self-test.json`（或在 P6 / 收尾写入知识库项目画像 `knowledge/profiles/<项目名>.md`）之前，**必须用统一提问格式（`❓ Q + ➡️`）征得用户明确同意**。
- 用户不同意时，`credentials` 留空或省略，仅保留租户 ID、客户 ID、用户 ID、登录账号、角色与登录方式描述。
- 用完即失效的一次性验证码（SMS 验证码等）无需写入。
- 平台展示 `credentials` 时默认掩码隐藏，支持一键复制与切换显隐。
