# Third-party components

Eremite is distributed under the [Apache License 2.0](LICENSE). Each dependency retains its own license and copyright notices. See [NOTICE](NOTICE) for the project attribution.

## Source distribution

| Component | Distribution | Attribution |
| --- | --- | --- |
| File Converter Core 1.1.3 | [Runtime archive](vendor/file-converter/file-converter-core-1.1.3.tgz) | Apache-2.0. LICENSE, NOTICE and third-party notices are included in the archive. [Project](https://github.com/W-SING-HUNG/Eremite-File-Converter-Core) |
| PDF Tools Core 1.0.0-rc5.1 | [Runtime archive](vendor/pdf-tools/pdf-tools-core-1.0.0-rc5.1.tgz) | [Apache-2.0 source](https://github.com/W-SING-HUNG/Eremite-PDF-Tools-Core/tree/d0647de8bb2448013295b32f27a42e20892e4802) adapted for Eremite. [Changes and reproduction](docs/pdf-core.md) · [Attribution](vendor/pdf-tools/recipe/NOTICE) · [Dependencies](vendor/pdf-tools/recipe/THIRD-PARTY-NOTICES) |
| Inter, Noto Sans SC | Web font subsets and Eremite display lettering | [Inter OFL 1.1](cloud/web/fonts/OFL-inter.txt) · [Noto Sans SC OFL 1.1](cloud/web/fonts/OFL-noto-sans-sc.txt) |
| Lucide React and browser UI dependencies | Bundled interface components | [Workspace](cloud/web/vendor/local-actions-LICENSE.txt) · [Ask Eremite](cloud/web/vendor/LICENSE.workspace-ask.txt) |
| Motion | Browser animation | [MIT](cloud/web/vendor/product-motion-LICENSE.txt) |
| QR Code Generator | Browser authenticator setup | [MIT](cloud/web/vendor/qrcode-generator-LICENSE.txt) |
| PDF.js | Browser modules prepared from pdfjs-dist 6.2.108 | [Apache-2.0](cloud/web/vendor/pdf-LICENSE.txt) · [Asset digests](cloud/web/vendor/pdf-assets.json) |

[Server and browser notices](cloud/THIRD-PARTY-NOTICES.md) include additional license texts. The [root lockfile](package-lock.json) and [server lockfile](cloud/package-lock.json) identify the packages used by each build.

## External applications

| Application | Purpose | License reference |
| --- | --- | --- |
| Node.js | Runtime | [Node.js licenses](https://github.com/nodejs/node/blob/main/LICENSE) |
| qpdf 12.4.3 | PDF page operations | [qpdf](https://github.com/qpdf/qpdf/blob/v12.4.3/LICENSE.txt) |
| Pandoc | Markdown, HTML and Word conversion | [Pandoc](https://github.com/jgm/pandoc/blob/main/COPYRIGHT) |
| LibreOffice | Office document rendering | [LibreOffice](https://www.libreoffice.org/about-us/licenses/) |

The source archive uses these applications from the installation environment. Binary distributions should include the applicable notices for the components they ship.
