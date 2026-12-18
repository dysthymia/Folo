# 信息服务设置快照

规则、提示词、来源、标签、调度和模型偏好属于个人设置。快照仅供私有备份和离线恢复，禁止提交到 Git、发布到日志或附在问题报告里。曾经提交的快照仍存在于旧版本中。

在仓库根目录使用已解锁的加密磁盘，指定仓库外的新目录：

```sh
umask 077
python3 apps/information-service/scripts/export-settings.py --output-dir "$PRIVATE_BACKUP_DIR"
```

先把 `PRIVATE_BACKUP_DIR` 设为可信的私有目录。默认读取本机信息服务数据目录，可用 `--data-dir` 指定其他来源。导出时只读数据库，不会启动或停止服务。

- `ai-config.json` 包含模型、推理强度、接口地址、模型预设和分类及去重偏好。密钥需重新输入。
- `information-settings.json` 包含规则草稿、已发布规则、全局提示词、处理计划、来源标签和绑定关系，保留引用关系所需的 ID。提示词保留原文，请勿写入凭据。

设置快照不会自动导入。恢复时先在离线目录核对快照，再在设置界面逐项恢复。不要覆盖运行中的私有配置。业务库的恢复方式见[使用与运维手册](../../../docs/information-user-guide.md#部署与数据恢复)。
