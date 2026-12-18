// Keep binary executor traffic and large JSON-RPC history pages within the
// existing tunnel frame limit. Both transports preserve message ordering.
export type Lane = 'rpc' | 'executor';
type Packet = { lane: Lane; data: string; more: boolean; binary: boolean };
const chunkSize = 128 * 1024;
export function packets(lane: Lane, bytes: Buffer, binary = false) {
  const data = bytes.toString('base64');
  const parts: Packet[] = [];
  for (let i = 0; i <= data.length; i += chunkSize) {
    const more = i + chunkSize < data.length;
    parts.push({ lane, data: data.slice(i, i + chunkSize), more, binary });
    if (!more) break;
  }
  return parts;
}

export function receiver(deliver: (lane: Lane, data: Buffer, binary: boolean) => void) {
  const pending = { rpc: '', executor: '' };
  return ({ lane, data, more, binary }: Packet) => {
    if (lane !== 'rpc' && lane !== 'executor') throw Error('Invalid Codex channel');
    pending[lane] += data;
    if (pending[lane].length > 64 * 1024 * 1024) throw Error('Codex message too large');
    if (more) return;
    const bytes = Buffer.from(pending[lane], 'base64');
    pending[lane] = '';
    deliver(lane, bytes, binary);
  };
}
