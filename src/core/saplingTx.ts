/** One spend: cv, nullifier and rk (32 bytes each), proof (192), signature (64). */
const SPEND_BYTES = 352;
/** The start of one output: commitment (32 bytes), proof (192), cv (32), epk (32). */
const OUTPUT_START_BYTES = 288;
/** The end of one output, after its payload: nonce (24 bytes), outgoing payload (80), nonce (24). */
const OUTPUT_END_BYTES = 128;

/** What a set records when a Sapling transaction applies. Anyone can read these. */
export interface SaplingRecords {
  /** One for each note it spends. A set accepts each nullifier only once. */
  nullifiers: string[];
  /** One for each output it creates. These can repeat. */
  commitments: string[];
}

/**
 * Read a hex Sapling transaction. Returns undefined if it can't be read as one.
 * Layout: size of the spends (4 bytes), spends, size of the outputs (4 bytes), outputs, ...
 */
export function readSaplingTx(txHex: string): SaplingRecords | undefined {
  const tx = Buffer.from(txHex, 'hex');
  if (tx.length * 2 !== txHex.length) return undefined; // not hex
  const hash = (at: number): string => tx.subarray(at, at + 32).toString('hex');
  const nullifiers: string[] = [];
  const commitments: string[] = [];
  try {
    let at = 4;
    const spendsEnd = at + tx.readUInt32BE(0);
    const outputsEnd = spendsEnd + 4 + tx.readUInt32BE(spendsEnd); // throws if that's past the end
    if (outputsEnd > tx.length) return undefined;

    for (; at < spendsEnd; at += SPEND_BYTES) nullifiers.push(hash(at + 32));
    if (at !== spendsEnd) return undefined;

    for (at += 4; at < outputsEnd; ) {
      commitments.push(hash(at));
      at += OUTPUT_START_BYTES;
      at += 4 + tx.readUInt32BE(at) + OUTPUT_END_BYTES;
    }
    return at === outputsEnd ? { nullifiers, commitments } : undefined;
  } catch {
    return undefined;
  }
}
