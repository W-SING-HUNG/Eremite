const headerLimit = 64 * 1024;
const payloadLimit = 512 * 1024 * 1024;
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };

export function toolFrame(metadata, members) {
  const header = Buffer.from(JSON.stringify(metadata));
  const size = members.reduce((total, member) => total + member.byteSize, 0);
  if (header.length < 1 || header.length > headerLimit || !Number.isSafeInteger(size) || size < 1 || size > payloadLimit) {
    fail('native_frame_size_invalid', 413);
  }
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(header.length);
  return {
    byteLength: prefix.length + header.length + size,
    async *bytes(read) {
      yield prefix;
      yield header;
      for (const [index, member] of members.entries()) yield* read(member, index);
    },
  };
}

export async function readToolFrame(message, signal) {
  if (message.headers.get('content-type') !== 'application/octet-stream') fail('native_binary_required', 415);
  const length = message.headers.get('content-length');
  if (!/^[1-9][0-9]{0,8}$/u.test(length ?? '') || Number(length) > payloadLimit + headerLimit + 4)
    fail('native_output_size', 413);
  const reader = message.body?.getReader();
  if (!reader) fail('native_outputs_invalid');
  let remainder = new Uint8Array(), spent = 0, ended = false;
  const close = () => {
    signal?.removeEventListener('abort', close);
    if (!ended) void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', close, { once: true });
  async function piece(maximum) {
    signal?.throwIfAborted();
    while (!remainder.length) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) { ended = true; return null; }
      remainder = chunk.value;
    }
    const take = remainder.subarray(0, maximum);
    remainder = remainder.subarray(take.length);
    spent += take.length;
    if (spent > Number(length)) fail('native_output_size', 413);
    return take;
  }
  async function exact(size) {
    const bytes = Buffer.alloc(size);
    let filled = 0;
    while (filled < size) {
      const chunk = await piece(size - filled);
      if (!chunk) fail('native_frame_truncated');
      bytes.set(chunk, filled);
      filled += chunk.length;
    }
    return bytes;
  }
  let timer;
  try {
    const header = await Promise.race([
      (async () => {
        const size = (await exact(4)).readUInt32BE();
        if (!size || size > headerLimit) fail('native_frame_invalid');
        try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await exact(size))); }
        catch (error) { if (error.code) throw error; fail('native_frame_invalid'); }
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('native_frame_timeout'), { code: 'native_frame_timeout', status: 408 })), 10000);
      }),
    ]);
    return {
      header, close,
      assertLength(total) { if (spent + total !== Number(length)) fail('native_frame_size_mismatch'); },
      async *member(size, final) {
        while (size) {
          const bytes = await piece(size);
          if (!bytes) fail('native_frame_truncated');
          size -= bytes.length;
          yield bytes;
        }
        if (final && await piece(1)) fail('native_frame_excess');
      },
    };
  } catch (error) { close(); throw error; }
  finally { clearTimeout(timer); }
}
