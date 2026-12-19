[Eremite](../README.md) / [文件工具](tools.md) / PDF 组件

# 重建 PDF 组件

Eremite 使用 [PDF Tools Core](https://github.com/W-SING-HUNG/Eremite-PDF-Tools-Core/tree/d0647de8bb2448013295b32f27a42e20892e4802) 的 Apache-2.0 源码。随应用分发的版本为 `1.0.0-rc5.1`，保留五种页面处理操作和版本 1 的请求协议。

## 适配内容

- [运行时](../vendor/pdf-tools/recipe/runtime.ts) 使用外部 qpdf 12.4.3，调用前核对 Windows x64 可执行文件和配套库的 SHA-256。
- 运行结果标明当前分发版本。
- [依赖清单](../vendor/pdf-tools/recipe/package-lock.json)固定 AJV 8.20.0 和 fast-uri 3.1.9。
- [构建脚本](../vendor/pdf-tools/rebuild.py)按文件名排序并固定归档时间戳。许可证和署名与代码一同打包。

## 核对文件

先安装 Eremite 根目录的锁定依赖。准备 Python 3.12.9，下载并解压[对应版本的 PDF Tools Core 源码](https://github.com/W-SING-HUNG/Eremite-PDF-Tools-Core/archive/d0647de8bb2448013295b32f27a42e20892e4802.zip)，保留源码换行格式。将 `$CoreSource` 设为解压后的源码根目录。

```powershell
python vendor/pdf-tools/rebuild.py $CoreSource
```

脚本比对[上游文件指纹](../vendor/pdf-tools/recipe/inputs.json)，在临时目录编译，最后将生成的 205 个归档条目与随附包逐字节比对。

```text
SHA-256  ebcfc32149a49a39d8d570f9ae8a156eebeb8e458c8b0293ebbd18434ea22282
```

[组件署名](../vendor/pdf-tools/recipe/NOTICE) · [第三方许可](../vendor/pdf-tools/recipe/THIRD-PARTY-NOTICES)
