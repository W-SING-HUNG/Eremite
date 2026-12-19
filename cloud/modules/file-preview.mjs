import {inflateRawSync} from 'node:zlib';
import {detectViewerFormat,claimsDocx} from '../../src/modules/viewer/format-rules.mjs';
import {readImageDimensions,exceedsImageDimensionLimits} from '../../src/platform/files/image-metadata-rules.mjs';
import {inspectZipDirectory,parseZipCentralDirectory,isUnsafeArchivePath} from '../../src/platform/files/zip-inspection-rules.mjs';
import {hasDocxMainDocument} from '../../src/platform/files/docx-metadata-rules.mjs';
import {decodeDocumentXml, readDocxLayout} from '../../src/platform/files/document-docx.mjs';
import {decodeEditableText,maximumEditableTextBytes} from '../../src/modules/inbox/text-editing-rules.mjs';

export const cloudPreviewLimits=Object.freeze({image:20*1024*1024,pdf:20*1024*1024,text:maximumEditableTextBytes,markdown:maximumEditableTextBytes,docx:50*1024*1024,archive:100*1024*1024,video:512*1024*1024,centralDirectory:4*1024*1024,archiveEntries:5000,archiveNameCharacters:1024*1024,docxMainXml:2*1024*1024,docxMetadata:1024*1024});
const fail=code=>{throw Object.assign(new Error(code),{code,status:422});};
const arrayBuffer=bytes=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
async function readAt(handle,size,position){if(!Number.isSafeInteger(size)||size<0||!Number.isSafeInteger(position)||position<0)fail('file_corrupted');const bytes=Buffer.alloc(size);let offset=0;while(offset<size){const read=await handle.read(bytes,offset,size-offset,position+offset);if(!read.bytesRead)fail('file_corrupted');offset+=read.bytesRead;}return bytes;}

/** Inspect directory records only. Entry names are labels, never filesystem inputs. */
export async function inspectArchiveDirectory(handle,size){
  const tailSize=Math.min(65557,size),tail=await readAt(handle,tailSize,size-tailSize);
  const directory=inspectZipDirectory(arrayBuffer(tail));
  if(!directory||directory.isMultiDisk||directory.isZip64||directory.centralDirectoryOffset+directory.centralDirectorySize>size-tailSize+tail.length)fail('file_corrupted');
  if(directory.entryCount>cloudPreviewLimits.archiveEntries||directory.centralDirectorySize>cloudPreviewLimits.centralDirectory)fail('file_preview_too_large');
  const bytes=await readAt(handle,directory.centralDirectorySize,directory.centralDirectoryOffset);
  const entries=parseZipCentralDirectory(arrayBuffer(bytes),directory.entryCount);
  if(!entries)fail('file_corrupted');
  let totalNames=0,offset=0;
  const details=[];
  for(let index=0;index<entries.length;index++){
    const entry=entries[index];totalNames+=entry.name.length;
    if(entry.name.length>2048||totalNames>cloudPreviewLimits.archiveNameCharacters)fail('file_preview_too_large');
    const flags=bytes.readUInt16LE(offset+8),method=bytes.readUInt16LE(offset+10),crc=bytes.readUInt32LE(offset+16),nameLength=bytes.readUInt16LE(offset+28),extraLength=bytes.readUInt16LE(offset+30),commentLength=bytes.readUInt16LE(offset+32),disk=bytes.readUInt16LE(offset+34),localOffset=bytes.readUInt32LE(offset+42);
    if(disk!==0)fail('file_corrupted');
    const rawName=bytes.subarray(offset+46,offset+46+nameLength);
    details.push({...entry,flags,method,crc,localOffset,rawName});offset+=46+nameLength+extraLength+commentLength;
  }
  if(offset!==bytes.length)fail('file_corrupted');
  return{directory,details,entries:entries.map(entry=>({name:entry.name,isDirectory:entry.name.endsWith('/'),compressedSize:entry.compressedSize,uncompressedSize:entry.uncompressedSize,unsafePath:isUnsafeArchivePath(entry.name)}))};
}
const crcTable=Uint32Array.from({length:256},(_,index)=>{let value=index;for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;return value>>>0;});
function crc32(bytes){let value=0xffffffff;for(const byte of bytes)value=crcTable[(value^byte)&255]^(value>>>8);return(value^0xffffffff)>>>0;}
async function readDocxPartBytes(handle,archive,name,maximum,optional=false){
  const expected=Buffer.from(name),matches=archive.details.filter(entry=>entry.rawName.equals(expected));
  if(optional&&matches.length===0)return null;
  if(matches.length!==1)fail('file_corrupted');const entry=matches[0];
  if(entry.flags&1||![0,8].includes(entry.method)||entry.uncompressedSize>maximum||entry.compressedSize>maximum||entry.localOffset+30>archive.directory.centralDirectoryOffset)fail('file_preview_too_large');
  const header=await readAt(handle,30,entry.localOffset);
  if(header.readUInt32LE(0)!==0x04034b50||header.readUInt16LE(6)!==entry.flags||header.readUInt16LE(8)!==entry.method)fail('file_corrupted');
  const nameLength=header.readUInt16LE(26),extraLength=header.readUInt16LE(28),dataOffset=entry.localOffset+30+nameLength+extraLength;
  if(dataOffset+entry.compressedSize>archive.directory.centralDirectoryOffset||!(await readAt(handle,nameLength,entry.localOffset+30)).equals(expected))fail('file_corrupted');
  const compressed=await readAt(handle,entry.compressedSize,dataOffset);
  let bytes;try{bytes=entry.method===0?compressed:inflateRawSync(compressed,{maxOutputLength:maximum});}catch{fail('file_corrupted');}
  if(bytes.length!==entry.uncompressedSize||crc32(bytes)!==entry.crc)fail('file_corrupted');
  return bytes;
}
async function readDocxPart(handle,archive,name,maximum){
  try{return decodeDocumentXml(await readDocxPartBytes(handle,archive,name,maximum));}
  catch(error){if(error.status===422)throw error;fail('file_corrupted');}
}
function xmlText(value){let result='',position=0;while(position<value.length){const amp=value.indexOf('&',position);if(amp<0){result+=value.slice(position);break;}result+=value.slice(position,amp);const end=value.indexOf(';',amp+1);if(end<0||end-amp>32)fail('file_corrupted');const entity=value.slice(amp+1,end),named={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};if(Object.hasOwn(named,entity))result+=named[entity];else{let point;if(/^#x[0-9a-f]+$/iu.test(entity))point=Number.parseInt(entity.slice(2),16);else if(/^#[0-9]+$/u.test(entity))point=Number(entity.slice(1));else fail('file_corrupted');if(!Number.isSafeInteger(point)||point<1||point>0x10ffff||(point>=0xd800&&point<=0xdfff))fail('file_corrupted');result+=String.fromCodePoint(point);}position=end+1;}return result;}
/** A bounded plain-text OOXML view; no HTML, relationships, media or actions execute. */
export function docxPlainText(xml){
  let position=0,inText=false,result='';
  while(position<xml.length){const start=xml.indexOf('<',position);if(start<0){if(inText)result+=xmlText(xml.slice(position));break;}if(inText)result+=xmlText(xml.slice(position,start));
    if(xml.startsWith('<!--',start)){const end=xml.indexOf('-->',start+4);if(end<0)fail('file_corrupted');position=end+3;continue;}
    if(xml.startsWith('<![CDATA[',start)){const end=xml.indexOf(']]>',start+9);if(end<0)fail('file_corrupted');if(inText)result+=xml.slice(start+9,end);position=end+3;continue;}
    const end=xml.indexOf('>',start+1);if(end<0)fail('file_corrupted');const tag=xml.slice(start+1,end),closing=tag.startsWith('/'),name=tag.replace(/^\//u,'').split(/[\s/]/u,1)[0].split(':').at(-1);
    if(name==='t')inText=!closing&&!tag.endsWith('/');else if(name==='tab'&&!closing)result+='\t';else if(name==='br'&&!closing||name==='p'&&closing)result+='\n';
    if(result.length>maximumEditableTextBytes)fail('file_preview_too_large');position=end+1;
  }
  return result;
}
export async function inspectFilePreview(files,input){
  const opened=await files.openRead(input),{descriptor,handle}=opened;
  try{
    const sample=await readAt(handle,Math.min(1024*1024,descriptor.byteSize),0);
    let archive,docx;
    if(claimsDocx(descriptor.fileName,descriptor.mimeType)&&sample[0]===0x50&&sample[1]===0x4b){
      if(descriptor.byteSize>cloudPreviewLimits.docx)return{...descriptor,kind:'docx',availability:'too_large'};
      archive=await inspectArchiveDirectory(handle,descriptor.byteSize);
      const required=['[Content_Types].xml','_rels/.rels','word/document.xml'];
      if(required.every(name=>archive.details.some(entry=>entry.rawName.equals(Buffer.from(name))))){const types=await readDocxPart(handle,archive,required[0],cloudPreviewLimits.docxMetadata),relationships=await readDocxPart(handle,archive,required[1],cloudPreviewLimits.docxMetadata);docx=hasDocxMainDocument(types,relationships)?'docx':'zip';}else docx='zip';
    }
    let detected=detectViewerFormat(descriptor.fileName,descriptor.mimeType,sample,docx);
    const utf16=sample[0]===0xff&&sample[1]===0xfe||sample[0]===0xfe&&sample[1]===0xff;
    if(detected.kind==='unsupported'&&utf16&&/\.(?:txt|md|markdown)$/iu.test(descriptor.fileName))detected={kind:/\.(?:md|markdown)$/iu.test(descriptor.fileName)?'markdown':'text',mimeType:'text/plain',formatMismatch:false};
    const result={...descriptor,kind:detected.kind,detectedMimeType:detected.mimeType,formatMismatch:detected.formatMismatch,availability:'ready'};
    if(detected.kind==='unsupported')return{...result,availability:'unsupported'};
    if(descriptor.byteSize>cloudPreviewLimits[detected.kind])return{...result,availability:'too_large'};
    if(detected.kind==='image'){const dimensions=readImageDimensions(sample,detected.mimeType);if(!dimensions)return{...result,availability:'corrupted'};if(exceedsImageDimensionLimits(dimensions,{maximumDimension:8192,maximumPixels:16000000}))return{...result,availability:'too_large'};return{...result,dimensions};}
    if(detected.kind==='text'||detected.kind==='markdown'){const decoded=decodeEditableText(await readAt(handle,descriptor.byteSize,0));return{...result,previewText:decoded.text,encoding:decoded.encoding,previewMode:detected.kind==='markdown'?'safe-source':'text'};}
    if(detected.kind==='archive'){archive??=await inspectArchiveDirectory(handle,descriptor.byteSize);return{...result,entries:archive.entries,previewMode:'directory-only'};}
    if(detected.kind==='docx'){
      const main=await readDocxPartBytes(handle,archive,'word/document.xml',cloudPreviewLimits.docxMainXml);
      let document;
      try { document=decodeDocumentXml(main); } catch { fail('file_corrupted'); }
      const previewText=docxPlainText(document);
      let layout;
      try {
        layout=await readDocxLayout((name,limit,optional)=>name==='word/document.xml'?main:
          readDocxPartBytes(handle,archive,name,Math.min(limit,cloudPreviewLimits.docxMetadata),optional));
      } catch(error) {
        if(!['corrupted','unsupported_encoding','unsupported_format','resource_limit','file_corrupted','file_preview_too_large'].includes(error.code??error.message))throw error;
      }
      if(layout?.length&&Buffer.byteLength(JSON.stringify(layout))<=256*1024)return{...result,docxLayout:layout,previewMode:'structured-document'};
      return{...result,previewText,previewMode:'plain-text-no-embedded-resources'};
    }
    return result;
  }catch(error){if(['file_preview_too_large','too_large'].includes(error.code))return{...descriptor,kind:'unsupported',availability:'too_large'};if(['file_corrupted','unsupported_encoding'].includes(error.code))return{...descriptor,kind:'unsupported',availability:'corrupted'};throw error;}
  finally{if(typeof opened.release==='function')await opened.release();else await handle.close();}
}
