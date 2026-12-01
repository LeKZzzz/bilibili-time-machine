import { getCutoffSeconds, parseValidatedUnixSeconds } from './time';

interface SegmentResult {
  ok: boolean;
  body: ArrayBuffer;
  total: number;
  hidden: number;
}

class ProtobufReader {
  constructor(private readonly bytes: Uint8Array, public offset: number, readonly end: number) {}

  varint(): number {
    let value = 0;
    let multiplier = 1;
    for (let index = 0; index < 10 && this.offset < this.end; index += 1) {
      const byte = this.bytes[this.offset++];
      if (index === 9 && byte > 1) break;
      value += (byte & 0x7f) * multiplier;
      if (byte < 0x80) return value;
      multiplier *= 128;
    }
    throw new Error('Invalid protobuf varint');
  }

  skip(size: number): void {
    if (!Number.isSafeInteger(size) || size > this.end - this.offset) throw new Error('Invalid protobuf field size');
    this.offset += size;
  }

  tag(): number {
    const tag = this.varint();
    if (tag < 8 || tag > 0xffffffff) throw new Error('Invalid protobuf tag');
    return tag;
  }

  skipField(tag: number): void {
    switch (tag & 7) {
      case 0: this.varint(); break;
      case 1: this.skip(8); break;
      case 2: this.skip(this.varint()); break;
      case 5: this.skip(4); break;
      default: throw new Error('Unsupported protobuf wire type');
    }
  }
}

/** 只读 DmSegMobileReply.elems 和 DanmakuElem.ctime，原样保留通过筛选的字段及其顺序。 */
export function filterDanmakuSegment(body: ArrayBuffer, cutoff: string | number | null): SegmentResult {
  const cutoffSeconds = getCutoffSeconds(cutoff);
  const bytes = new Uint8Array(body);
  const segment = new ProtobufReader(bytes, 0, bytes.length);
  const ranges: Uint8Array[] = [];
  let total = 0;
  let hidden = 0;
  let keptStart = 0;
  let keptLength = 0;
  try {
    while (segment.offset < segment.end) {
      const start = segment.offset;
      const tag = segment.tag();
      if (tag !== 10) { // elems，字段 1，长度分隔
        if (tag >>> 3 === 1) throw new Error('Invalid danmaku field');
        segment.skipField(tag);
        continue;
      }
      const size = segment.varint();
      const elemStart = segment.offset;
      segment.skip(size);
      const elem = new ProtobufReader(bytes, elemStart, segment.offset);
      let ctime: number | null = null;
      while (elem.offset < elem.end) {
        const elemTag = elem.tag();
        if (elemTag === 64) ctime = elem.varint(); // ctime，字段 8，Unix 秒
        else elem.skipField(elemTag);
      }
      total += 1;
      const timestamp = parseValidatedUnixSeconds(ctime);
      if (timestamp !== null && cutoffSeconds !== null && timestamp < cutoffSeconds) continue;
      hidden += 1;
      const kept = bytes.subarray(keptStart, start);
      ranges.push(kept);
      keptLength += kept.length;
      keptStart = segment.offset;
    }
  } catch {
    return { ok: false, body: new ArrayBuffer(0), total, hidden: total };
  }
  if (!hidden) return { ok: true, body, total, hidden };
  ranges.push(bytes.subarray(keptStart));
  const output = new Uint8Array(keptLength + bytes.length - keptStart);
  let offset = 0;
  for (const range of ranges) {
    output.set(range, offset);
    offset += range.length;
  }
  return { ok: true, body: output.buffer, total, hidden };
}
