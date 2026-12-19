import * as rules from './zip-inspection-rules.mjs';
export type ZipDirectoryInfo={entryCount:number;isMultiDisk:boolean;isZip64:boolean;centralDirectoryOffset:number;centralDirectorySize:number};
export type ZipCentralDirectoryEntry={name:string;compressedSize:number;uncompressedSize:number};
export function inspectZipDirectory(bytes:ArrayBuffer):ZipDirectoryInfo|null{return rules.inspectZipDirectory(bytes);}
export function parseZipCentralDirectory(bytes:ArrayBuffer,expectedEntryCount:number):ZipCentralDirectoryEntry[]|null{return rules.parseZipCentralDirectory(bytes,expectedEntryCount);}
export function isUnsafeArchivePath(name:string){return rules.isUnsafeArchivePath(name);}
