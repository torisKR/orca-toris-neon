/**
 * The top-level text values of an Apple property list (an IPA's Info.plist), binary or XML. Only what a
 * build identity needs: nested values and other types are left out, and nothing is run.
 */
const refuse = (message) => Object.assign(new Error(message), { code: 'invalid_release_file' });
const MAX_OBJECTS = 100_000;

function binary(buf) {
  const trailer = buf.subarray(buf.length - 32), offsetSize = trailer[6], refSize = trailer[7];
  const [count, top, table] = [8, 16, 24].map((at) => Number(trailer.readBigUInt64BE(at)));
  if (!offsetSize || offsetSize > 6 || !refSize || refSize > 6 || count > MAX_OBJECTS || top >= count || table + count * offsetSize > buf.length) throw refuse('Info.plist가 손상됐습니다.');
  /** An object's type, its length (extended lengths follow as an integer) and where its content starts. */
  const object = (ref) => {
    if (ref >= count) throw refuse('Info.plist가 손상됐습니다.');
    const at = buf.readUIntBE(table + ref * offsetSize, offsetSize), type = buf[at] >> 4, low = buf[at] & 15;
    if (low !== 15) return { type, length: low, at: at + 1 };
    const bytes = 1 << (buf[at + 1] & 15);
    if (bytes > 4) throw refuse('Info.plist가 손상됐습니다.');
    return { type, length: buf.readUIntBE(at + 2, bytes), at: at + 2 + bytes };
  };
  const string = (ref) => {
    const { type, length, at } = object(ref);
    if (type === 5) return buf.toString('latin1', at, at + length);
    if (type === 6) return Buffer.from(buf.subarray(at, at + length * 2)).swap16().toString('utf16le');
    return null;
  };
  const dict = object(top);
  if (dict.type !== 13) throw refuse('Info.plist의 최상위가 사전이 아닙니다.');
  const ref = (index) => buf.readUIntBE(dict.at + index * refSize, refSize);
  return Object.fromEntries(Array.from({ length: dict.length }, (_, index) => [string(ref(index)), string(ref(dict.length + index))]).filter(([key, value]) => key !== null && value !== null));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// shortcut: reads every <key>/<string> pair whatever its depth, first one wins; parse properly if a nested key ever shadows one we need.
const xml = (text) => Object.fromEntries([...text.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].reverse()
  .map(([, key, value]) => [key, value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ENTITIES[name])]));

export function plistStrings(buf) {
  if (buf.subarray(0, 8).toString('latin1') !== 'bplist00') {
    const text = buf.toString('utf8');
    if (!text.includes('<plist')) throw refuse('Info.plist 형식을 알 수 없습니다.');
    return xml(text);
  }
  try { return binary(buf); }
  catch (error) { throw error.code === 'invalid_release_file' ? error : refuse('Info.plist가 손상됐습니다.'); } // a read past the end
}
