import json

import pytest

import src.data.json_config as json_config
from src.data.json_config import JsonConfig


def test_new_config_defaults_to_dark(tmp_path):
    cfg = JsonConfig(str(tmp_path / "config.json"))
    assert cfg.get_theme_mode() == "dark"


def test_saved_theme_modes_are_preserved(tmp_path):
    for mode in ("light", "dark", "system"):
        path = tmp_path / mode / "config.json"
        path.parent.mkdir()
        path.write_text(f'{{"theme_mode": "{mode}"}}', encoding="utf-8")
        assert JsonConfig(str(path)).get_theme_mode() == mode


def test_defaults_and_roundtrip(tmp_path):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    assert cfg.get_concurrent_downloads() == 3
    assert cfg.get_download_dir().endswith("Downloads/Downany") or cfg.get_download_dir().endswith(
        "Downloads\\Downany"
    )
    cfg.set_concurrent_downloads(5)
    cfg.set_theme_mode("dark")
    again = JsonConfig(str(path))
    assert again.get_concurrent_downloads() == 5
    assert again.get_theme_mode() == "dark"


def test_sanitizes_trae_download_dir(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(
        '{"download_dir": "/tmp/TraeDownloader", "concurrent_downloads": 3}',
        encoding="utf-8",
    )
    cfg = JsonConfig(str(path))
    assert "TraeDownloader" not in cfg.get_download_dir()
    assert cfg.get_download_dir().endswith("Downany")


def test_sanitizes_videodownloader_download_dir(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(
        '{"download_dir": "/tmp/VideoDownloader/clips", "concurrent_downloads": 3}',
        encoding="utf-8",
    )
    cfg = JsonConfig(str(path))
    assert "VideoDownloader" not in cfg.get_download_dir()
    assert cfg.get_download_dir().endswith("Downany/clips") or cfg.get_download_dir().endswith(
        "Downany\\clips"
    )


def test_proxy_for_download_none_when_disabled(tmp_path, monkeypatch):
    monkeypatch.setattr(json_config, "detect_system_proxy", lambda: None)
    cfg = JsonConfig(str(tmp_path / "c.json"))
    cfg.set_proxy_enabled(False)
    cfg.set_proxy_url("http://127.0.0.1:7890")
    assert cfg.get_proxy_for_download() is None


def test_proxy_for_download_auto_detects_system_proxy_when_disabled(tmp_path, monkeypatch):
    monkeypatch.setattr(
        json_config,
        "detect_system_proxy",
        lambda: "http://127.0.0.1:7897",
    )
    cfg = JsonConfig(str(tmp_path / "c.json"))

    assert cfg.get_proxy_for_download() == "http://127.0.0.1:7897"


def test_telemetry_enabled_roundtrip(tmp_path):
    cfg = JsonConfig(str(tmp_path / "config.json"))
    updated = cfg.update_from_dict({"telemetry_enabled": True})
    assert updated["telemetry_enabled"] is True
    again = JsonConfig(str(tmp_path / "config.json"))
    assert again.is_telemetry_enabled() is True


def test_cookiefile_reaches_download_options(tmp_path):
    cookiefile = tmp_path / "cookies.txt"
    cookiefile.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    cfg = JsonConfig(str(tmp_path / "config.json"))

    cfg.update_from_dict({"cookiefile": str(cookiefile)})

    assert cfg.build_download_options().cookiefile == str(cookiefile)


def test_update_from_dict_rejects_empty_proxy_when_enabled(tmp_path):
    cfg = JsonConfig(str(tmp_path / "c.json"))
    try:
        cfg.update_from_dict({"proxy_enabled": True, "proxy_url": ""})
        assert False, "expected ValueError"
    except ValueError as exc:
        assert "代理" in str(exc)


def test_invalid_windows_filename_template_does_not_mutate_config(tmp_path):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    cfg.update_from_dict({"filename_template": "%(title)s.%(ext)s"})
    before_bytes = path.read_bytes()
    before_data = cfg.to_dict()

    with pytest.raises(ValueError):
        cfg.update_from_dict({"filename_template": r"..\%(title)s.%(ext)s"})

    assert path.read_bytes() == before_bytes
    assert cfg.to_dict() == before_data


@pytest.mark.parametrize("source", ["load", "reload", "patch", "build"])
@pytest.mark.parametrize("value,expected", [(-7, 0), (0, 0), (4, 4), (16, 16),
                                          (32, 32), (128, 32), ("100", 32), (None, 0)])
def test_fragment_limit_is_bounded_at_every_config_boundary(tmp_path, monkeypatch, source, value, expected):
    monkeypatch.setattr(json_config, "detect_system_proxy", lambda: None)
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    if source in {"load", "reload"}:
        saved = cfg.to_dict()
        saved.update({"concurrent_fragments": value, "custom_setting": "keep"})
        path.write_text(json.dumps(saved), encoding="utf-8")
        if source == "load":
            cfg = JsonConfig(str(path))
        else:
            cfg.reload_from_disk()
        assert cfg.to_dict()["custom_setting"] == "keep"
    elif source == "patch":
        cfg.update_from_dict({"concurrent_fragments": value})
    else:
        cfg._data["concurrent_fragments"] = value
    assert cfg.build_download_options().concurrent_fragments == expected
    if source != "build":
        assert cfg.to_dict()["concurrent_fragments"] == expected


@pytest.mark.parametrize("source", ["load", "reload"])
@pytest.mark.parametrize("value,expected", [(-2, 1), (0, 1), (30, 10), ("99", 10)])
def test_legacy_worker_count_stays_within_scheduler_limits(tmp_path, source, value, expected):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    saved = cfg.to_dict()
    saved["concurrent_downloads"] = value
    path.write_text(json.dumps(saved), encoding="utf-8")
    if source == "load":
        cfg = JsonConfig(str(path))
    else:
        cfg.reload_from_disk()
    assert cfg.get_concurrent_downloads() == expected
    assert cfg.to_dict()["concurrent_downloads"] == expected


@pytest.mark.parametrize("source", ["load", "reload"])
def test_unreadable_legacy_resource_values_use_safe_defaults(tmp_path, source):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    saved = cfg.to_dict()
    saved.update({"concurrent_downloads": "future-value", "concurrent_fragments": "future-value"})
    path.write_text(json.dumps(saved), encoding="utf-8")
    if source == "load":
        cfg = JsonConfig(str(path))
    else:
        cfg.reload_from_disk()
    assert cfg.get_concurrent_downloads() == 3
    assert cfg.to_dict()["concurrent_fragments"] == 4


def test_invalid_fragment_patch_does_not_change_settings(tmp_path):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    before = path.read_bytes(), cfg.to_dict()
    with pytest.raises(ValueError):
        cfg.update_from_dict({"concurrent_fragments": "not-a-number"})
    assert (path.read_bytes(), cfg.to_dict()) == before


def test_old_config_without_harness_keys_gets_defaults(tmp_path):
    path = tmp_path / "config.json"
    path.write_text('{"theme_mode": "light"}', encoding="utf-8")
    cfg = JsonConfig(str(path))
    assert cfg.is_harness_auto_run() is False
    assert cfg.get_harness_steps() == []
    assert cfg.to_dict()["harness_steps"] == []


def test_harness_settings_are_normalized_and_persisted(tmp_path):
    path = tmp_path / "config.json"
    cfg = JsonConfig(str(path))
    updated = cfg.update_from_dict({
        "harness_auto_run": 1,
        "harness_steps": [
            {"name": " probe_media ", "extra": "dropped"},
            {"name": "extract_audio", "params": {"format": "m4a"}},
        ],
    })
    assert updated["harness_auto_run"] is True
    assert updated["harness_steps"] == [
        {"name": "probe_media"},
        {"name": "extract_audio", "params": {"format": "m4a"}},
    ]
    again = JsonConfig(str(path))
    assert again.is_harness_auto_run() is True
    assert again.get_harness_steps() == updated["harness_steps"]


@pytest.mark.parametrize(
    "steps, message",
    [
        ("probe_media", "必须是数组"),
        ([{"name": ""}], "缺少名称"),
        ([{"params": {}}], "缺少名称"),
        (["probe_media"], "格式无效"),
        ([{"name": "probe_media", "params": []}], "参数必须是对象"),
        ([{"name": "probe_media"}] * 21, "最多 20 个"),
    ],
)
def test_invalid_harness_steps_are_rejected_without_mutation(tmp_path, steps, message):
    cfg = JsonConfig(str(tmp_path / "config.json"))
    before = cfg.to_dict()
    with pytest.raises(ValueError, match=message):
        cfg.update_from_dict({"harness_steps": steps})
    assert cfg.to_dict() == before
