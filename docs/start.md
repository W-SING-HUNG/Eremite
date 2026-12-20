[Eremite](../README.md) / 快速开始

# 打开第一个工作区

在 Windows x64 上构建应用，再选择示例工作区或自托管服务。示例工作区有八条资料，可以直接试用搜索、阅读、专案和行动台。

## 1. 安装依赖

使用 Node.js **24.23.0** 和 Git for Windows。在源码根目录打开 PowerShell。

```powershell
node --version
npm.cmd ci
npm.cmd ci --prefix cloud --ignore-scripts
npm.cmd run build
```

构建会生成 `.next-cloud`。PDF 阅读组件从锁定的 PDF.js 包加载，构建时会核对文件摘要。合并、拆分和转换文件的运行环境见[文件工具](tools.md)。

## 2. 体验示例工作区

示例使用 WSL 2、WSLg 和独立的 Linux 浏览器。首次准备时，在专用的 Ubuntu 26.04 x64 环境中从源码根目录执行以下命令。环境需要 Python 3.11 或更高版本、bubblewrap、curl、dpkg-deb、fontconfig、X11 键盘数据及常用桌面运行库。

```bash
python3 tests/prepare-isolated-browser.py
```

准备脚本下载并校验指定的浏览器和显示组件。回到 Windows PowerShell，用 `wsl.exe --list --quiet` 查看发行版名称，将下面的名称改成实际值。

```powershell
$env:EREMITE_BROWSER_WSL_DISTRO = 'Ubuntu-26.04'
npm.cmd run test:unified:browser -- --preview-workspace
```

保留终端，等待窗口打开。关闭示例后，本次操作随临时工作区一起清除。需要保留自己的资料时，请连接[自托管服务](deployment.md)。

## 3. 试试这些操作

1. 在资料库中打开「摄影笔记」，点击「快速预览」。
2. 按 <kbd>Ctrl</kbd> + <kbd>K</kbd>，搜索「摄影课程」，切换到专案的「行动」页。
3. 打开「完成本周构图练习」，沿着关联资料回到原文。

## 本地开发服务

只需启动服务时，在源码根目录执行 `npm.cmd ci` 和 `npm.cmd run dev`。首次运行会按锁文件补齐服务端依赖并构建应用。已有构建会先校验完整性。每次启动使用独立的临时目录、本地证书和两个回环端口。服务不会打开浏览器或安装系统证书。

- 等待终端显示 `review_ready`。使用终端给出的 `curl.exe --cacert` 命令检查登录页，证书只用于本次连接。
- 使用以 `.test` 结尾的邮箱进行注册测试。在服务终端输入 `mailbox` 可读取本次会话的邮件。
- 输入 `stop` 停止服务并清理临时数据。已准备好的独立环境可用 `npm.cmd run dev -- --root <绝对路径>` 启动，数据会保留。
- 需要图形界面时，请使用上面的「体验示例工作区」。提交改动前请按[贡献指南](../CONTRIBUTING.md)克隆完整仓库。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 提示 Node 版本不一致 | 切换到 24.23.0，在同一终端重新安装依赖。 |
| 示例无法启动 | 检查 WSL 发行版名称、WSLg、隔离环境和 Git for Windows 的 OpenSSL。保留浏览器隔离设置。 |
| 文件工具不可用 | 检查服务端执行器和对应的[引擎版本](tools.md)。 |
| 更换设备后没有看到文件 | 先在原设备查看同步状态，确认文件已上传，再在新设备刷新资料库。 |

[下一步 · 使用工作区](workspace.md)
