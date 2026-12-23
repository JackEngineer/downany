"""CLI 与 harness 共用的 DownloadManager 装配（不启动 Sidecar JSON Lines 服务）。"""
from __future__ import annotations

from src.core.download_manager import DownloadManager
from src.data.database import HistoryDB
from src.data.json_config import JsonConfig
from src.data.queue_store import QueueStore
from src.data.telegram_delivery_store import TelegramDeliveryStore
from src.sidecar.paths import AppPaths
from src.sidecar.telegram_delivery_service import TelegramDeliveryService


def build_manager(paths: AppPaths) -> tuple[DownloadManager, JsonConfig]:
    HistoryDB._instance = None
    config = JsonConfig(str(paths.config_path))
    db = HistoryDB(db_path=str(paths.history_db_path))
    store = QueueStore(str(paths.history_db_path))
    telegram = TelegramDeliveryService(
        config,
        TelegramDeliveryStore(str(paths.history_db_path)),
    )
    manager = DownloadManager(
        config=config,
        db=db,
        queue_store=store,
        temp_dir=str(paths.temp_dir),
        output_ready_sink=telegram,
    )
    manager.restore_tasks()
    manager.start()
    return manager, config
