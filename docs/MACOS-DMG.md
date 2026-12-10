# macOS 拖拽安装盘

`scripts/build_macos_dmg.sh` 还是正式构建入口；Electron Builder 的 `dmg` 配置只改 Finder 卷的布局，不更改应用本身、产物名称或 Windows 安装方式。

安装盘背景使用 640 × 384 点的画布，Retina PNG 为 1280 × 768 像素；文字和箭头在背景里，应用和「Applications」则由 Finder 展示，后者是真正指向 `/Applications` 的链接。重新生成背景：

```sh
swift scripts/render-dmg-background.swift downany 1 desktop/build/dmg-background.png
swift scripts/render-dmg-background.swift downany 2 desktop/build/dmg-background@2x.png
```

验收时在 macOS 上双击产物，确认 Finder 自动展开且布局不重叠；核对 `Applications` 链接、应用名称、版本和架构。开发布局预览只可记录为预览，正式对外发行仍按发布指南签名、公证、验 Gatekeeper，并在隔离目录测试打开应用。
