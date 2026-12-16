# Folo 本机开发与发布

`yangtao-dev` 是唯一正式集成、构建和发布来源。单任务可从干净的正式工作树直接开发、测试并提交。多个并行任务使用独立工作树和临时分支，评审后再合并。发布归档分支只用于追溯和恢复。

## 开发和合并

1. 协调人记录起点提交和任务归属。为每个任务执行 `git worktree add -b codex/<任务> <独立目录> yangtao-dev`。先核对工作树状态和任务重叠。只暂存经过审查的路径或 hunks，每个提交只包含一个逻辑改动。模型验证需要用量时提前确认，常规回归用内存库、固定样本和模拟依赖。
2. 小修运行定向测试和相关检查。涉及阅读入口、后台或数据库迁移时，从对应入口验证结果。记录合并基线、测试命令、结果和仍待验收项。凭据、环境文件、真实数据库和用户数据保留在 Git 之外。
3. 统一由协调人合并。确认 `yangtao-dev` 干净，基线与验收时一致，并审查候选的签入范围。遇到脏工作树先保全改动并识别归属，切勿全量暂存或强制切换。保留已存在的本地提交，用普通合并或新的更正提交完成对齐。
4. 恢复历史发布时，先用发布清单核对源指纹、三个构建产物和运行目录。事后归档的提交需在回执中标明性质。只有隔离验证通过、验收范围明确的任务改动，才能逐项纳入正式分支。

## 构建和验收

1. 一键发布和回退会持有 FoloLocal 支持目录的 `release-coordination.lock`。这把锁在所有工作树间共用，覆盖构建、安装和进程归属核验。单工作树另有构建锁 `out/local-release.lock`。
2. 解析 `git rev-parse refs/heads/yangtao-dev`，在干净的临时 detached worktree 检出该提交。将所需本机环境从安全位置接入，不暂存。校验 `git rev-parse HEAD` 等于此次正式提交并核对 `git status --porcelain` 为空。
3. 从这个工作树依次运行以下命令。构建期间分支发生变化则重新核对，安装须另有本机发布授权。

   ```sh
   pnpm --filter @follow/information-service build:local
   pnpm --filter @follow/information-service check:local-release
   ```

   候选工作树使用 `python3 apps/information-service/scripts/local_release.py candidate-build` 与 `candidate-check`。候选清单不能安装。

4. 安装前留下本地回执，记录完整 Git commit、分支、release ID、构建时间、三份产物清单、测试结果、上一版本及运行目录。源指纹和 release ID 在 `apps/information-service/dist/local-release.json`，新版清单同时包含 Git commit、来源指纹和发布类型。已有清单若没有 Git commit，注明“历史构建未记录”，可另外标注经指纹核对的归档提交。
5. 已授权安装时，使用 `deploy:local` 将正式构建和安装放在同一把锁中。也可用 `python3 apps/information-service/scripts/install-launch-agent.py` 安装同一正式提交预先校验的构建。安装器在切换前复核产物和任务状态。随后核对主站响应的 `X-Folo-Local-Release`、网页及 worker 的实际运行目录，再按这次验收范围验证正常阅读和后台自然处理。不要把健康检查 200 当作功能验收。

## 回退

保留上一版发布清单、Git 提交和完整运行目录。若安装或验收失败，由同一协调人在共享发布锁内执行 `python3 apps/information-service/scripts/install-launch-agent.py --rollback`，使用上一份完整运行发布。明确确认上一版与当前数据库兼容，等后台到安全交接点后使用已验证的完整上一版。回退后复查网页及 worker 的实体目录、响应版本和对应功能。保留数据库和已读状态，数据库恢复须单独评估和批准。

## 信息服务入口与验收

### 本机发现与重建

1. 以 `git worktree list` 为准。先找个人 skills 仓库中的 `folo-information-service-endpoint`。可从已有的 `~/.workbuddy/skills/folo-information-service-endpoint` 解析真实目录，与维护仓库比对。核实 `SKILL.md` 声明名和 references 后直接读取。来源无法核实时说明缺口，继续按仓库指引做能确认的工作。
2. 获准建立本机入口后，用 `git rev-parse --git-path info/exclude` 定位本机排除文件。先确认入口未被 Git 跟踪且没有同名实体，在共享排除文件中只补 `/.agents/skills/folo-information-service-endpoint` 这一行，保留其他规则。每个目标工作树分别建立同名目录软链接，直接指向已核实的真实源码。已正确链接则跳过，遇到断链或不同目标停下核对，不覆盖。保留 WorkBuddy 和上游 Claude 入口，不提交个人路径。
3. 按工作树比对 `SKILL.md` 的真实路径和内容摘要，复核 `git check-ignore -v`、`git status --porcelain=v1 --untracked-files=all` 与建立前一致的改动范围。新工作树按需重建。回退只撤本次新增且目标未变的链接，确认无其他使用者后再撤本次新增的精确排除项。

### 分场景验收

- 排查 503 时对照实际访问域名与直连服务，检查同源请求、响应版本及网页、API、worker 的实体目录。按桌面请求封装复现。未登录的鉴权拒绝仅证明到达鉴权层，功能验收另需真实授权流程。
- 草稿修订号、已发布规则版本和本机程序发布号分开记录。改草稿只做指定修改及离线对照，发布和历史重算分别按授权执行。
- 性能任务对比已安装版与候选版，固定脱敏样本、规则版本、同步间隔、启动条件与观察时长。草稿离线评估单列。小改动只测受影响场景。

| 场景     | 两版分别记录                           | 同时核对                         |
| -------- | -------------------------------------- | -------------------------------- |
| 空闲     | 时长、CPU、内存、SQLite 查询次数和时延 | 未读数、读态变化                 |
| 持续入队 | 输入、处理、积压、查询时延             | 按 ID 比对漏显、误隐藏、重复展示 |
| 睡眠唤醒 | 初始积压、追平耗时、峰值 CPU 和内存    | 追平后条目、读态和未读数         |

出现遗漏、误隐藏或同步变慢时列明差异与未测项，不能只按资源下降判定通过。
