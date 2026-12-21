---
name: database-design
description: 说明模型到 GaussDB 表的实际主键、列映射和 t_relation 关系表影响，按真实投影而非猜测设计。
---

# 数据库表设计

## 步骤

1. 用 `get_table_mapping` 读取指定模型当前投影；需要关联时再查有权限的对端。
2. 展示实际物理表名、主键列、字段到列的映射、列类型和非空约束。引用字段不生成普通列。
3. 解释显式关系与字段引用如何归组映射为 `t_relation` 的 `type`。`source_id`、`target_id` 指向业务表主键，`type` 最长 256 字节。
4. 设计主键与索引时，只用非引用的物理列。独立主键在索引中使用空串引用。
5. 修改后预览完整 Diff，确认 `t_relation`、映射和索引名的连带动量，不只展示新增字段。

## 示例

输入：“给 Intent 加 priority，并按 state、priority 建索引。”

预期输出：`t_intent` 增加 `priority INTEGER`（默认允许空值）；`keys` 初始化为独立主键 `id`；新增 `idx_t_intent_state_priority ("state", "priority")`。主键、其他列和其他索引保留，现有 `t_relation` 映射保持不变。

本版只生成 SQL 预览，不向业务数据库执行 DDL，也不生成自动迁移。
