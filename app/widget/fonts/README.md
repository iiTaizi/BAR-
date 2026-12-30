# 本地字体资源

字体在运行时完全从本目录加载，不发网络请求。

- **Inter Variable**（`inter/`）：拉丁字母与数字，SF Pro 风格的开源替代。来源：`@fontsource-variable/inter` 6.0.1；许可：SIL Open Font License 1.1（见 `inter/LICENSE`）。
- **Noto Sans SC Variable**（`noto-sans-sc/`）：中文，PingFang SC 风格的开源替代。来源：`@fontsource-variable/noto-sans-sc` 6.0.1；许可：SIL Open Font License 1.1（见 `noto-sans-sc/LICENSE`）。

界面的 `font-family` 顺序是：`SF Pro Text` / `SF Pro Display` / `-apple-system` → `Inter Variable` → `PingFang SC` → `Noto Sans SC Variable` → `Helvetica Neue` → `Microsoft YaHei UI`。

这意味着：

- 在装有苹果字体的 macOS / 已装 SF 与 PingFang 的 Windows 上，直接使用苹果字体；
- 在当前这台没有 SF Pro / PingFang 的 Windows 上，自动回退到随项目打包的 Inter + Noto Sans SC，视觉上接近苹果系统字体；
- 没有把受 Apple 许可约束的 SF Pro / PingFang 字体文件复制进项目。
