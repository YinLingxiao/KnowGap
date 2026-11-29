## Aporia 1.1.2

### 修复

- 修复从旧版 KnowGap 升级后，界面字标因 Electron 本地 HTTP 缓存仍显示旧版 `KnowGap` 的问题，现已正确展示 **Aporia** 字标。
- 为本地托管的非哈希静态资源添加 `Cache-Control: no-cache`，并在桌面端启动加载页面前清理 HTTP 缓存（不影响本地数据与设置），防止后续版本升级命中陈旧资源缓存。

Windows 10 / 11 用户可下载安装包，或点侧栏顶部的圆形更新图标升级。
