# 自测信息 `self-test.json`（仅供 `flowkit-tester` 与 `/fk-test` 按需加载）

> 隔离约定：开发主流程 P0~P4 **不再强制预填本文件**。仅在代码完成且用户选择运行 `flowkit-tester`（或手动调用 `/fk-test`）时，由 `flowkit-tester` 一次性高质量生成或合并更新。

每个任务目录包含一份 `self-test.json`（建任务或开修复轮次时由 `flowkit.mjs` 生成空骨架），作为平台「需求文档 → 自测信息」Tab 的结构化数据源，方便用户一键打开测试链接、复制租户与账号、对照核心要点自测。**必须保持严格合法的 JSON 格式（无注释、无尾逗号）。**

## 字段结构（`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-16T10:00:00+08:00",
  "safetyNotes": [
    "核销操作只验到弹窗，禁止点确认"
  ],
  "prerequisites": [
    "租户 10001 已开启功能灰度"
  ],
  "entries": [
    {
      "label": "管理台 · 商品列表设置",
      "env": "本地开发",
      "url": "http://localhost:8080/#/goods/list",
      "navPath": "商品管理 → 商品列表",
      "round": 1,
      "note": "验证筛选与导出入口"
    }
  ],
  "accounts": [
    {
      "label": "账号 A",
      "env": "本地开发",
      "tenantId": "10001",
      "customerId": "",
      "userId": "20001",
      "account": "13800000000",
      "role": "管理员",
      "loginMethod": "账号密码登录或带参数免登",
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
          "title": "列表筛选项与默认状态正常",
          "expected": "筛选条件回显准确，空状态展示符合预期",
          "entryLabel": "管理台 · 商品列表设置"
        }
      ]
    }
  ]
}
```

## 生成与多轮合并规则（由 `flowkit-tester` 执行）

1. **需求开发测试（第 1 轮，`roundType: "requirement"`）**：
   - 从 `input.md` 带入 `safetyNotes`（无则 `[]`，不编造）；
   - 从项目画像 `knowledge/profiles/<项目名>.md` 与实际改动路由整理 `entries`（`with-browser` 模式下填入实测确认可访问的完整 URL；`docs-only` 模式下组合画像基地址+实际路由，无基地址时填路由路径并注明）、`accounts`、`prerequisites`；
   - 在 `checklists` 中提炼 **3~8 条核心自测要点**（精简可操作，不照搬几十条细粒度边界用例）。
2. **缺陷修复测试（第 N 轮，`roundType: "bug"`）**：
   - 读取已有 `self-test.json`，将本轮用到的 `entries` 与 `accounts` **合并去重**（同 URL 或同账号更新 `round` 并置顶，不同环境并存保留）；
   - 在 `checklists` 末尾**追加**第 N 轮分组（`round: N, roundTitle: "第 N 轮缺陷修复", roundType: "bug"`），提炼本轮回归自测要点，刷新 `updatedAt`。

## 敏感凭据红线

- 任何 `password`、`token`、`cookie` 写入 `credentials` 前，**必须经主 agent 用统一提问格式征得用户明确同意**；未经同意一律留空字符串 `""`；一次性验证码不写入。
