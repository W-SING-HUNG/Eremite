<p align="center">
  <img src="docs/media/eremite.svg" width="100%" alt="Eremite">
</p>

<h1 align="center">从资料到下一步行动</h1>

<p align="center">
  Eremite 2.0.1 是一个跨设备的私人工作区。把文件、链接和待办放在一起，从行动清单随时回到原文。
</p>

<p align="center">
  <a href="#工作区导览">导览</a> · <a href="#设计与实现">设计与实现</a> · <a href="#快速开始">快速开始</a> · <a href="README.en.md">English</a>
</p>

<img src="cloud/web/eremite-product-hero.webp" width="100%" alt="桌面资料库中的摄影笔记、课程表、器材清单和参考链接">

<p align="center"><sub>Windows　 /　 网页　 /　 手机浏览器</sub></p>

<p align="center"><a href="https://github.com/W-SING-HUNG/Eremite/releases">下载源码与查看发行说明 ↗</a></p>

## 工作区导览

**周六清晨，从三个角度拍摄同一栋建筑，分别记录顺光、侧光和逆光的效果。** 这是摄影课上的一道练习。构图示例在网页里，老师的讲解记在笔记里，出发前还要核对器材清单。

在 Eremite 里，可以从三个地方开始。准备上课时打开资料库，安排本周练习时进入专案，到了现场直接查看行动台。三个入口指向同一组资料。

### 01　找到那份笔记

上课时先保存网页链接，课后再把课程表和笔记放进资料库。还没决定归档位置的文件，可以留在「未归入专案」，之后批量整理。

按 <kbd>Ctrl</kbd> + <kbd>K</kbd>，输入「摄影」。同一个面板里可以打开《摄影笔记》、进入「摄影课程」专案，或直接跳到「整理建筑摄影作品集」这项行动。

<img src="docs/media/desktop-commands.png" width="100%" alt="搜索与跳转面板按标题列出资料、专案和行动">

<p align="center"><kbd>↑</kbd> <kbd>↓</kbd> 选择结果　　<kbd>Enter</kbd> 打开　　<kbd>Esc</kbd> 返回</p>

**专案决定资料放在哪里，标签提供另一种查找方式。** 把课程讲义放进「摄影课程」，把出行计划放进「旅行准备」。给两边的参考资料都加上「建筑」标签，下次选拍摄地点时就能一起查找。

### 02　阅读原文，保留需要的版本

打开《摄影笔记》，正文居中显示，左侧可以切换到器材清单或课程表，右侧显示原件的版本、格式和大小。收起「原件信息」，就能把更多空间留给正文。

<img src="cloud/web/eremite-tour-viewer.webp" width="100%" alt="快速预览中的《光线与构图》，左侧是相邻文件，右侧显示当前版本 v1">

在《光线与构图》中，老师建议观察光线从不同方向照过来时，建筑的纹理和轮廓如何变化。选择「保留此版本供离线使用」，就能把这份笔记带到拍摄现场。

回家后，把焦距、拍摄时间和观察结果补进笔记，保存为新版本。想重新采用课堂上的写法时，恢复旧版会生成一个新版本，练习当天的记录仍可查阅。

[查看文件预览与版本操作](docs/workspace.md)

### 03　从专案切换到今天的行动

「摄影课程」只列出与课程有关的任务。切换到行动台，旅行预订、本月书单和摄影练习就会出现在同一张待办清单上。设置优先级和截止日期，决定今天先做哪一项。

<img src="cloud/web/eremite-tour-automation.webp" width="100%" alt="行动台汇总三个专案的五项待办，右侧显示各项行动关联的资料数量">

给「完成本周构图练习」关联《摄影构图基础》。在现场打开这项行动，就能沿着关联资料查看示例。完成后，在「已完成」中仍可回看当时参考的内容。

### 04　带着专案出门

<p align="center">
  <a href="docs/media/mobile-project-content.png"><img src="docs/media/mobile-project-content.png" width="30%" alt="手机上的摄影课程专案，列出三份参考资料"></a>
  <a href="docs/media/mobile-project-actions.png"><img src="docs/media/mobile-project-actions.png" width="30%" alt="同一专案切换到行动，查看构图练习和作品集计划"></a>
  <a href="cloud/web/eremite-mobile-viewer.webp"><img src="cloud/web/eremite-mobile-viewer.webp" width="30%" alt="在手机上阅读摄影笔记并保留指定版本"></a>
</p>

<p align="center"><sub>浏览专案资料　 /　 核对拍摄任务　 /　 查阅课堂笔记</sub></p>

手机保留了桌面端的专案结构。底部可以切换常用页面，专案内的「资料」「行动」「自动化」始终围绕当前专案展开。

第一次使用新设备时，联网登录并完成设备授权。出发前，在要带走的设备上保留所需文件。文件列表跟随账号同步，离线原件由每台设备分别选择。

### 05　在资料旁提问

选择一份资料，打开 **Ask Eremite**。展开「上下文与资料使用方式」，可以查看这次对话将使用哪些内容。提问时，所选上下文会发送给配置的模型服务。读取 PDF 或 Word 正文需要为本次请求单独授权。

<p align="center">
  <img src="cloud/web/eremite-ask.webp" width="410" alt="Ask Eremite 示例对话，说明怎样在手机上离线查看摄影笔记"><br>
  <sub>示例对话　 /　 如何离线查看摄影笔记</sub>
</p>

也可以请助手把阅读内容整理成练习计划。

> 根据这份笔记，为周六的建筑摄影安排三项练习。每项写明要观察的光线、拍摄位置和需要记录的参数。

建议的行动先保存为草稿。核对标题、日期和关联资料，选择要执行的项目，确认后加入行动台。对话保留在「AI 对话」中，方便下次继续讨论。

### 06　整理并交付作品

选片结束后，打开自动化中心。把练习笔记导出为 Word 文档，把选中的照片转换为适合网页展示的图片，或从课程讲义中提取要附在作品集后的几页。

<img src="docs/media/desktop-tools.png" width="100%" alt="自动化中心的行动草稿、文件格式转换器和 PDF 工具，以及可选的来源文件">

| 任务 | 支持的操作 | 执行引擎 |
| :--- | :--- | :--- |
| 准备图片 | PNG、JPEG、WebP、AVIF 互转 | Sharp |
| 整理笔记 | Markdown 导出 HTML 或 DOCX，HTML 转 Markdown | Pandoc |
| 导出讲义 | DOCX、XLSX、PPTX 转 PDF | LibreOffice |
| 编排 PDF | 合并、拆分、提取、旋转、重排页面 | qpdf |

运行前核对来源版本和目标文件夹。处理完成后，从运行记录打开结果，或回到输入文件。网页和手机可以把任务交给已配置的 Windows 执行器。

[查看 18 项格式转换](src/modules/automations/tools/file-converter/accepted-capabilities.json)　·　[安装文件工具](docs/tools.md)

## 离线与恢复

**在手机上改了练习计划，电脑上也改了同一项待办，重新联网后会怎样？**

本机先保存待同步操作。重新联网时，服务端核对版本。如果两次编辑发生冲突，工作区会并列展示本机修改与服务器版本。对于支持逐字段处理的修改，可以只重新提交手机上改动的部分。

| 遇到的情况 | 在哪里处理 |
| :--- | :--- |
| 上传途中断网 | 在「本机原件」中查看待上传文件，继续上传或下载本机副本。 |
| 文本编辑尚未保存 | 重新打开编辑器，核对草稿后保存为新版本。 |
| 需要更换设备 | 检查待同步数量，在「账号与安全」中导出已同步资料。 |
| 忘记密码后需要找回旧草稿 | 保留旧加密副本并重新同步。找回原密码后，可单独导出旧副本中的本机修改。 |

[了解本机备份与工作区导出的区别](docs/recovery.md)

## 设计与实现

Eremite 的界面围绕三种关系展开。**资料**记录内容和来源，**专案**把相关资料与行动放在一起，**行动**记录下一步要做什么。文件有独立的版本历史，因此同一份资料可以长期被引用，工具也能准确记录某次运行使用了哪一版。

### 同一个工作区，三种访问方式

浏览器和手机用 IndexedDB 保存本机副本。Windows 客户端使用 SQLite，并通过系统提供的 DPAPI 保护设备凭据。两端共用 React 界面和同步协议。服务端把检索所需的元数据与文件原件分开保存，上传时计算 SHA-256。

- [工作区入口](cloud/web/unified-app.mjs) · [数据流图](docs/architecture.md)
- [浏览器副本](cloud/sync/indexed-replica.mjs) · [Windows 副本](cloud/sync/sqlite-replica.mjs)

### 三个值得细看的实现

<details>
<summary><b>网络中断后，怎样避免重复创建行动？</b></summary>

一次操作从进入本机队列开始就带有标识。如果服务端已经保存行动，回执却在途中丢失，设备会带着原标识重试。服务端可以识别这次操作，返回相应结果。本机收到匹配的回执后再更新队列。

[同步服务](cloud/sync/service.mjs) · [多设备同步测试](tests/unified-sync-http.test.mjs)

</details>

<details>
<summary><b>转换失败后，怎样确认输出仍会写入正确的文件夹？</b></summary>

用户可能在两次运行之间改名或移动上级文件夹。重试时，工具会重新核对目标位置。路径摘要让深层目录也能保留紧凑的校验信息。对应的测试建立了 320 层文件夹，分别检查图片转换和 PDF 处理在路径变化后的行为。

[重试记录](src/modules/automations/tools/retry-snapshot.ts) · [深层目录测试](tests/tool-run-retry-deep-folders.test.mjs)

</details>

<details>
<summary><b>写入文件时应用退出，重新启动后会发生什么？</b></summary>

文件上传分阶段处理。暂存原件、核对内容和写入资料记录之间都有可能发生中断。文件操作日志为恢复过程提供依据。测试会在不同阶段结束写入进程，重新打开数据集，再核对文件和资料记录。

[中断恢复测试](tests/cloud-files-safety.test.mjs) · [文件一致性测试](tests/cloud-files-consistency.test.mjs)

</details>

## 快速开始

在 Windows x64 上准备 **Node.js 24.23.0** 和 Git for Windows。在源码根目录打开 PowerShell，安装依赖并构建应用。

```powershell
npm.cmd ci
npm.cmd ci --prefix cloud --ignore-scripts
npm.cmd run build
```

**启动临时服务**　运行 `npm.cmd run dev` 启动本地 HTTPS 服务。可用测试邮箱注册，输入 `stop` 结束会话并清理数据。[开发指南](docs/start.md)

**体验示例工作区**　按[启动指南](docs/start.md)配置 WSL 2 和 WSLg，打开包含八条资料的示例。搜索「摄影课程」，从「行动」切换到「资料」，即可浏览上面的专案。

**搭建个人服务**　按[部署指南](docs/deployment.md)配置 HTTPS、账号邮件与存储位置。Windows 客户端、网页和手机浏览器连接同一站点。

## 项目指南

| 日常使用 | 技术文档 |
| :--- | :--- |
| [整理与查找资料](docs/workspace.md) | [系统设计与源码导航](docs/architecture.md) |
| [文件转换与 PDF](docs/tools.md) | [PDF 组件与构建](docs/pdf-core.md) |
| [离线资料与账号恢复](docs/recovery.md) | [参与贡献](CONTRIBUTING.md) · [报告安全问题](SECURITY.md) |

---

<p align="center">
  <b>翁成航 · Chenghang Weng</b><br>
  <a href="https://github.com/W-SING-HUNG">@W-SING-HUNG</a>
  &nbsp; · &nbsp; <a href="LICENSE">Apache 2.0</a> &nbsp; · &nbsp; <a href="NOTICE">署名</a>
  &nbsp; · &nbsp; <a href="THIRD-PARTY-NOTICES.md">第三方组件</a>
  &nbsp; · &nbsp; <a href="SUPPORT.md">获取帮助</a>
</p>
