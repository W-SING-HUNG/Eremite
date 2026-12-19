# Document samples

The PDF and DOCX files contain the same two-page example in Chinese and English. It includes headings, a numbered list, a table and a page break.

`tests/generate-document-samples.mjs` creates the example with LibreOffice. The parser tests compare sizes and SHA-256 values against [the manifest](manifest.json) before reading either document.

Encoding and boundary cases are constructed in memory by `tests/document-fixtures.mjs`.
