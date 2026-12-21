# 操作选择速查

- 领域：`create_domain`、`rename_domain`。首版没有删除领域。
- 模型：`create_model`、`update_model`（只改显示名、领域、抽象标记）、`remove_model`。
- 字段：`add_field`、`update_field`、`remove_field`、`reorder_fields`。清除 `mark`、`length`、`required` 时显式传 `null`。
- 关系：`add_relation`、`update_relation`、`remove_relation`。端点或 kind 改动用删旧加新表达，不直接改端点。
- 键：`set_primary_key`（独立主键 `pk:""`，列名放在 `name`）；索引目标二选一：`modelId` 或 `target:"relation"`。
- 索引：`add_index`、`remove_index`、`set_indexes`。`set_indexes` 替换全集，提交前确认被移除项已经展示。

服务端在整批结束时校验泛化环、跨新增模型引用、投影一致性。失败会返回 `{code, opIndex, path, reason, retryable}`；不要断言“已检查全项目”，只描述实际执行过的查询和校验。
