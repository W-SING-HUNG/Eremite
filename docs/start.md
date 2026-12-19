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

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 提示 Node 版本不一致 | 切换到 24.23.0，在同一终端重新安装依赖。 |
| 示例无法启动 | 检查 WSL 发行版名称、WSLg、隔离环境和 Git for Windows 的 OpenSSL。保留浏览器隔离设置。 |
| 文件工具不可用 | 检查服务端执行器和对应的[引擎版本](tools.md)。 |
| 更换设备后没有看到文件 | 先在原设备查看同步状态，确认文件已上传，再在新设备刷新资料库。 |

[下一步 · 使用工作区](workspace.md)
