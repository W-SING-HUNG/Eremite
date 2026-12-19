import {parseByteRange as parse,contentDisposition as disposition} from './http-rules.mjs';
export type ByteRange = {start:number;end:number};
export function parseByteRange(value:string|null,size:number):ByteRange|null|'invalid'|'multiple' {return parse(value,size) as ByteRange|null|'invalid'|'multiple';}
export function contentDisposition(kind:'inline'|'attachment',filename:string){return disposition(kind,filename);}
