#!/usr/bin/env python3
"""将本机信息服务的设置导出为私有恢复快照。请勿提交到 Git。"""

import argparse
import json
import os
import pathlib
import sqlite3
import tempfile
from urllib.parse import urlsplit
from contextlib import closing


PRIVATE_FIELDS = {
    "ownerId",
    "owner_id",
    "apiKey",
    "apiKeyBaseUrl",
    "accessToken",
    "refreshToken",
    "sessionToken",
    "password",
    "secret",
    "cookie",
    "authorization",
    "token",
}
PRIVATE_KEYS = {key.lower().replace("_", "") for key in PRIVATE_FIELDS}
AI_FIELDS = ("provider", "model", "baseUrl", "reasoningEffort")


def ai_settings(config):
    def select(obj, fields):
        result = {key: obj[key] for key in fields if key in obj}
        if any(type(v) not in (str, int, float, bool) for v in result.values()):
            raise ValueError("模型配置格式异常")
        return result

    ai = select(config, AI_FIELDS)
    if "baseUrl" in ai:
        url = urlsplit(ai["baseUrl"])
        if (url.scheme not in ("https", "http") or not url.hostname
                or url.username is not None or url.password is not None or url.query or url.fragment):
            raise ValueError("模型地址包含凭据或无效参数")
    for preset in ("openaiApi", "codexPreset"):
        if preset in config:
            ai[preset] = select(config[preset], ("model", "reasoningEffort"))
    if "decisions" in config:
        decisions = config["decisions"]
        ai["decisions"] = select(decisions, (
            "enabled", "classificationEnabled", "mode", "threshold", "maxInputChars", "maxRequestsPerRun",
        ))
        if "dedupeObservation" in decisions:
            ai["decisions"]["dedupeObservation"] = select(decisions["dedupeObservation"], (
                "enabled", "mode", "maxPairsPerTrigger", "generationFallback",
            ))
    return ai


def private_values(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key.lower().replace("_", "") in PRIVATE_KEYS - {"apikeybaseurl"} and isinstance(item, str) and item:
                yield item
            yield from private_values(item)
    elif isinstance(value, list):
        for item in value:
            yield from private_values(item)


def public_settings(value):
    # 保留规则与来源引用，递归移除账号身份及凭据字段。
    if isinstance(value, dict):
        return {
            key: public_settings(item)
            for key, item in value.items()
            if key.lower().replace("_", "") not in PRIVATE_KEYS
        }
    if isinstance(value, list):
        return [public_settings(item) for item in value]
    return value


def json_body(database, query):
    row = database.execute(query).fetchone()
    return public_settings(json.loads(row[0])) if row else None


def rows(database, query):
    return [dict(row) for row in database.execute(query)]


def export_settings(data_directory, output_directory):
    data_directory = pathlib.Path(data_directory).resolve()
    output_directory = pathlib.Path(output_directory).resolve()
    if data_directory == output_directory:
        raise ValueError("输出目录不能覆盖正在使用的数据目录")

    private_ai = json.loads((data_directory / "ai-config.json").read_text(encoding="utf-8"))
    ai = ai_settings(private_ai)
    database_uri = (data_directory / "information.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(database_uri, uri=True)) as database:
        database.row_factory = sqlite3.Row
        # 只读事务保证所有设置来自同一快照，同时包含尚在 WAL 中的已提交修改。
        database.execute("BEGIN")
        information = {
            "formatVersion": 1,
            "automation": {
                "draft": json_body(database, "SELECT body FROM automation_draft WHERE id=1"),
                "published": json_body(
                    database,
                    "SELECT body FROM rule_set_releases ORDER BY version DESC LIMIT 1",
                ),
            },
            "processingSchedule": json_body(
                database, "SELECT body FROM processing_schedule WHERE id=1"
            ),
            "subscriptionTags": {
                "formatVersion": database.execute(
                    "SELECT format_version FROM subscription_tag_metadata WHERE id=1"
                ).fetchone()[0],
                "tags": rows(database, "SELECT id,name FROM subscription_tags ORDER BY id"),
                "bindings": rows(
                    database,
                    'SELECT source_key AS "sourceKey",tag_id AS "tagId" '
                    "FROM source_tag_bindings ORDER BY source_key,tag_id",
                ),
                "managedBindings": rows(
                    database,
                    'SELECT manager,source_key AS "sourceKey",tag_id AS "tagId" '
                    "FROM managed_source_tag_bindings ORDER BY manager,source_key,tag_id",
                ),
            },
        }

    contents = {
        "ai-config.json": json.dumps(ai, ensure_ascii=False, indent=2) + "\n",
        "information-settings.json": json.dumps(information, ensure_ascii=False, indent=2) + "\n",
    }
    # Prompt 可能手工粘贴过密钥；在写出任何文件前检查，失败时不回显密钥。
    if any(
        key in content or json.dumps(key, ensure_ascii=False)[1:-1] in content
        for key in private_values(private_ai) for content in contents.values()
    ):
        raise ValueError("设置文本含有 API Key，请先从规则或提示词中移除")

    output_directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    for name, content in contents.items():
        # 同目录临时文件原子替换，避免失败导出或已有符号链接写坏快照及源文件。
        descriptor, temporary = tempfile.mkstemp(prefix=".settings-", dir=output_directory)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                output.write(content)
            os.replace(temporary, output_directory / name)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    return [output_directory / name for name in contents]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--data-dir",
        default=os.environ.get(
            "FOLO_INFORMATION_DATA_DIR",
            str(pathlib.Path.home() / ".local/share/folo-information-p0"),
        ),
    )
    parser.add_argument(
        "--output-dir", required=True, help="指定可信的私有备份目录，勿将快照提交到仓库。"
    )
    arguments = parser.parse_args()
    if not arguments.output_dir.strip():
        parser.error("请指定私有备份目录")
    for path in export_settings(arguments.data_dir, arguments.output_dir):
        print(f"已导出 {path}（{path.stat().st_size} 字节）")
