[Eremite](../README.md) / 自托管

# 连接自己的服务

Windows 和网页使用同一个 HTTPS 站点。部署时将应用程序、数据集、凭据和备份分别放在独立位置。服务端环境模板位于 [cloud/deploy](../cloud/deploy)。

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
| 文件处理 | `EREMITE_CLOUD_NATIVE_TOOLS_FILE` 指向受保护的执行器配置。另见[文件工具](tools.md)。 |
| 备份 | [快照与恢复命令](../scripts/cloud-backup.mjs)与[恢复演练定时器](../cloud/deploy/eremite-cloud-restore-exercise.timer) |

## Windows 客户端

在 Windows x64 上从同一份源码构建。将 `$ServiceOrigin` 设为实际服务的 HTTPS 源地址，将 `$Output` 设为源码目录之外尚未创建的绝对路径。

```powershell
npm.cmd run build:windows -- --output $Output --service-origin $ServiceOrigin
```

在空安装目录中使用发行方提供的可信 SHA-256 值校验压缩包。`$ToolsTemp` 指向已创建的短路径临时目录。

```powershell
& (Join-Path $Output 'Install-Eremite.ps1') -Account `
  -Package (Join-Path $Output 'Eremite-Windows-x64.zip') `
  -Sha256 $ExpectedSha256 -InstallParent $InstallParent `
  -Name 'eremite-initial' -ToolTempRoot $ToolsTemp
```

首次打开安装槽位中的 `app/Eremite.exe`，核对站点地址，使用账号密码和邮箱验证码或验证器登录。更新时保持服务绑定一致。修复程序前请先保存未同步资料，并保留原安装包、可信摘要和当前设备的加密副本。
