import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isDomainEntryActive, parseTodoMd } from "../lib/parser.mjs";

const SAMPLE_TODO = `# Demo 状态与进度锚点（\`todo.md\`）

<!-- ===================================================================== -->
<!-- 区域一：不可覆盖区（IMMUTABLE ZONE）—— 严禁删改、压缩或覆盖本区任何条款 -->
<!-- ===================================================================== -->

## 【不可覆盖区】1. 核心铁律

- **DENY_PATHS:** \`.lattice-archive/, legacy/\`
- **VERIFY_CMD:** \`node --test\`

1. 保持精简，细节沉入 docs/domains/。

## 【不可覆盖区】2. 领域路由表（DOMAIN ROUTER）

| 领域 | 触发条件 | 文档路径 | 一句话边界 |
| :--- | :--- | :--- | :--- |
| \`auth\` | 修改登录与鉴权时 | \`docs/domains/auth.md\` | 令牌签发与会话校验 |
| \`billing\` | 涉及计费账单时 | [docs/domains/billing.md](docs/domains/billing.md) | 计费策略与熔断账单 |

## 【不可覆盖区】3. 阶段冻结台账（Ledger）

- [x] **S0**：底座初始化（\`src/core/\`）
- [ ] **S1**：鉴权闭环
- [ ] **S2**：计费闭环

<!-- ===================================================================== -->
<!-- 区域二：当前阶段进度区（OVERWRITE ZONE）—— 每次只放一个活跃阶段，验收后覆盖 -->
<!-- ===================================================================== -->

## 【当前阶段进度区】当前唯一活跃阶段：S1

- **ACTIVE_DOMAINS:** \`auth\`
- **验收入口**：\`node --test\`

- [x] \`S1.1\` 登录态验证器
- [ ] \`S1.2\` 刷新令牌轮换
`;

test("parseTodoMd parses dual zones, directives, domain router, ledger, and checklist", () => {
  const parsed = parseTodoMd(SAMPLE_TODO);

  assert.equal(parsed.hasImmutableZone, true);
  assert.equal(parsed.hasOverwriteZone, true);
  assert.deepEqual(parsed.denyPaths, [".lattice-archive", "legacy"]);
  assert.equal(parsed.verifyCmd, "node --test");

  assert.equal(parsed.domainRouter.length, 2);
  assert.deepEqual(parsed.domainRouter[0], {
    domain: "auth",
    trigger: "修改登录与鉴权时",
    path: "docs/domains/auth.md",
    boundary: "令牌签发与会话校验"
  });
  assert.equal(parsed.domainRouter[1].domain, "billing");
  assert.equal(parsed.domainRouter[1].path, "docs/domains/billing.md");

  assert.deepEqual(parsed.activeDomains, ["auth"]);
  assert.equal(isDomainEntryActive(parsed.domainRouter[0], parsed.activeDomains), true);
  assert.equal(isDomainEntryActive(parsed.domainRouter[1], parsed.activeDomains), false);

  assert.equal(parsed.ledgerItems.length, 3);
  assert.equal(parsed.ledgerItems[0].checked, true);
  assert.equal(parsed.ledgerItems[1].checked, false);

  assert.equal(parsed.overwriteChecklist.length, 2);
  assert.equal(parsed.completedItems.length, 1);
  assert.equal(parsed.pendingItems.length, 1);
  assert.equal(parsed.stageAllDone, false);
});

test("bilingual compatibility: parses Chinese headings, grouped bullets, and indented verify commands", () => {
  const bilingualTodo = `# Bilingual Anchor

<!-- ===================================================================== -->
<!-- 区域一：不可覆盖区（IMMUTABLE ZONE） -->
<!-- ===================================================================== -->
## 阶段冻结台账
- [x] **S0**：核心底座
- [ ] **S1**：联调验收

<!-- ===================================================================== -->
<!-- 区域二：当前阶段进度区（OVERWRITE ZONE） -->
<!-- ===================================================================== -->
## 【当前阶段进度区】当前唯一活跃阶段：S1（联调）
- **验收入口**：
  - \`npm test\`

- **Step S1-A**：
  - [x] 子任务 1
  - [ ] 子任务 2
`;
  const parsed = parseTodoMd(bilingualTodo);
  assert.equal(parsed.hasImmutableZone, true);
  assert.equal(parsed.hasOverwriteZone, true);
  assert.ok(parsed.immutableStart < parsed.overwriteStart);
  assert.equal(parsed.verifyCmd, "npm test");
  assert.equal(parsed.ledgerItems.length, 2);
  assert.equal(parsed.overwriteChecklist.length, 2);
  assert.equal(parsed.overwriteChecklist[0].group, "Step S1-A");
  assert.equal(
    parsed.completedItems.length + parsed.pendingItems.length,
    parsed.overwriteChecklist.length
  );
});
