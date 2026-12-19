import * as rules from './image-metadata-rules.mjs';
export type ImageDimensions={width:number;height:number};
export type ImageDimensionLimits=Readonly<{maximumDimension:number;maximumPixels:number}>;
export function readImageDimensions(bytes:Uint8Array,mimeType:string):ImageDimensions|null{return rules.readImageDimensions(bytes,mimeType) as ImageDimensions|null;}
export function exceedsImageDimensionLimits(dimensions:ImageDimensions,limits:ImageDimensionLimits){return rules.exceedsImageDimensionLimits(dimensions,limits);}
