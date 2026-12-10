# Downany 核心隐式不变量目录

记录日期：2026-12-01。每条是可测试命题，不是散文证明。
标记：`property` 可随机/穷尽；`model-check-ish` 表驱动穷尽；`manual-ops` 需真机。

## INV-1 终态与删除后状态不倒退

**命题。** 对任意任务，若当前 `TaskStatus` 属于 `{completed, failed, cancelled}`，则任何 `TaskAction` 除显式 `retry`（仅 failed/cancelled）外，`decide_task_action` 的结果不得改变 `next_status`/`next_intent`（outcome=`skipped`）。`completed` 上的 `retry` 亦为 skipped。删除后的任务不再出现在快照中，旧 worker 回调不得把该 id 写回非终态。

**锚点。** `src/core/task_actions.py`（`decide_task_action`）；`src/core/download_manager.py`（移除与 worker 收尾）。

**测法。** `model-check-ish`：穷尽 `TaskStatus × TaskRunIntent × TaskAction × worker_active`。反例位：终态被 pause/resume 改回 pending/downloading。

**覆盖。** `tests/core/test_task_actions.py`；扩展见 `tests/core/test_task_action_properties.py`。

## INV-2 输出提交不覆盖已有成品

**命题。** `publish_no_replace(hidden, target)` 在 `target` 已存在时抛 `FileExistsError`，且 `target` 字节不变。`commit_output_bundle` 在最终路径占用时改用副本名或失败回滚，不得截断已有主文件。

**锚点。** `src/core/output_commit.py`。

**测法。** `property`：随机 payload / 文件名叶；先提交一次，再提交冲突。反例位：第二次提交后原文件哈希变化。

**覆盖。** `tests/core/test_output_commit.py`；扩展见 `tests/core/test_output_commit_properties.py`。

## INV-3 暂停意图与重试选项保留

**命题。** 用户 `PAUSE` 写入 `TaskRunIntent.PAUSE`；进程退出时正在下载且意图为 `RUN` 的任务恢复为可再调度状态（normalize 后 pending+run），用户暂停的任务保持 paused+pause。`RETRY` 刷新代理/Cookie/速度/分片等恢复类设置，但保留任务自己的 `output_path`、`quality`、`format_id`、`audio_only`、`postprocessing`。

**锚点。** `src/core/task_actions.py`；`src/core/download_manager.py`（`_refresh_retry_recovery_options`）。

**测法。** `property` / 现有恢复测试。反例位：用户暂停重启后自动开始下载；重试后画质被全局设置覆盖。

**覆盖。** `tests/core/test_queue_restore.py`；`tests/core/test_task_actions.py`；`tests/core/test_retry_option_properties.py`。

## INV-4 Sidecar 握手前拒绝业务；stdout 仅 JSON Lines

**命题。** Electron 在双方 hello 完成前，`request` 抛「未连接」。Sidecar 若首行不是 hello 则在恢复队列前退出。服务模式下每条 stdout 写入都是 `encode_message` 的单行 JSON；启动/诊断日志走 stderr。

**锚点。** `desktop/electron/sidecar.ts`；`src/sidecar/server.py`；`src/sidecar/codec.py`。

**测法。** `model-check-ish` + 子进程。反例位：握手前业务请求成功；stdout 混入日志文本。

**覆盖。** `desktop/electron/sidecar.test.ts`；`tests/sidecar/test_e2e_subprocess.py`；`tests/sidecar/test_stdout_protocol_properties.py`。

## INV-5 引擎启用：忙碌不切换；失败回滚活动指针

**命题。** 存在 pending/downloading、未退出 worker、解析/搜索/准备或 Telegram sending 时，冻结返回 busy，且不改写 `active.json`。启用后新进程身份不符则写回日记中的 previous 选择；无法确认时留下日记并在下次启动恢复。

**锚点。** `src/core/download_manager.py`（`freeze_for_engine_update`）；`desktop/electron/engineUpdater.ts`；`src/sidecar/handlers.py`（`_freeze_engine`）。

**测法。** `model-check-ish`。反例位：busy 时 `active.json` 已指向新引擎。

**覆盖。** `tests/sidecar/test_engine_activation_gate.py`；`desktop/electron/engineUpdater.test.ts`。
