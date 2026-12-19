import type {ViewerKind} from './contracts';
import * as rules from './format-rules.mjs';
export type DetectedViewerFormat={kind:ViewerKind;mimeType:string;formatMismatch:boolean};
export function detectViewerFormat(name:string,mime:string,bytes:Uint8Array,docx?:'docx'|'zip'|'corrupted'):DetectedViewerFormat {return rules.detectViewerFormat(name,mime,bytes,docx) as DetectedViewerFormat;}
export function isZipSignature(bytes:Uint8Array){return rules.isZipSignature(bytes);}
export function claimsDocx(name:string,mime:string){return rules.claimsDocx(name,mime);}
