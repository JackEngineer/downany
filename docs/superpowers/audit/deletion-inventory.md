# 可证删减清单（Unit 3）

| 候选 | 证据 | 爆破半径 | 决定 |
|------|------|----------|------|
| `desktop/electron/telegram/redaction.ts` | 全仓库无 import | low | 已删 |
| `src/sidecar/telemetry.report_failure` | 仅自调用 `maybe_report_failure`，无外部引用 | low | 已删 |
| `desktop/electron/settingsWindow.getSettingsWindow` | 无调用方 | low | 已删 |
| `ensurePrivateSidecarRecoveryPaths` / `ensurePrivateTelegramFile` / `selectSidecarRecoveryPrivatePaths` | 生产无调用；selector 仅测试引用 | low | 已删 |
| v0.3.1 acceptance scripts | CI/文档仍可能点名；basename 扫描不可靠 | med | 保留 |
| VIDEODL_* 环境兼容 | AGENTS 明确保留兼容 | high | 保留 |
| `probe_douyin_response.py` | `tests/core/test_douyin_response_probe.py` 引用 | low | 保留 |

不以 LOC% 为成功条件。删前删后跑 `scripts/ambitious_gate.sh`。
