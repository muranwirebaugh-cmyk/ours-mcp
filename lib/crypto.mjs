/**
 * Zero-dependency EVM & EIP-712 cryptography for OURS TradingSession signing.
 * Implements Keccak-256, secp256k1 ECDSA (RFC 6979 deterministic k + EIP-2 low-S + recovery id v),
 * EIP-55 address checksumming, EIP-712 typed-data hashing for Sequencer & GaslessOrders,
 * and ExchangeRouter.multicall calldata decoding.
 *
 * Uses only built-in `node:crypto` and native JS `BigInt` — zero external npm dependencies.
 */
import crypto from 'node:crypto';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';

// ---------------- Hex & Byte Utilities ----------------

export function hexToBytes(hex) {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: ${String(hex).slice(0, 24)}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function utf8ToBytes(str) {
  return new TextEncoder().encode(str);
}

export function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// ---------------- Keccak-256 (FIPS 202 / Ethereum pre-NIST padding 0x01) ----------------

const MASK_64 = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROTC = [
  1n, 3n, 6n, 10n, 15n, 21n, 28n, 36n, 45n, 55n, 2n, 14n,
  27n, 41n, 56n, 8n, 25n, 43n, 62n, 18n, 39n, 61n, 20n, 44n,
];
const KECCAK_PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
  15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

function rotl64(x, n) {
  return ((x << n) | (x >> (64n - n))) & MASK_64;
}

function keccakF1600(state) {
  const bc = new Array(5);
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = state[i] ^ state[i + 5] ^ state[i + 10] ^ state[i + 15] ^ state[i + 20];
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1n);
      for (let j = 0; j < 25; j += 5) {
        state[j + i] = (state[j + i] ^ t) & MASK_64;
      }
    }
    let t = state[1];
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i];
      const tmp = state[j];
      state[j] = rotl64(t, KECCAK_ROTC[i]);
      t = tmp;
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = state[j + i];
      for (let i = 0; i < 5; i++) {
        state[j + i] = (bc[i] ^ ((~bc[(i + 1) % 5] & MASK_64) & bc[(i + 2) % 5])) & MASK_64;
      }
    }
    state[0] = (state[0] ^ KECCAK_RC[round]) & MASK_64;
  }
}

export function keccak256Bytes(input) {
  const bytes = typeof input === 'string' ? (input.startsWith('0x') ? hexToBytes(input) : utf8ToBytes(input)) : input;
  const rate = 136; // 1088 bits
  const state = new Array(25).fill(0n);
  const padLen = rate - (bytes.length % rate);
  const padded = new Uint8Array(bytes.length + padLen);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let i = 0; i < 17; i++) {
      state[i] = (state[i] ^ view.getBigUint64(offset + i * 8, true)) & MASK_64;
    }
    keccakF1600(state);
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    outView.setBigUint64(i * 8, state[i], true);
  }
  return out;
}

export function keccak256(input) {
  return bytesToHex(keccak256Bytes(input));
}

export function getAddress(addr) {
  if (typeof addr !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(addr)) {
    throw new Error(`Invalid EVM address: ${addr}`);
  }
  const lower = addr.slice(2).toLowerCase();
  const hash = keccak256(utf8ToBytes(lower)).slice(2);
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

// ---------------- secp256k1 ECDSA (RFC 6979 + EIP-2 low-S + recovery id) ----------------

const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_HALF_N = SECP_N >> 1n;
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

function mod(a, m = SECP_P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a, m = SECP_P) {
  let [t, newT] = [0n, 1n];
  let [r, newR] = [m, mod(a, m)];
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) throw new Error('Element is not invertible');
  return t < 0n ? t + m : t;
}

// Jacobian coordinates [X, Y, Z] for fast constant-free BigInt scalar multiplication
function pointDouble([X1, Y1, Z1]) {
  if (Z1 === 0n || Y1 === 0n) return [0n, 1n, 0n];
  const Y1Sq = mod(Y1 * Y1);
  const S = mod(4n * X1 * Y1Sq);
  const M = mod(3n * mod(X1 * X1)); // a = 0 on secp256k1
  const X3 = mod(M * M - 2n * S);
  const Y3 = mod(M * (S - X3) - 8n * mod(Y1Sq * Y1Sq));
  const Z3 = mod(2n * Y1 * Z1);
  return [X3, Y3, Z3];
}

function pointAdd([X1, Y1, Z1], [X2, Y2, Z2]) {
  if (Z1 === 0n) return [X2, Y2, Z2];
  if (Z2 === 0n) return [X1, Y1, Z1];
  const Z1Sq = mod(Z1 * Z1);
  const Z2Sq = mod(Z2 * Z2);
  const U1 = mod(X1 * Z2Sq);
  const U2 = mod(X2 * Z1Sq);
  const S1 = mod(Y1 * mod(Z2 * Z2Sq));
  const S2 = mod(Y2 * mod(Z1 * Z1Sq));
  if (U1 === U2) {
    return S1 === S2 ? pointDouble([X1, Y1, Z1]) : [0n, 1n, 0n];
  }
  const H = mod(U2 - U1);
  const R = mod(S2 - S1);
  const HSq = mod(H * H);
  const HCube = mod(H * HSq);
  const U1HSq = mod(U1 * HSq);
  const X3 = mod(R * R - HCube - 2n * U1HSq);
  const Y3 = mod(R * (U1HSq - X3) - S1 * HCube);
  const Z3 = mod(H * mod(Z1 * Z2));
  return [X3, Y3, Z3];
}

function scalarMulBase(k) {
  let n = mod(k, SECP_N);
  if (n === 0n) throw new Error('Invalid zero scalar');
  let result = [0n, 1n, 0n];
  let addend = [SECP_GX, SECP_GY, 1n];
  while (n > 0n) {
    if (n & 1n) result = pointAdd(result, addend);
    addend = pointDouble(addend);
    n >>= 1n;
  }
  const [X, Y, Z] = result;
  const zInv = modInv(Z);
  const zInv2 = mod(zInv * zInv);
  const zInv3 = mod(zInv2 * zInv);
  return [mod(X * zInv2), mod(Y * zInv3)];
}

function bigIntTo32Bytes(n) {
  return hexToBytes('0x' + n.toString(16).padStart(64, '0'));
}

function bytesToBigInt(bytes) {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

function hmacSha256(key, ...msgs) {
  const h = crypto.createHmac('sha256', key);
  for (const m of msgs) h.update(m);
  return new Uint8Array(h.digest());
}

/** RFC 6979 deterministic k generator for secp256k1 + SHA-256 */
function rfc6979K(privBytes32, msgHashBytes32, attempt = 0) {
  const z = mod(bytesToBigInt(msgHashBytes32), SECP_N);
  const h1 = bigIntTo32Bytes(z);
  let V = new Uint8Array(32).fill(0x01);
  let K = new Uint8Array(32).fill(0x00);
  K = hmacSha256(K, V, Uint8Array.of(0x00), privBytes32, h1);
  V = hmacSha256(K, V);
  K = hmacSha256(K, V, Uint8Array.of(0x01), privBytes32, h1);
  V = hmacSha256(K, V);

  for (let i = 0; ; i++) {
    V = hmacSha256(K, V);
    const T = bytesToBigInt(V);
    if (T >= 1n && T < SECP_N) {
      if (i >= attempt) return T;
    }
    K = hmacSha256(K, V, Uint8Array.of(0x00));
    V = hmacSha256(K, V);
  }
}

export function generateSessionPrivateKey() {
  for (;;) {
    const raw = crypto.randomBytes(32);
    const d = bytesToBigInt(raw);
    if (d >= 1n && d < SECP_N) return bytesToHex(raw);
  }
}

export function privateKeyToAddress(privateKeyHex) {
  const privBytes = hexToBytes(privateKeyHex);
  if (privBytes.length !== 32) throw new Error('Private key must be 32 bytes');
  const d = bytesToBigInt(privBytes);
  if (d <= 0n || d >= SECP_N) throw new Error('Private key out of curve range');
  const [x, y] = scalarMulBase(d);
  const pubUncompressedNoPrefix = concatBytes(bigIntTo32Bytes(x), bigIntTo32Bytes(y));
  const hash = keccak256Bytes(pubUncompressedNoPrefix);
  return getAddress(bytesToHex(hash.slice(12)));
}

export function signDigest(digestHex, privateKeyHex) {
  const privBytes = hexToBytes(privateKeyHex);
  const digestBytes = hexToBytes(digestHex);
  if (privBytes.length !== 32 || digestBytes.length !== 32) {
    throw new Error('signDigest requires 32-byte digest and 32-byte private key');
  }
  const d = bytesToBigInt(privBytes);
  const z = bytesToBigInt(digestBytes);

  for (let attempt = 0; attempt < 16; attempt++) {
    const k = rfc6979K(privBytes, digestBytes, attempt);
    const [rx, ry] = scalarMulBase(k);
    const r = rx % SECP_N;
    if (r === 0n) continue;
    let recId = Number(ry & 1n) | (rx >= SECP_N ? 2 : 0);
    let s = mod(modInv(k, SECP_N) * mod(z + r * d, SECP_N), SECP_N);
    if (s === 0n) continue;
    if (s > SECP_HALF_N) {
      s = SECP_N - s;
      recId ^= 1;
    }
    const v = 27 + recId;
    return (
      '0x' +
      r.toString(16).padStart(64, '0') +
      s.toString(16).padStart(64, '0') +
      v.toString(16).padStart(2, '0')
    );
  }
  throw new Error('ECDSA signing failed to find valid k');
}

// ---------------- ABI Word Helpers & EIP-712 Encoders ----------------

export function encodeUint256(v) {
  const n = BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new Error(`uint256 out of range: ${v}`);
  return bigIntTo32Bytes(n);
}

export function encodeBool(b) {
  return encodeUint256(b ? 1n : 0n);
}

export function encodeAddress(addr) {
  const clean = addr.startsWith('0x') ? addr.slice(2).toLowerCase() : addr.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`Invalid address: ${addr}`);
  return hexToBytes('0x' + clean.padStart(64, '0'));
}

export function encodeBytes32(hex) {
  const b = hexToBytes(hex);
  if (b.length !== 32) throw new Error(`Expected bytes32, got ${b.length} bytes`);
  return b;
}

const EIP712_DOMAIN_TYPEHASH = keccak256Bytes(
  'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
);

export function hashDomain({ name, version, chainId, verifyingContract }) {
  return keccak256Bytes(
    concatBytes(
      EIP712_DOMAIN_TYPEHASH,
      keccak256Bytes(name),
      keccak256Bytes(version),
      encodeUint256(chainId),
      encodeAddress(verifyingContract)
    )
  );
}

export function toTypedDataDigest(domainBytes32, structHashBytes32) {
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), domainBytes32, structHashBytes32));
}

// 1. Sequencer RelayParams ABI Hash (exact match with RelayUtils._getRelayParamsHash)
// For sequenced orders, oracleParams, externalCalls, tokenPermits, and feeSwapPath are all empty arrays!
export function hashSequencerRelayParams(r) {
  // Top-level tuple of 7 items:
  // [0] offset to oracleParams (tuple of 3 dynamic arrays) -> 7 * 32 = 224
  // [1] offset to externalCalls (tuple of 6 dynamic arrays) -> 224 + 6 * 32 = 416
  // [2] offset to tokenPermits (tuple[] empty) -> 416 + 12 * 32 = 800
  // [3] offset to fee (tuple(address,uint256,address[])) -> 800 + 32 = 832
  // [4] userNonce (uint256)
  // [5] deadline (uint256)
  // [6] desChainId (uint256)
  const head = concatBytes(
    encodeUint256(224n),
    encodeUint256(416n),
    encodeUint256(800n),
    encodeUint256(832n),
    encodeUint256(r.userNonce),
    encodeUint256(r.deadline),
    encodeUint256(r.desChainId)
  );
  // oracleParams: (address[]=[], address[]=[], bytes[]=[]) -> 3 offsets (96, 128, 160) + 3 zero lengths = 6 words (192 bytes)
  const oracleTail = concatBytes(
    encodeUint256(96n),
    encodeUint256(128n),
    encodeUint256(160n),
    encodeUint256(0n),
    encodeUint256(0n),
    encodeUint256(0n)
  );
  // externalCalls: 6 empty arrays -> 6 offsets (192, 224, 256, 288, 320, 352) + 6 zero lengths = 12 words (384 bytes)
  const extTail = concatBytes(
    encodeUint256(192n),
    encodeUint256(224n),
    encodeUint256(256n),
    encodeUint256(288n),
    encodeUint256(320n),
    encodeUint256(352n),
    encodeUint256(0n),
    encodeUint256(0n),
    encodeUint256(0n),
    encodeUint256(0n),
    encodeUint256(0n),
    encodeUint256(0n)
  );
  // tokenPermits: empty tuple[] -> length 0 = 1 word (32 bytes)
  const permitsTail = encodeUint256(0n);
  // fee: (address feeToken, uint256 feeAmount, address[] feeSwapPath=[]) -> feeToken, feeAmount, offset 96, length 0 = 4 words (128 bytes)
  const feeTail = concatBytes(
    encodeAddress(r.fee.feeToken),
    encodeUint256(r.fee.feeAmount),
    encodeUint256(96n),
    encodeUint256(0n)
  );
  return keccak256Bytes(concatBytes(head, oracleTail, extTail, permitsTail, feeTail));
}

const CREATE_ORDER_ADDRESSES_TYPE =
  'CreateOrderAddresses(address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath)';
const CREATE_ORDER_NUMBERS_TYPE =
  'CreateOrderNumbers(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime)';
const SEQ_CREATE_ORDER_TYPE =
  'CreateOrder(address account,CreateOrderAddresses addresses,CreateOrderNumbers numbers,uint256 orderType,uint256 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList,bytes32 relayParams,bytes32 subaccountApproval)' +
  CREATE_ORDER_ADDRESSES_TYPE +
  CREATE_ORDER_NUMBERS_TYPE;

const CREATE_ORDER_ADDRESSES_TYPEHASH = keccak256Bytes(CREATE_ORDER_ADDRESSES_TYPE);
const CREATE_ORDER_NUMBERS_TYPEHASH = keccak256Bytes(CREATE_ORDER_NUMBERS_TYPE);
const SEQ_CREATE_ORDER_TYPEHASH = keccak256Bytes(SEQ_CREATE_ORDER_TYPE);

function hashCreateOrderAddresses(a) {
  const swapWords = (a.swapPath || []).map(encodeAddress);
  return keccak256Bytes(
    concatBytes(
      CREATE_ORDER_ADDRESSES_TYPEHASH,
      encodeAddress(a.receiver),
      encodeAddress(a.cancellationReceiver),
      encodeAddress(a.callbackContract),
      encodeAddress(a.uiFeeReceiver),
      encodeAddress(a.market),
      encodeAddress(a.initialCollateralToken),
      keccak256Bytes(concatBytes(...swapWords))
    )
  );
}

function hashCreateOrderNumbers(n) {
  return keccak256Bytes(
    concatBytes(
      CREATE_ORDER_NUMBERS_TYPEHASH,
      encodeUint256(n.sizeDeltaUsd),
      encodeUint256(n.initialCollateralDeltaAmount),
      encodeUint256(n.triggerPrice),
      encodeUint256(n.acceptablePrice),
      encodeUint256(n.executionFee),
      encodeUint256(n.callbackGasLimit),
      encodeUint256(n.minOutputAmount),
      encodeUint256(n.validFromTime)
    )
  );
}

export function hashSequencerCreateOrder(chainId, router, relayParams, orderParams) {
  const domain = hashDomain({
    name: 'GmxBaseGelatoRelayRouter',
    version: '1',
    chainId,
    verifyingContract: router,
  });
  const dataListBytes = (orderParams.dataList || []).map(encodeBytes32);
  const structHash = keccak256Bytes(
    concatBytes(
      SEQ_CREATE_ORDER_TYPEHASH,
      encodeAddress(ZERO_ADDRESS),
      hashCreateOrderAddresses(orderParams.addresses),
      hashCreateOrderNumbers(orderParams.numbers),
      encodeUint256(orderParams.orderType),
      encodeUint256(orderParams.decreasePositionSwapType),
      encodeBool(orderParams.isLong),
      encodeBool(orderParams.shouldUnwrapNativeToken),
      encodeBool(orderParams.autoCancel),
      encodeBytes32(orderParams.referralCode || ZERO_HASH),
      keccak256Bytes(concatBytes(...dataListBytes)),
      hashSequencerRelayParams(relayParams),
      encodeBytes32(ZERO_HASH)
    )
  );
  return toTypedDataDigest(domain, structHash);
}

// 2. GaslessOrders EIP-712 Hashing (Limit / TP / SL / Cancel)
const GASLESS_PERMIT_TYPE =
  'GaslessPermit(address token,address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)';
const GASLESS_ORDER_TYPE =
  'GaslessOrder(CreateOrderAddresses addresses,CreateOrderNumbers numbers,uint256 orderType,uint256 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList)' +
  CREATE_ORDER_ADDRESSES_TYPE +
  CREATE_ORDER_NUMBERS_TYPE;
const GASLESS_CREATE_ORDERS_TYPE =
  'GaslessCreateOrders(address account,uint256 nonce,uint256 deadline,uint256 serviceFee,GaslessOrder[] orders,GaslessPermit permit)' +
  CREATE_ORDER_ADDRESSES_TYPE +
  CREATE_ORDER_NUMBERS_TYPE +
  GASLESS_ORDER_TYPE.slice(
    0,
    GASLESS_ORDER_TYPE.length - CREATE_ORDER_ADDRESSES_TYPE.length - CREATE_ORDER_NUMBERS_TYPE.length
  ) +
  GASLESS_PERMIT_TYPE;
const GASLESS_CANCEL_ORDERS_TYPE =
  'GaslessCancelOrders(address account,uint256 nonce,uint256 deadline,bytes32[] keys)';

const GASLESS_PERMIT_TYPEHASH = keccak256Bytes(GASLESS_PERMIT_TYPE);
const GASLESS_ORDER_TYPEHASH = keccak256Bytes(GASLESS_ORDER_TYPE);
const GASLESS_CREATE_ORDERS_TYPEHASH = keccak256Bytes(GASLESS_CREATE_ORDERS_TYPE);
const GASLESS_CANCEL_ORDERS_TYPEHASH = keccak256Bytes(GASLESS_CANCEL_ORDERS_TYPE);

function hashGaslessPermit(p) {
  return keccak256Bytes(
    concatBytes(
      GASLESS_PERMIT_TYPEHASH,
      encodeAddress(p.token),
      encodeAddress(p.owner),
      encodeAddress(p.spender),
      encodeUint256(p.value),
      encodeUint256(p.deadline),
      encodeUint256(p.v),
      encodeBytes32(p.r),
      encodeBytes32(p.s)
    )
  );
}

function hashGaslessOrder(o) {
  const dataListBytes = (o.dataList || []).map(encodeBytes32);
  return keccak256Bytes(
    concatBytes(
      GASLESS_ORDER_TYPEHASH,
      hashCreateOrderAddresses(o.addresses),
      hashCreateOrderNumbers(o.numbers),
      encodeUint256(o.orderType),
      encodeUint256(o.decreasePositionSwapType),
      encodeBool(o.isLong),
      encodeBool(o.shouldUnwrapNativeToken),
      encodeBool(o.autoCancel),
      encodeBytes32(o.referralCode || ZERO_HASH),
      keccak256Bytes(concatBytes(...dataListBytes))
    )
  );
}

export function hashGaslessCreateOrders(chainId, gaslessOrders, msg) {
  const domain = hashDomain({
    name: 'MemePerpGaslessOrders',
    version: '1',
    chainId,
    verifyingContract: gaslessOrders,
  });
  const orderHashes = msg.orders.map(hashGaslessOrder);
  const structHash = keccak256Bytes(
    concatBytes(
      GASLESS_CREATE_ORDERS_TYPEHASH,
      encodeAddress(msg.account),
      encodeUint256(msg.nonce),
      encodeUint256(msg.deadline),
      encodeUint256(msg.serviceFee),
      keccak256Bytes(concatBytes(...orderHashes)),
      hashGaslessPermit(msg.permit)
    )
  );
  return toTypedDataDigest(domain, structHash);
}

export function hashGaslessCancelOrders(chainId, gaslessOrders, msg) {
  const domain = hashDomain({
    name: 'MemePerpGaslessOrders',
    version: '1',
    chainId,
    verifyingContract: gaslessOrders,
  });
  const keyWords = msg.keys.map(encodeBytes32);
  const structHash = keccak256Bytes(
    concatBytes(
      GASLESS_CANCEL_ORDERS_TYPEHASH,
      encodeAddress(msg.account),
      encodeUint256(msg.nonce),
      encodeUint256(msg.deadline),
      keccak256Bytes(concatBytes(...keyWords))
    )
  );
  return toTypedDataDigest(domain, structHash);
}

// ---------------- ExchangeRouter Calldata Decoder ----------------

const SEL_MULTICALL = keccak256('multicall(bytes[])').slice(0, 10);
const SEL_SEND_TOKENS = keccak256('sendTokens(address,address,uint256)').slice(0, 10);
const SEL_CANCEL_ORDER = keccak256('cancelOrder(bytes32)').slice(0, 10);
const SEL_CREATE_ORDER = keccak256(
  'createOrder(((address,address,address,address,address,address,address[]),(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256),uint8,uint8,bool,bool,bool,bytes32,bytes32[]))'
).slice(0, 10);

function readWord(bytes, byteOffset) {
  return bytesToBigInt(bytes.subarray(byteOffset, byteOffset + 32));
}

function readAddress(bytes, byteOffset) {
  return getAddress(bytesToHex(bytes.subarray(byteOffset + 12, byteOffset + 32)));
}

function readBytes32(bytes, byteOffset) {
  return bytesToHex(bytes.subarray(byteOffset, byteOffset + 32));
}

function decodeSingleCall(callHex) {
  const sel = callHex.slice(0, 10).toLowerCase();
  const payload = hexToBytes('0x' + callHex.slice(10));
  if (sel === SEL_SEND_TOKENS) {
    return {
      kind: 'sendTokens',
      token: readAddress(payload, 0),
      receiver: readAddress(payload, 32),
      amount: readWord(payload, 64),
    };
  }
  if (sel === SEL_CANCEL_ORDER) {
    return {
      kind: 'cancelOrder',
      key: readBytes32(payload, 0),
    };
  }
  if (sel === SEL_CREATE_ORDER) {
    // params is a dynamic tuple, so word 0 is offset (32)
    const base = Number(readWord(payload, 0));
    // Inside CreateOrderParams:
    // [0] offset to addresses (dynamic tuple because of swapPath)
    // [1..8] numbers (static 8 * uint256 = 256 bytes!)
    // [9] orderType (uint8)
    // [10] decreasePositionSwapType (uint8)
    // [11] isLong (bool)
    // [12] shouldUnwrapNativeToken (bool)
    // [13] autoCancel (bool)
    // [14] referralCode (bytes32)
    // [15] offset to dataList (bytes32[])
    const addrBase = base + Number(readWord(payload, base));
    const receiver = readAddress(payload, addrBase + 0);
    const cancellationReceiver = readAddress(payload, addrBase + 32);
    const callbackContract = readAddress(payload, addrBase + 64);
    const uiFeeReceiver = readAddress(payload, addrBase + 96);
    const market = readAddress(payload, addrBase + 128);
    const initialCollateralToken = readAddress(payload, addrBase + 160);

    const numBase = base + 32;
    const numbers = {
      sizeDeltaUsd: readWord(payload, numBase + 0),
      initialCollateralDeltaAmount: readWord(payload, numBase + 32),
      triggerPrice: readWord(payload, numBase + 64),
      acceptablePrice: readWord(payload, numBase + 96),
      executionFee: readWord(payload, numBase + 128),
      callbackGasLimit: readWord(payload, numBase + 160),
      minOutputAmount: readWord(payload, numBase + 192),
      validFromTime: readWord(payload, numBase + 224),
    };

    const tailBase = numBase + 256;
    const orderType = Number(readWord(payload, tailBase + 0));
    const decreasePositionSwapType = Number(readWord(payload, tailBase + 32));
    const isLong = readWord(payload, tailBase + 64) !== 0n;
    const shouldUnwrapNativeToken = readWord(payload, tailBase + 96) !== 0n;
    const autoCancel = readWord(payload, tailBase + 128) !== 0n;
    const referralCode = readBytes32(payload, tailBase + 160);

    return {
      kind: 'createOrder',
      addresses: {
        receiver,
        cancellationReceiver,
        callbackContract,
        uiFeeReceiver,
        market,
        initialCollateralToken,
        swapPath: [],
      },
      numbers,
      orderType,
      decreasePositionSwapType,
      isLong,
      shouldUnwrapNativeToken,
      autoCancel,
      referralCode,
      dataList: [],
    };
  }
  return { kind: 'other', selector: sel };
}

export function decodeExchangeRouterSteps(steps) {
  const sendTokensCalls = [];
  const createOrders = [];
  const cancelKeys = [];

  for (const step of steps || []) {
    const data = String(step?.data || '');
    if (!data.startsWith('0x') || data.length < 10) continue;
    const sel = data.slice(0, 10).toLowerCase();
    if (sel === SEL_MULTICALL) {
      const payload = hexToBytes('0x' + data.slice(10));
      const arrOffset = Number(readWord(payload, 0));
      const len = Number(readWord(payload, arrOffset));
      const elemsBase = arrOffset + 32;
      for (let i = 0; i < len; i++) {
        const itemRel = Number(readWord(payload, elemsBase + i * 32));
        const itemPos = elemsBase + itemRel;
        const byteLen = Number(readWord(payload, itemPos));
        const innerHex = bytesToHex(payload.subarray(itemPos + 32, itemPos + 32 + byteLen));
        const parsed = decodeSingleCall(innerHex);
        if (parsed.kind === 'sendTokens') sendTokensCalls.push(parsed);
        else if (parsed.kind === 'createOrder') createOrders.push(parsed);
        else if (parsed.kind === 'cancelOrder') cancelKeys.push(parsed.key);
      }
    } else {
      const parsed = decodeSingleCall(data);
      if (parsed.kind === 'sendTokens') sendTokensCalls.push(parsed);
      else if (parsed.kind === 'createOrder') createOrders.push(parsed);
      else if (parsed.kind === 'cancelOrder') cancelKeys.push(parsed.key);
    }
  }
  return { sendTokensCalls, createOrders, cancelKeys };
}
