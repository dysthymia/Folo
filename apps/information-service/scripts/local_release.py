#!/usr/bin/env python3
"""把本机后台、主站和信息页作为同一个发布单元构建与校验。"""

import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import re
import sys
import subprocess


ROOT = pathlib.Path(__file__).resolve().parents[3]
MANIFEST = pathlib.Path("apps/information-service/dist/local-release.json")
OFFICIAL_REF = "refs/heads/yangtao-dev"
INPUTS = (
    "apps/desktop", "apps/information-service", "packages", "locales",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json",
    "turbo.json", ".npmrc", "patches", "scripts", "tsconfig*.json",
)
BUILD_COMMANDS = (
    ("pnpm", "--filter", "@follow/information-service", "build"),
    ("pnpm", "--filter", "@follow/information-service", "build:web"),
    ("pnpm", "--filter", "Folo", "build:web"),
)


class ReleaseError(RuntimeError):
    pass


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@contextlib.contextmanager
def file_lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def release_lock(root):
    # 构建目录各自独占，避免 tsup 清空 dist 后留下混合构建。
    return file_lock(root / "out/local-release.lock")


def deployment_lock(home=None):
    # 安装、回退与一键发布共享机器级锁，覆盖不同 Git 工作树。
    support = (home or pathlib.Path.home()) / "Library/Application Support/FoloLocal"
    return file_lock(support / "release-coordination.lock")


def checkout_commit(root, candidate=False):
    def git(*args):
        return subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)

    head = git("rev-parse", "--verify", "HEAD")
    if head.returncode:
        raise ReleaseError("发布工作树必须来自已提交的 Git 版本。")
    status = git("status", "--porcelain=v1", "--untracked-files=all")
    if status.returncode or status.stdout:
        raise ReleaseError("发布工作树存在未提交源码，请使用干净的独立工作树。")
    if not candidate:
        official = git("rev-parse", "--verify", OFFICIAL_REF)
        branch = git("symbolic-ref", "--quiet", "HEAD")
        if official.returncode or head.stdout != official.stdout or (
            branch.returncode != 1 and (branch.returncode != 0 or branch.stdout.strip() != OFFICIAL_REF)
        ):
            raise ReleaseError("正式发布必须从本地 yangtao-dev 的最新提交构建。")
    return head.stdout.strip()


def release_id(commit, fingerprint):
    return hashlib.sha256(f"{commit}:{fingerprint}".encode()).hexdigest()


def source_fingerprint(root):
    # 摘要包含未提交和新建的源码；只看 Git 提交号会漏掉日常本地开发。
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *INPUTS],
        cwd=root,
    ).decode().split("\0")
    selected = {
        name for name in names if name
        and not name.endswith((".md", ".test.ts", ".test.tsx", ".test.py", ".pyc"))
        and "__pycache__" not in pathlib.Path(name).parts
        and not pathlib.Path(name).name.startswith("test_")
        and name != "apps/desktop/layer/renderer/src/generated-routes.ts"
    }
    # Vite 的本机环境文件通常被 Git 忽略，仍然会改变构建结果，只记录其摘要。
    selected.update(str(path.relative_to(root)) for base in (
                        root, root / "apps/desktop", root / "apps/desktop/layer/renderer")
                    for path in base.glob(".env*") if path.is_file())
    rows = [(name, digest(root / name) if (root / name).is_file() else None)
            for name in sorted(selected)]
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def artifact_paths(root):
    service = root / "apps/information-service/dist/index.js"
    if not service.is_file():
        raise ReleaseError("缺少后台构建，请运行 build:local。")
    files = {"index.mjs": service}
    # 主站不再是可选项，缺任何一份产物都不能安装。
    for name, directory in (("web", "information-web"), ("main-web", "web")):
        source = root / "apps/desktop/out" / directory
        if not (source / "index.html").is_file():
            raise ReleaseError(f"缺少 {name} 构建，请运行 build:local。")
        files.update({f"{name}/{path.relative_to(source).as_posix()}": path
                      for path in source.rglob("*") if path.is_file()})
    return files


def artifact_hashes(root):
    return {name: digest(path) for name, path in sorted(artifact_paths(root).items())}


def seal_release(root, source, commit, candidate=False):
    if checkout_commit(root, candidate) != commit or source_fingerprint(root) != source:
        raise ReleaseError("构建期间源码发生变化，未生成发布清单；请重新运行 build:local。")
    manifest = {
        "formatVersion": 2, "releaseId": release_id(commit, source),
        "gitCommit": commit, "sourceFingerprint": source,
        "channel": "candidate" if candidate else "official",
        "builtAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "files": artifact_hashes(root),
    }
    (root / MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    return manifest


def validate_release(root, candidate=False):
    try:
        manifest = json.loads((root / MANIFEST).read_text())
    except (OSError, ValueError) as error:
        raise ReleaseError("没有完整发布清单，请运行 pnpm --filter @follow/information-service build:local。") from error
    commit = checkout_commit(root, candidate)
    source = source_fingerprint(root)
    if not isinstance(manifest, dict) or manifest.get("formatVersion") != 2 or manifest.get("channel") != (
        "candidate" if candidate else "official"
    ):
        raise ReleaseError("构建类型不符合当前操作，请重新构建。")
    if (
        manifest.get("gitCommit") != commit or manifest.get("sourceFingerprint") != source
        or manifest.get("releaseId") != release_id(commit, source)
    ):
        raise ReleaseError("Git 提交或源码已改变，现有构建已过期。")
    if manifest.get("files") != artifact_hashes(root):
        raise ReleaseError("三份产物与发布清单不一致，可能存在单独重建或文件修改；请重新运行 build:local。")
    return manifest


def validate_runtime(runtime, manifest):
    # 回退可核对既有 v1 清单，但三类产物及其摘要始终齐备。
    files = manifest.get("files")
    if not isinstance(files, dict) or not {"index.mjs", "web/index.html", "main-web/index.html"} <= files.keys():
        raise ReleaseError("运行清单缺少完整的网页、信息页或后台产物。")
    for name, expected in files.items():
        path = pathlib.PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ReleaseError("运行清单包含无效的产物路径或摘要。")
        path = runtime / name
        if not path.resolve().is_relative_to(runtime.resolve()) or not path.is_file() or digest(path) != expected:
            raise ReleaseError(f"安装文件校验失败：{name}")


def build_release(root, candidate=False):
    commit = checkout_commit(root, candidate)
    # 任意准备阶段失败也不能留下上次的清单，让旧构建被误认为这次发布。
    (root / MANIFEST).unlink(missing_ok=True)
    source = source_fingerprint(root)
    environment = {**os.environ, "VITE_FOLO_LOCAL_RELEASE_ID": release_id(commit, source)}
    for command in BUILD_COMMANDS:
        subprocess.run(command, cwd=root, env=environment, check=True)
    return seal_release(root, source, commit, candidate)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("build", "deploy", "check", "candidate-build", "candidate-check"))
    args = parser.parse_args()
    try:
        if args.action == "deploy":
            # 安装器从构建开始持有同一把发布锁，中间不能插入另一工作树的发布。
            subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name("install-launch-agent.py")), "--build"],
                           cwd=ROOT, check=True)
            return
        candidate = args.action.startswith("candidate-")
        with release_lock(ROOT):
            manifest = validate_release(ROOT, candidate) if args.action.endswith("check") else build_release(ROOT, candidate)
        print(f"三份产物一致：{manifest['releaseId']} · Git {manifest['gitCommit']}", flush=True)
    except (ReleaseError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
