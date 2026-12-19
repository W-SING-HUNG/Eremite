[Eremite](../README.md) / 系统设计

# 同一份资料如何跨设备流转

浏览器、手机和 Windows 共享 React 工作区。用户打开一份文件时，界面持有资料标识和文件版本。查看历史、离线保留和工具输入都指向具体的版本。

```mermaid
flowchart TB
  UI["React 工作区"]
  UI --> Web["浏览器与手机 · IndexedDB"]
  UI --> Win["Windows · SQLite 与 DPAPI"]
  Web <-->|"增量同步"| Service["账号与工作区服务"]
  Win <-->|"增量同步"| Service
  Service --> Index["SQLite · 元数据与索引"]
  Service --> Store["文件存储 · 原件与版本"]
  Service --> Tools["文件处理执行器"]
  Tools --> Store
  Service --> AI["按请求调用的模型服务"]
```

## 一次文件更新

1. **保存**。原件独立存放，上传时计算 SHA-256。资料记录、逻辑文件与不可变版本各自维护标识。
2. **阅读**。预览器只读取已选版本。离线保留的原件与预览描述绑定到同一版本。
3. **处理**。用户选定来源和输出位置，确认后才启动转换。通过校验的结果写回工作区。
4. **同步**。本机记录待提交操作。服务器回执用于识别重试，版本不一致时展示冲突。
5. **恢复**。历史版本恢复会产生新版本，便于继续追踪。

## 源码导航

| 主题 | 入口 |
| --- | --- |
| 工作区与导航 | [应用入口](../cloud/web/unified-app.mjs) · [共享组件](../src/app/_components) |
| 账号与设备 | [身份服务](../cloud/identity) · [浏览器加密副本](../cloud/web/unified-vault.mjs) |
| 同步与离线 | [同步协议](../cloud/sync) · [未同步资料恢复](../cloud/web/unified-recovery.mjs) |
| 资料与行动 | [业务模块](../src/modules) · [工作区服务](../cloud/modules) |
| AI 与工具 | [对话服务](../cloud/ai) · [工具目录](../src/modules/automations/tools) |
| 数据结构 | [工作区迁移](../cloud/migrations) · [本机迁移](../db/migrations) |
