[Eremite](../README.md) / 自托管

# 连接自己的服务

Windows 和网页使用同一个 HTTPS 站点。部署时将应用程序、数据集、凭据和备份分别放在独立位置。服务端环境模板位于 [cloud/deploy](../cloud/deploy)。

## 选择部署方式

| 运行位置 | 工作区与同步 | AI 助手 | 网页与手机提交的文件任务 |
| --- | --- | --- | --- |
| Windows x64 服务端 | 支持 | 按工作区配置 | 同机 Windows 执行器 |
| Linux 服务端 | 支持 | 按工作区配置 | 当前执行器仅支持同机 Windows x64 |
| Windows 客户端 | 连接 HTTPS 站点 | 使用站点配置 | 本机工具可使用本机引擎 |

希望网页同时使用 AI 和文件处理时，在一台 Windows x64 计算机上运行服务端与独立的工具执行器。浏览器连接站点，由服务端核对账号和原件版本后提交任务。执行器仅监听本机回环地址。

## 服务端

1. 使用 Node.js 24.23.0，在目标平台安装根目录和 `cloud` 的锁定依赖，运行 `npm run build`。
2. 按 [应用环境模板](../cloud/deploy/app.env.example) 设置服务端进程环境。为新数据集生成独立 UUID，设置 `EREMITE_DATA_DIR`、`EREMITE_DATASET_ID`、`PUBLIC_ORIGIN` 和监听端口。应用账号独占数据目录，Linux 目录权限为 0700。
3. 将密钥环和代理令牌放在受保护文件中，由 [服务单元](../cloud/deploy/eremite-cloud.service) 提供。密钥环是包含 `activeKeyId` 和 `keys` 的 JSON 对象，当前标识必须能在 `keys` 中找到。每个密钥与代理令牌分别使用独立的 32 字节随机值，编码为小写十六进制。
4. 在新建的空数据目录上运行初始化命令。已有数据集采用升级和恢复流程。

```sh
node scripts/cloud-data.mjs provision
node scripts/cloud-data.mjs init
node scripts/cloud-data.mjs check
```

## 创建首个账号

在服务停止时运行 [账号管理命令](../scripts/cloud-owner.mjs)。输入文件与输出文件使用数据目录之外的受保护绝对路径。创建时，输入 JSON 包含 `login`、`password` 和 `workspaceName`。先将输出中的验证器密钥加入自己的验证器并保存恢复码，再使用激活令牌、动态码和恢复码保存确认完成激活。

```sh
node scripts/cloud-owner.mjs provision --input "$OWNER_INPUT" --output "$OWNER_SETUP"
node scripts/cloud-owner.mjs activate --input "$OWNER_ACTIVATION"
node scripts/cloud-owner.mjs status
```

激活文件字段为 `activationToken`、`totp`、`recoveryAcknowledged`。操作后妥善保管恢复材料。

## HTTPS 和可选服务

按 [Caddy 配置](../cloud/deploy/Caddyfile) 设置域名、TLS、代理令牌和上传限制。站点地址需与应用的 `PUBLIC_ORIGIN` 完全一致。用 `npm start` 启动已构建的服务，或按 systemd 模板部署。

| 功能 | 配置入口 |
| --- | --- |
| 注册与邮件 | 配置 [邮件服务](../cloud/runtime/mail-provider-config.mjs)，通过 `EREMITE_CLOUD_MAIL_CONFIGURATION_FILE` 指向配置文件。验证投递与退信回调后，设置 `EREMITE_CLOUD_ACCOUNT_REGISTRATION=enabled`。 |
| AI 助手 | `EREMITE_CLOUD_AI_CREDENTIALS_FILE` 指向独立的工作区配置文件。详见下方设置。 |
| 文件处理 | `EREMITE_CLOUD_NATIVE_TOOLS_FILE` 指向受保护的执行器配置。另见[文件工具](tools.md)。 |
| 备份 | [快照与恢复命令](../scripts/cloud-backup.mjs)与[恢复演练定时器](../cloud/deploy/eremite-cloud-restore-exercise.timer) |

## 为工作区连接 AI

先在服务端创建独立凭据目录。凭据文件使用 UTF-8 JSON，放在数据目录、源码和构建目录之外。只将文件的绝对路径传给服务进程。

- Windows 使用本地 NTFS 目录。文件及其父目录的所有者和获准访问者限运行账号、SYSTEM 和本机管理员。可在源码根目录以服务账号执行下列命令创建一个新目录。上级目录需已存在。
- Linux 使用服务账号或 root 持有的 `0600` 文件和 `0700` 私有目录，各级上级目录均须禁止组用户和其他用户写入。

```powershell
node --input-type=module -e "import {createPrivateDirectory} from './scripts/private-directory.mjs'; createPrivateDirectory(process.argv[1])" 'D:\Services\EremiteKeys'
$env:EREMITE_CLOUD_AI_CREDENTIALS_FILE = 'D:\Services\EremiteKeys\models.json'
```

在受保护的目录中新建 `models.json`。将以下示例中的工作区 UUID、模型名称、服务地址和密钥替换为实际值。服务地址使用标准 HTTPS 域名。每个工作区只能出现一次。请在本机安全编辑器中填写密钥，保存后重启服务以加载配置。

```json
{
  "formatVersion": 1,
  "workspaces": [
    {
      "workspaceId": "5bd0ac26-ef2f-4dc9-9e03-19804cfc9ed7",
      "model": "example-model",
      "baseURL": "https://model.example.org/v1",
      "apiKey": "<模型服务密钥>"
    }
  ]
}
```

服务启动时校验配置，模型请求由用户发起。启动提示 `cloud_ai_credentials_invalid` 时，依次核对文件位置、权限、格式和工作区标识。文件大小上限为 64 KiB，最多配置 128 个工作区。

## Windows 客户端

在 Windows x64 上从同一份源码构建。将 `$ServiceOrigin` 设为实际服务的 HTTPS 源地址，将 `$Output` 设为源码目录之外尚未创建的绝对路径。

```powershell
npm.cmd run build:windows -- --output $Output --service-origin $ServiceOrigin
```

在空安装目录中使用发行方提供的可信 SHA-256 值校验压缩包。`$ToolsTemp` 指向已创建的本机临时目录，目录选择规则见[文件工具](tools.md)。

```powershell
& (Join-Path $Output 'Install-Eremite.ps1') -Account `
  -Package (Join-Path $Output 'Eremite-Windows-x64.zip') `
  -Sha256 $ExpectedSha256 -InstallParent $InstallParent `
  -Name 'eremite-initial' -ToolTempRoot $ToolsTemp
```

首次打开安装槽位中的 `app/Eremite.exe`，核对站点地址，使用账号密码和邮箱验证码或验证器登录。更新时保持服务绑定一致。修复程序前请先保存未同步资料，并保留原安装包、可信摘要和当前设备的加密副本。
