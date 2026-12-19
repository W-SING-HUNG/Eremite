export const layoutDocx = [
  ['[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
  ['_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
  ['word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:outlineLvl w:val="1"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Field notes</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Sample column</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden note</w:t></w:r></w:p></w:body></w:document>'],
  ['word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="hiddenImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.test/unused.png" TargetMode="External"/></Relationships>'],
];

const drawing = id => `<w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${id}"/></w:drawing></w:r>`;
export const embeddedDocx = layoutDocx.map(([name, xml]) => [name, name === 'word/document.xml'
  ? xml.replace('</w:body>', `<w:p>${drawing('embedded')}${drawing('hiddenImage')}</w:p></w:body>`)
  : name === 'word/_rels/document.xml.rels'
    ? xml.replace('</Relationships>', '<Relationship Id="embedded" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/picture.png"/></Relationships>') : xml]);
embeddedDocx.push(['word/media/picture.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgS8AAAAASUVORK5CYII=', 'base64')]);

const drawingFrame = (id, width) => `<w:r><w:drawing><wp:inline><wp:extent cx="${width}" cy="${width}"/><wp:docPr id="1" name="Sample" descr="Synthetic sheet diagram"/><a:blip r:embed="${id}"/></wp:inline></w:drawing></w:r>`;
const staticObject = '<w:object><v:shape><v:imagedata r:id="embedded"/></v:shape><o:OLEObject Type="Embed" r:id="spreadsheet"/></w:object>';
const paragraph = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
export const officeLayoutDocx = embeddedDocx.map(([name, input]) => {
  if (name === 'word/document.xml') return [name, input.replace('<w:body>', `<w:body xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:unknown="urn:example:test">
 <w:p><w:pPr><w:spacing w:before="120" w:after="240"/></w:pPr><w:r><w:t>Layout witness</w:t><w:br w:type="page"/></w:r>
 <mc:AlternateContent><mc:Choice Requires="unknown">${drawingFrame('hiddenImage', 762000)}</mc:Choice>
 <mc:Fallback>${drawingFrame('embedded', 762000)}</mc:Fallback></mc:AlternateContent>
 <w:r>${staticObject}<w:object><o:OLEObject Type="Embed" r:id="spreadsheet"/></w:object></w:r></w:p>
 <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr>${paragraph('Merged witness')}</w:tc><w:tc>${paragraph('First row')}</w:tc></w:tr>
 <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>${paragraph('Second row')}</w:tc></w:tr>
 <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr>${paragraph('Keep malformed continuation')}</w:tc><w:tc>${paragraph('Third row')}</w:tc></w:tr></w:tbl>`).replace('</w:body>',
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:left="1440" w:right="1080"/></w:sectPr></w:body>')];
  if (name === 'word/_rels/document.xml.rels') return [name, input.replace('</Relationships>', '<Relationship Id="spreadsheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="embeddings/synthetic.bin"/></Relationships>')];
  return [name, input];
});
officeLayoutDocx.push(['word/embeddings/synthetic.bin', Buffer.from('Embedded package content must never appear in Viewer.')]);
