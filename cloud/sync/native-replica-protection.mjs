import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';

const blockSize = 64 * 1024;
const ivSize = 12;
const tagSize = 16;
const headerSize = 20;
const magic = Buffer.from('ERF1');
const fail = () => { throw Object.assign(new Error('native_replica_integrity'), { code:'native_replica_integrity', status:503 }); };

export function createNativeReplicaProtection(key, purpose) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) fail();
  const secret=createHmac('sha256',key).update('eremite/native-replica/v1\0'+purpose).digest();
  function seal(bytes, scope) {
    const iv=randomBytes(ivSize);
    const cipher=createCipheriv('aes-256-gcm',secret,iv);
    cipher.setAAD(Buffer.from(scope));
    return Buffer.concat([iv,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
  }
  function unseal(sealed, scope) {
    if (sealed.length<ivSize+tagSize) fail();
    try {
      const decipher=createDecipheriv('aes-256-gcm',secret,sealed.subarray(0,ivSize));
      decipher.setAAD(Buffer.from(scope));
      decipher.setAuthTag(sealed.subarray(-tagSize));
      return Buffer.concat([decipher.update(sealed.subarray(ivSize,-tagSize)),decipher.final()]);
    } catch { fail(); }
  }
  function segment(header, length, index) {
    return header.toString('hex')+':'+length+':'+index;
  }
  async function writer(handle, length) {
    // Bound overhead independent of input chunk sizes and authenticate the empty case.
    const header=Buffer.concat([magic,randomBytes(headerSize-magic.length)]);
    const slab=Buffer.alloc(blockSize);let index=0,used=0;
    async function write(bytes) {
      for(let offset=0;offset<bytes.length;) {
        const result=await handle.write(bytes,offset,bytes.length-offset,null);
        if(!result.bytesWritten) fail();
        offset+=result.bytesWritten;
      }
    }
    async function flush() {
      await write(seal(slab.subarray(0,used),segment(header,length,index++)));
      slab.fill(0,0,used);used=0;
    }
    await write(header);
    return {
      async append(bytes) {
        for(let offset=0;offset<bytes.byteLength;) {
          const count=Math.min(blockSize-used,bytes.byteLength-offset);
          slab.set(bytes.subarray(offset,offset+count),used);used+=count;offset+=count;
          if(used===blockSize) await flush();
        }
      },
      async finish() { if(used||!index) await flush(); },
      clear() { slab.fill(0); },
    };
  }
  async function* read(filename, length, { expectedHeader, captureHeader } = {}) {
    if(!Number.isSafeInteger(length)||length<0)fail();
    const count=Math.max(1,Math.ceil(length/blockSize));
    const file=await open(filename,'r');
    try {
      const stat=await file.stat();
      if(!stat.isFile()||stat.nlink!==1||stat.size!==headerSize+length+count*(ivSize+tagSize)) fail();
      async function readExact(size, position) {
        const result=Buffer.alloc(size);
        for(let offset=0;offset<size;) {
          const part=await file.read(result,offset,size-offset,position+offset);
          if(!part.bytesRead) fail();
          offset+=part.bytesRead;
        }
        return result;
      }
      const header=await readExact(headerSize,0);
      if(!header.subarray(0,magic.length).equals(magic)) fail();
      const identity=header.toString('hex');
      if(expectedHeader!==undefined&&identity!==expectedHeader) fail();
      captureHeader?.(identity);
      for(let index=0,offset=headerSize;index<count;index++){
        const size=Math.min(blockSize,length-index*blockSize)+ivSize+tagSize;
        const sealed=await readExact(size,offset);
        yield unseal(sealed,segment(header,length,index));
        offset+=size;
      }
    } finally { await file.close(); }
  }
  return Object.freeze({
    seal,unseal,writer,read,
    filename(hash){return createHmac('sha256',secret).update('filename\0'+hash).digest('hex');},
    destroy(){secret.fill(0);},
  });
}
