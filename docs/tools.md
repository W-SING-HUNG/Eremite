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

## 网页和手机如何使用文件工具

在运行站点的同一台 Windows x64 主机上安装所需引擎。用执行账号在[私有目录](deployment.md)中准备站点配置和执行器配置，并为执行器创建独立的临时目录。下例使用 `D:\Services\EremiteKeys` 和 `D:\Services\ToolTemp`。

1. 为 `127.0.0.1` 签发专用的 PEM 格式 TLS 证书，证书的主题备用名称需包含 `IP:127.0.0.1`。证书和私钥分别保存为 `worker.crt`、`worker.key`。站点使用该证书固定对端身份。
2. 通过安全的密钥管理工具生成 32 个随机字节，编码为 43 字符的无填充 Base64URL 字符串。用同一值替换两份配置的 `key`。使用 UTF-8 无 BOM 保存，限制文件访问权限。
3. 创建 `host.json`，只包含下列三个字段。

```json
{
  "origin": "https://127.0.0.1:18443",
  "certificate": "D:\\Services\\EremiteKeys\\worker.crt",
  "key": "<共享密钥>"
}
```

4. 复制为 `worker.json`，再向对象中加入 `"privateKey": "D:\\Services\\EremiteKeys\\worker.key"` 和 `"scratch": "D:\\Services\\ToolTemp"`。从源码根目录启动执行器。

```powershell
node scripts/managed-native-tool-worker.mjs 'D:\Services\EremiteKeys\worker.json'
```

5. 等待 `managed_native_worker_ready`。在站点进程环境中设置 `EREMITE_CLOUD_NATIVE_TOOLS_FILE` 指向 `host.json` 的绝对路径，保留站点和 AI 设置，再启动服务。打开自动化中心，选择示例文件，确认执行后检查结果和原件版本。

### 临时目录长度

Windows 工具会在指定目录下创建独立的私有子目录。引擎工作路径含子目录最多 58 个字符，建议父目录不超过 47 个字符。若配置目录有效但过长，工具会尝试系统临时目录和本地应用数据目录。需要指定位置时，将执行进程的 `EREMITE_TOOL_SHORT_ROOT` 设为已存在的本地短目录，例如 `D:\Services\ToolTemp`。指定后只使用该备用位置。

遇到 `native_short_workspace_unavailable` 时，检查执行账号的创建权限、目录长度与路径。使用真实本地目录，避免网络路径、符号链接和目录联接。调整后重启执行器。

## 从工具结果返回原文

运行完成后，点击结果查看目标文件，或从运行记录回到来源。重试前可再次核对文件版本与输出位置。文件夹变更或输入更新时，重新选择当前版本再提交。
