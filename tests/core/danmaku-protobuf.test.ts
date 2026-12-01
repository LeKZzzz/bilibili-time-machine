import { describe, expect, it } from 'vitest';
import { filterDanmakuSegment } from '../../src/core/danmaku-protobuf';

describe('protobuf danmaku segments', () => {
  it('copies retained records and segment metadata without re-encoding', () => {
    const prefix = [16, 1];
    // 含 64 位 ID、未知字段和边界时间，记录的顺序与原始字节必须保留。
    const older = [10, 15, 8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1, 64, 1, 96, 22];
    const exact = [10, 2, 64, 2];
    const later = [10, 2, 64, 3];
    const missing = [10, 2, 16, 9];
    const metadata = [42, 3, 8, 128, 1];
    const result = filterDanmakuSegment(Uint8Array.from([...prefix, ...older, ...exact, ...metadata, ...later, ...missing]).buffer, 2);

    expect(result).toMatchObject({ ok: true, total: 4, hidden: 3 });
    expect(new Uint8Array(result.body)).toEqual(Uint8Array.from([...prefix, ...older, ...metadata]));
  });

  it('preserves empty and fully retained segments as-is', () => {
    const original = Uint8Array.of(10, 2, 64, 1).buffer;
    const empty = new ArrayBuffer(0);
    expect(filterDanmakuSegment(original, 2).body).toBe(original);
    expect(filterDanmakuSegment(empty, 2)).toEqual({ ok: true, body: empty, total: 0, hidden: 0 });
  });

  it.each([[10, 10, 64, 1], [10, 2, 64, 128], [10, 2, 64, 1, 5]])('discards a malformed segment %j', (...bytes) => {
    const result = filterDanmakuSegment(Uint8Array.from(bytes).buffer, 2);
    expect(result.ok).toBe(false);
    expect(result.body.byteLength).toBe(0);
  });
});
