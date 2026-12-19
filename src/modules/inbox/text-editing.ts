import * as rules from './text-editing-rules.mjs';
export const maximumEditableTextBytes=rules.maximumEditableTextBytes;
export type EditableTextEncoding='utf-8'|'utf-16le'|'utf-16be'|'gb18030';
export type TextBom='none'|'utf8'|'utf16le'|'utf16be';
export type TextNewline='lf'|'crlf'|'cr'|'mixed';
export type DecodedEditableText={text:string;encoding:EditableTextEncoding;bom:TextBom;newline:TextNewline;dominantNewline:Exclude<TextNewline,'mixed'>;trailingNewline:boolean;mixedNewlines:boolean};
type EditingCode='unsupported_encoding'|'unrepresentable_text'|'too_large'|'not_editable';
export type TextEditingError=Error&{readonly code:EditingCode};
export const TextEditingError:{new(code:EditingCode):TextEditingError}=rules.TextEditingError;
export function decodeEditableText(input:Uint8Array):DecodedEditableText{return rules.decodeEditableText(input) as DecodedEditableText;}
export function encodeEditedText(text:string,base:DecodedEditableText,convertToUtf8:boolean){return rules.encodeEditedText(text,base,convertToUtf8) as {bytes:Buffer;metadata:{encoding:EditableTextEncoding;bom:TextBom;newline:TextNewline;trailingNewline:boolean}};}
