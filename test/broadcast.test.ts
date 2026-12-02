import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendSaplingOpCapped, TransactionTooLargeError } from '../src/core/broadcast.js';

type Args = Parameters<typeof sendSaplingOpCapped>;

/** Send with this estimate (or error), and return what was sent. */
async function sendWith(estimate: object | Error): Promise<unknown> {
  const client = {
    estimate: {
      contractCall: async () => {
        if (estimate instanceof Error) throw estimate;
        return estimate;
      },
    },
  };
  const send = vi.fn(async () => ({ hash: 'op' }));
  await sendSaplingOpCapped(client as unknown as Args[0], { send } as unknown as Args[1], 'test');
  expect(send).toHaveBeenCalledTimes(1);
  return (send.mock.calls as unknown[][])[0]![0];
}
const errorWith = (id: string): Error => Object.assign(new Error('x'), { errors: [{ id: `proto.026-PtUSHuai.${id}` }] });

describe('sendSaplingOpCapped', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('leaves room for the call to need more than its estimate, and pays for the extra gas', async () => {
    const estimate = { consumedMilligas: '30100000', gasLimit: 30_100, storageLimit: 327, suggestedFeeMutez: 4700 };
    expect(await sendWith(estimate)).toEqual({ gasLimit: 35_100, storageLimit: 1427, fee: 5200 });
  });

  it('never goes over the most gas an operation can have, even for one that only just fits', async () => {
    const estimate = { consumedMilligas: '1040050000', gasLimit: 1_040_050, storageLimit: 0, suggestedFeeMutez: 1 };
    expect(await sendWith(estimate)).toMatchObject({ gasLimit: 1_040_000 });
  });

  it('explains when a transaction can’t fit, and passes other errors on', async () => {
    await expect(sendWith(errorWith('gas_exhausted.operation'))).rejects.toThrow(TransactionTooLargeError);
    for (const id of ['gas_exhausted.block', 'michelson_v1.script_rejected']) {
      const error = errorWith(id);
      await expect(sendWith(error)).rejects.toBe(error);
    }
  });
});
