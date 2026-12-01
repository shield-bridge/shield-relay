import { describe, expect, it } from 'vitest';
import { readSaplingTx } from '../src/core/saplingTx.js';
import { saplingTx } from './fakeChain.js';

// A real shadownet transaction (opCHZAgNVGqwSB39oYV4oyi1zP29pAY8T7S2eqtkWsePEg3w1ae, level 2620082),
// and the nullifiers and commitments the set added in that block.
const REAL_TX =
  '000002c08abe33ed7757cd915b05c6aea3cbeb02921e61fbdea57fa6fe15e5e00dc9445cf38b5129358db76a0a4ffc553f67' +
  '49f27f6181ad973acffd12908301a3cfcda254da9fc2c556d4a97a2807740c15821e93bf7a2c681dcc745c56893c5dc0a6d8' +
  '84ee4a09967fbb8e41785852d5f9574c6f0aab137b2c554aa206bfeebf1536ade381eda9a6615b45bf59e6c8e33172e8959a' +
  '2f1f0d44cdc8890d633b9bb81c947b493a594659735e17a0f8dd78d849b5ed7bc1ff0a297d52f7d465bdc0e9cdec1144f999' +
  '7200d7298ea6aebe230a08de0278aaaf8b60e28de4ebbec0df714c8cec978e00fbea71228ee45e5731817fe9ae50480040e2' +
  '866b8168b59ed004eb342986814d9945bda4e293151409edcc1bb2977163518138b5530e63aa2621fdd4209f76601a87fe23' +
  '838ee5dbaa28dbcf61fe6411843a076a8f4aebaee9fe3bcd0b759ddc9aad9d644a5d84dbeacb5aa76fac5ef343d02dabd192' +
  '5eabe01198079d7359fcaa7b3e92d1bf1d273a9cfb97b8375ec7c498e67ed2424b541f777453e5fd9497f14bc1872bad4c95' +
  '985a00e010b9a7d2bc5cb2ddc08170c719965f5854da9fc2c556d4a97a2807740c15821e93bf7a2c681dcc745c56893c5dc0' +
  'a6d886c21983c6f6fbbcae914b57641c38597056da3b6ae388348c06e63daaed48a92e4db502a82340f490af6ef5f82ef4fa' +
  'b812fe515ebc4d7b3f1efdb4237a8efb50fec25c99e2d802e8a4acf00a8e7e81328635c95d6ccb4b328e9540197523a50b77' +
  '0b1790eae6ba129975a3b422a7cf7ed70563edb4789ebc95215bf6d687ac93f56ea19c53965c2b59e0e3ae2502048aa1b1fc' +
  'b2426a7c3931b52afcc745d8a1e75479cdbf72b33536da9306edc0458fa6c25d7ae23e3874d04f67f4753c78e45cda9e40ac' +
  '4d39c0fd2575fe5d6bbc2ec4881079596422017e1507cc760b856b82189a266debb677a04f83b13fe2dc3e8f2030360eda3d' +
  '2640f31ae4787203000003e67fb31d99978add5ec9c33216cd5320fcb53388e500fc03ad563401a4af70f701a162e9fc26ce' +
  'e1e4bef4ab2edce78de9c3bcffa350627364e2d5adf5acb03f4dff0827d9802b880563a89fc0021535dbb98664268fd21716' +
  'e8eb66e473b0d8af4a01bf28365fe1172e983d7042dce01756e7bc9ca33b52f96a12528a2fb5419108553ac261a2be0252b3' +
  '6c304c57a5ec3beb92f55ce50e38062d3e118b7defe6134adb000a72ea874452497b328f746d968adc2a82cb666324ddbc05' +
  'fb14d7de12519bee270ca8e60b5490b7456992ee38588ea835ad446911341c6caa7c5b61848aecef5f12315a6af3b662f3a9' +
  '76b67a4d4d04e3d5df65fef658f23bf7efaf750482454ee94dd83f767ec42a76b3dd05d153c7667d85a1c760fec9d6d4ba16' +
  '0000004f2d949aa3654da4ed65e4bf9d638c23c24f19a9eeed0546cd7bac97eee5c2e239abb02c187b6c5bb1d7e8db180adf' +
  'ae657fb22fc0eb9ae4320f8c2cccc00fd2d9406b2f2bcd3bb280d616c2f14557fb0180058bf559d547b675222b124a77186f' +
  '0e82eba955649ee0ade8cfa06323c7886953278225af9f112a83d728557340b5cf2710ee4e8bd3a3b1c3ed97b6493c977515' +
  '5850d5fd354efede535d80964070159e24543e0cb14f2266d934dec9a7a25f4d004dcf051c673eaf5af3db1d4e91f0dbf491' +
  'df04238d960175f1a841c6adcaa8a1a18f1fdc20e050423b400cf1490b6a45d2ca2e8fa29c64ca802ef915825bebdb4eb918' +
  'f02df0a8f56d946b1b67e7560818e0c8c7aba0f612ef2c6e6845e8447d37c7e88cf31addbd90a384ca998157824ad42ac5df' +
  'c99cdff6381749cc99838c731fb17e683cf8dc5697ce3d8170f5fa335699d3f79a97be92ee4c88012967603cb9ee2b8d3b1e' +
  'e4dc05a9cad537d0592fef4b072d30a8542d6e469edcfe5ab4bad0a35bbe952ffbea590c12a0b16b1181e762a6c4e19e00fd' +
  'b383ed4fb702b6790e554a15b98afec7c5eb7baf3064e2a1b1e0fdd7117948e2a26ea61108917c098326825dd61d38315802' +
  'a1c2b1cf75b1056322f24387812ce379c705eecd0a201b8e59f17e7b0d7bf7a18cbb7b348dfd0659de74b4983b39fa70dc00' +
  '00004f9f7f9b1d347dd272ae1c6fdb8f98b35cf0341220b827d1ef23baf0b56b793964252492b8bdf5e0c9db6bd861b3c7db' +
  '7c2bf3b7658bb219d3a24f609844cff1f13125d103632570b590b8b05db6469a368d88715913deddcf7087b04718b575f908' +
  'dc91e9e9bd9a10fb9017abbd2ea8706665c4a355f13abc7e113e2b2a463c6adedff25f3e4a790b55eefc057ef06a9c7b7638' +
  'be3608ec79e207eaa3c5636546d476701b0f263c3c8fc6796a6b4dcbfa9ba577bbb419ca9d71f45beee9df7c4ff1deb1a8e4' +
  '8157a34b44b78f8548f13d4bacc8197607ff80c433b172c8f5f81ef84d20bb3a9f405b3480cb62c55e013547fab0f9f39148' +
  'f5d6dc3a7e4992ef07cf2087a4292eb9babc3ec2ba041e0300000000000000009fdb2b88ac8df84a118675a07b375c3dd1d5' +
  '9ad8e3e17f0d7ee2f16971daa34f00000000';
const REAL_NULLIFIERS = [
  'f38b5129358db76a0a4ffc553f6749f27f6181ad973acffd12908301a3cfcda2',
  'e5fd9497f14bc1872bad4c95985a00e010b9a7d2bc5cb2ddc08170c719965f58',
];
const REAL_COMMITMENTS = [
  '7fb31d99978add5ec9c33216cd5320fcb53388e500fc03ad563401a4af70f701',
  'adcaa8a1a18f1fdc20e050423b400cf1490b6a45d2ca2e8fa29c64ca802ef915',
];

/** 32 bytes of hex, different for each n. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);

describe('readSaplingTx', () => {
  it('reads a real transaction exactly as the chain recorded it, in either case', () => {
    const expected = { nullifiers: REAL_NULLIFIERS, commitments: REAL_COMMITMENTS };
    expect(readSaplingTx(REAL_TX)).toEqual(expected);
    expect(readSaplingTx(REAL_TX.toUpperCase())).toEqual(expected);
  });

  it('reads any number of notes and outputs', () => {
    for (const nullifiers of [[], [id(1)], [id(1), id(2), id(3)]]) {
      for (const outputs of [[], [id(4)], [id(4), id(5)]]) {
        const tx = saplingTx({ nullifiers, outputs, boundData: '' });
        expect(readSaplingTx(tx)).toEqual({ nullifiers, commitments: outputs });
      }
    }
  });

  it('returns undefined for anything else, without throwing or running on', () => {
    const cutShort = [1, 8, 400, 1700].map((bytes) => REAL_TX.slice(0, bytes * 2)); // 1700: in the last output
    const oddSpends = `0000000100${'0000015f'}${'00'.repeat(500)}`; // 1 byte of spends, 351 of outputs
    const bad = ['', 'abc', 'zz', 'ff'.repeat(50_000), oddSpends, `zz${REAL_TX.slice(2)}`, ...cutShort];
    for (const hex of bad) expect(readSaplingTx(hex), `${hex.slice(0, 20)}, ${hex.length / 2} bytes`).toBeUndefined();
  });
});
