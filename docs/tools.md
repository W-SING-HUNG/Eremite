[Eremite](../README.md) / 文件工具

# 将结果存回专案

打开「自动化中心」，选择工具和来源文件，核对版本与目标文件夹后确认。运行记录会保留输入、处理状态和可用的输出。手机和网页也可以从这里提交任务，文件处理在已配置的 Windows 执行器上运行。

## 文件转换

| 文件 | 可选操作 | 执行引擎 |
| --- | --- | --- |
| PNG、JPEG、WebP、AVIF | 四种格式之间相互转换 | Sharp |
| Markdown | 导出 HTML 或 DOCX | [Pandoc](https://pandoc.org/installing.html) 3.1 及以上 |
| HTML | 转为 Markdown | Pandoc |
| DOCX、XLSX、PPTX | 导出 PDF | [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) 7.6 及以上 |

完整的 [18 项转换清单](../src/modules/automations/tools/file-converter/accepted-capabilities.json) 包含每种操作支持的配置。

## PDF 页面处理

合并多份 PDF，按页数拆分长文档，提取指定页面，旋转或重排页面。阅读 PDF 使用 PDF.js，页面处理使用 qpdf。

### 安装 qpdf

Windows x64 选择 [qpdf 12.4.3](https://github.com/qpdf/qpdf/releases/tag/v12.4.3) 的 MSVC x64 压缩包。保留解压后的完整 `bin` 目录，将它加入运行文件工具的进程 PATH。

```powershell
qpdf --version
node --import ./tests/register-typescript-loader.mjs tests/pdf-tools-artifact.test.mjs
```

应用在调用前检查可执行文件和配套动态库。可用 [文件摘要](../vendor/pdf-tools/qpdf-sha256.json) 核对安装目录。工具显示不可用时，先检查进程所见的版本和搜索路径。

## 从工具结果返回原文

运行完成后，点击结果查看目标文件，或从运行记录回到来源。重试前可再次核对文件版本与输出位置。文件夹变更或输入更新时，重新选择当前版本再提交。
