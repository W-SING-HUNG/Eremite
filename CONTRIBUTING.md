[Eremite](README.md) / 贡献指南

# 参与 Eremite

欢迎提交可复现的问题、界面改进、文档修订和代码。涉及多端交互或数据模型的改动，可以先在 [Issues](https://github.com/W-SING-HUNG/Eremite/issues) 里说明使用场景。

## 开始开发

提交改动需要完整的 Git 历史。请从自己的分支或 Fork 开始，在克隆目录的根目录运行检查。若使用浅克隆，先运行 `git fetch --unshallow`。

```powershell
git clone https://github.com/W-SING-HUNG/Eremite.git
cd Eremite
```

发行 ZIP 可用于构建和体验。解压后运行 `npm.cmd run check:source` 可核对源码和依赖包。提交检查还会读取 Git 索引、基准版本和提交身份，需要在完整克隆中执行。

按[快速开始](docs/start.md)安装依赖。完整验证使用 Windows x64、Node.js 24.23.0 和 [qpdf 12.4.3](docs/tools.md)。

```powershell
npm.cmd run typecheck
npm.cmd run verify
```

为测试使用独立目录和示例数据。Windows 上的浏览器测试使用[隔离 Linux 环境](docs/start.md)。切勿用全新的 Windows 浏览器配置反复启动自动化测试，以免触发系统账号锁定。

## 提交改动

- 说明用户能看到的变化和复现步骤。界面改动可附桌面与手机截图。
- 给异常路径添加测试，例如断网、版本冲突和取消处理。
- 保留已经发布的迁移文件，新增迁移时同步提供恢复验证。
- 文件预览只读，工具和 AI 的写入操作经过用户确认。
- 只提交相关源码、示例和文档。提交前运行 `npm.cmd run check:public-delivery`，使用 GitHub 隐私邮箱。

提交内容请遵守 [Apache License 2.0](LICENSE)，并保留第三方署名。涉及账号、权限或数据隔离的问题，请使用[安全报告渠道](SECURITY.md)。
