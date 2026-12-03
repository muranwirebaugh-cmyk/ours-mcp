import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ZERO_ADDRESS,
  ZERO_HASH,
  decodeExchangeRouterSteps,
  generateSessionPrivateKey,
  getAddress,
  hashGaslessCancelOrders,
  hashGaslessCreateOrders,
  hashSequencerCreateOrder,
  hashSequencerRelayParams,
  keccak256,
  privateKeyToAddress,
  signDigest,
} from '../lib/crypto.mjs';
import { encodePairingToken } from '../lib/session-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/ours-mcp.mjs');
const VIEM_CANDIDATES = [
  path.resolve(__dirname, '../node_modules/viem/_esm'),
  path.resolve(__dirname, '../../../node_modules/viem/_esm'),
  path.resolve(__dirname, '../../node_modules/viem/_esm'),
  path.resolve(__dirname, '../../memeperp-web/node_modules/viem/_esm'),
  path.resolve(__dirname, '../../../../memeperp-web/node_modules/viem/_esm'),
];

async function loadOptionalViem() {
  const dir = VIEM_CANDIDATES.find((d) => fs.existsSync(path.join(d, 'index.js')));
  if (!dir) return null;
  const viem = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  const accounts = await import(pathToFileURL(path.join(dir, 'accounts/index.js')).href);
  return { ...viem, ...accounts };
}

function runBridgeLines(lines, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const parsedLines = stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => JSON.parse(s));
      resolve({ code, stdout: parsedLines, stderr });
    });
    for (const line of lines) {
      child.stdin.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
    }
    child.stdin.end();
  });
}

test('zero-dependency Keccak-256, EIP-55, secp256k1, EIP-712 & calldata decoding match standard vectors and viem', async () => {
  // Known Ethereum Keccak-256 vectors
  assert.equal(
    keccak256(''),
    '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
  );
  assert.equal(
    keccak256('Transfer(address,address,uint256)'),
    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  );
  // Hardhat account #0 deterministic private key -> address
  const pk0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  assert.equal(privateKeyToAddress(pk0), '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');

  const viem = await loadOptionalViem();
  if (viem) {
    const randPk = generateSessionPrivateKey();
    const expectedAcc = viem.privateKeyToAccount(randPk);
    assert.equal(privateKeyToAddress(randPk), expectedAcc.address);

    // 1. Cross-check Sequencer CreateOrder EIP-712 digest + ECDSA recovery
    const chainId = 97;
    const router = getAddress('0x1111111111111111111111111111111111111111');
    const account = getAddress('0x2222222222222222222222222222222222222222');
    const market = getAddress('0x3333333333333333333333333333333333333333');
    const usdc = getAddress('0x4444444444444444444444444444444444444444');

    const relayParams = {
      oracleParams: { tokens: [], providers: [], data: [] },
      externalCalls: {
        sendTokens: [],
        sendAmounts: [],
        externalCallTargets: [],
        externalCallDataList: [],
        refundTokens: [],
        refundReceivers: [],
      },
      tokenPermits: [],
      fee: { feeToken: usdc, feeAmount: 100000000000000000n, feeSwapPath: [] },
      userNonce: 1700000000123456n,
      deadline: 1700000999n,
      desChainId: 97n,
    };

    const viemRelayHash = viem.keccak256(
      viem.encodeAbiParameters(
        [
          {
            type: 'tuple',
            components: [
              { name: 'tokens', type: 'address[]' },
              { name: 'providers', type: 'address[]' },
              { name: 'data', type: 'bytes[]' },
            ],
          },
          {
            type: 'tuple',
            components: [
              { name: 'sendTokens', type: 'address[]' },
              { name: 'sendAmounts', type: 'uint256[]' },
              { name: 'externalCallTargets', type: 'address[]' },
              { name: 'externalCallDataList', type: 'bytes[]' },
              { name: 'refundTokens', type: 'address[]' },
              { name: 'refundReceivers', type: 'address[]' },
            ],
          },
          {
            type: 'tuple[]',
            components: [
              { name: 'owner', type: 'address' },
              { name: 'spender', type: 'address' },
              { name: 'value', type: 'uint256' },
              { name: 'deadline', type: 'uint256' },
              { name: 'v', type: 'uint8' },
              { name: 'r', type: 'bytes32' },
              { name: 's', type: 'bytes32' },
              { name: 'token', type: 'address' },
            ],
          },
          {
            type: 'tuple',
            components: [
              { name: 'feeToken', type: 'address' },
              { name: 'feeAmount', type: 'uint256' },
              { name: 'feeSwapPath', type: 'address[]' },
            ],
          },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
        ],
        [
          relayParams.oracleParams,
          relayParams.externalCalls,
          relayParams.tokenPermits,
          relayParams.fee,
          relayParams.userNonce,
          relayParams.deadline,
          relayParams.desChainId,
        ]
      )
    );
    const localRelayHash =
      '0x' + Buffer.from(hashSequencerRelayParams(relayParams)).toString('hex');
    assert.equal(localRelayHash, viemRelayHash);

    const orderParams = {
      addresses: {
        receiver: account,
        cancellationReceiver: account,
        callbackContract: router,
        uiFeeReceiver: ZERO_ADDRESS,
        market,
        initialCollateralToken: usdc,
        swapPath: [],
      },
      numbers: {
        sizeDeltaUsd: 500n * 10n ** 30n,
        initialCollateralDeltaAmount: 50n * 10n ** 18n,
        triggerPrice: 0n,
        acceptablePrice: 95000n * 10n ** 22n,
        executionFee: 0n,
        callbackGasLimit: 0n,
        minOutputAmount: 0n,
        validFromTime: 0n,
      },
      orderType: 2,
      decreasePositionSwapType: 0,
      isLong: true,
      shouldUnwrapNativeToken: false,
      autoCancel: false,
      referralCode: ZERO_HASH,
      dataList: [],
    };

    const localSeqDigest = hashSequencerCreateOrder(chainId, router, relayParams, orderParams);
    const viemSeqDigest = viem.hashTypedData({
      domain: { name: 'GmxBaseGelatoRelayRouter', version: '1', chainId, verifyingContract: router },
      primaryType: 'CreateOrder',
      types: {
        CreateOrder: [
          { name: 'account', type: 'address' },
          { name: 'addresses', type: 'CreateOrderAddresses' },
          { name: 'numbers', type: 'CreateOrderNumbers' },
          { name: 'orderType', type: 'uint256' },
          { name: 'decreasePositionSwapType', type: 'uint256' },
          { name: 'isLong', type: 'bool' },
          { name: 'shouldUnwrapNativeToken', type: 'bool' },
          { name: 'autoCancel', type: 'bool' },
          { name: 'referralCode', type: 'bytes32' },
          { name: 'dataList', type: 'bytes32[]' },
          { name: 'relayParams', type: 'bytes32' },
          { name: 'subaccountApproval', type: 'bytes32' },
        ],
        CreateOrderAddresses: [
          { name: 'receiver', type: 'address' },
          { name: 'cancellationReceiver', type: 'address' },
          { name: 'callbackContract', type: 'address' },
          { name: 'uiFeeReceiver', type: 'address' },
          { name: 'market', type: 'address' },
          { name: 'initialCollateralToken', type: 'address' },
          { name: 'swapPath', type: 'address[]' },
        ],
        CreateOrderNumbers: [
          { name: 'sizeDeltaUsd', type: 'uint256' },
          { name: 'initialCollateralDeltaAmount', type: 'uint256' },
          { name: 'triggerPrice', type: 'uint256' },
          { name: 'acceptablePrice', type: 'uint256' },
          { name: 'executionFee', type: 'uint256' },
          { name: 'callbackGasLimit', type: 'uint256' },
          { name: 'minOutputAmount', type: 'uint256' },
          { name: 'validFromTime', type: 'uint256' },
        ],
      },
      message: {
        account: ZERO_ADDRESS,
        addresses: orderParams.addresses,
        numbers: orderParams.numbers,
        orderType: 2n,
        decreasePositionSwapType: 0n,
        isLong: true,
        shouldUnwrapNativeToken: false,
        autoCancel: false,
        referralCode: ZERO_HASH,
        dataList: [],
        relayParams: viemRelayHash,
        subaccountApproval: ZERO_HASH,
      },
    });
    assert.equal(localSeqDigest, viemSeqDigest);

    const sig = signDigest(localSeqDigest, randPk);
    const recovered = await viem.recoverAddress({ hash: localSeqDigest, signature: sig });
    assert.equal(recovered, expectedAcc.address);

    // 2. Cross-check GaslessCreateOrders & GaslessCancelOrders digests
    const gaslessAddr = getAddress('0x5555555555555555555555555555555555555555');
    const createMsg = {
      account,
      nonce: 7n,
      deadline: 1700001200n,
      serviceFee: 100000000000000000n,
      orders: [
        {
          addresses: { ...orderParams.addresses, callbackContract: gaslessAddr },
          numbers: { ...orderParams.numbers, executionFee: 600000000000000n },
          orderType: 5n,
          decreasePositionSwapType: 0n,
          isLong: true,
          shouldUnwrapNativeToken: false,
          autoCancel: true,
          referralCode: ZERO_HASH,
          dataList: [],
        },
      ],
      permit: {
        token: ZERO_ADDRESS,
        owner: ZERO_ADDRESS,
        spender: ZERO_ADDRESS,
        value: 0n,
        deadline: 0n,
        v: 0,
        r: ZERO_HASH,
        s: ZERO_HASH,
      },
    };
    const localGaslessCreate = hashGaslessCreateOrders(chainId, gaslessAddr, createMsg);
    const viemGaslessCreate = viem.hashTypedData({
      domain: { name: 'MemePerpGaslessOrders', version: '1', chainId, verifyingContract: gaslessAddr },
      primaryType: 'GaslessCreateOrders',
      types: {
        GaslessCreateOrders: [
          { name: 'account', type: 'address' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'serviceFee', type: 'uint256' },
          { name: 'orders', type: 'GaslessOrder[]' },
          { name: 'permit', type: 'GaslessPermit' },
        ],
        GaslessOrder: [
          { name: 'addresses', type: 'CreateOrderAddresses' },
          { name: 'numbers', type: 'CreateOrderNumbers' },
          { name: 'orderType', type: 'uint256' },
          { name: 'decreasePositionSwapType', type: 'uint256' },
          { name: 'isLong', type: 'bool' },
          { name: 'shouldUnwrapNativeToken', type: 'bool' },
          { name: 'autoCancel', type: 'bool' },
          { name: 'referralCode', type: 'bytes32' },
          { name: 'dataList', type: 'bytes32[]' },
        ],
        CreateOrderAddresses: [
          { name: 'receiver', type: 'address' },
          { name: 'cancellationReceiver', type: 'address' },
          { name: 'callbackContract', type: 'address' },
          { name: 'uiFeeReceiver', type: 'address' },
          { name: 'market', type: 'address' },
          { name: 'initialCollateralToken', type: 'address' },
          { name: 'swapPath', type: 'address[]' },
        ],
        CreateOrderNumbers: [
          { name: 'sizeDeltaUsd', type: 'uint256' },
          { name: 'initialCollateralDeltaAmount', type: 'uint256' },
          { name: 'triggerPrice', type: 'uint256' },
          { name: 'acceptablePrice', type: 'uint256' },
          { name: 'executionFee', type: 'uint256' },
          { name: 'callbackGasLimit', type: 'uint256' },
          { name: 'minOutputAmount', type: 'uint256' },
          { name: 'validFromTime', type: 'uint256' },
        ],
        GaslessPermit: [
          { name: 'token', type: 'address' },
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'v', type: 'uint8' },
          { name: 'r', type: 'bytes32' },
          { name: 's', type: 'bytes32' },
        ],
      },
      message: createMsg,
    });
    assert.equal(localGaslessCreate, viemGaslessCreate);

    const cancelMsg = {
      account,
      nonce: 8n,
      deadline: 1700001200n,
      keys: ['0x' + 'ab'.repeat(32)],
    };
    const localCancel = hashGaslessCancelOrders(chainId, gaslessAddr, cancelMsg);
    const viemCancel = viem.hashTypedData({
      domain: { name: 'MemePerpGaslessOrders', version: '1', chainId, verifyingContract: gaslessAddr },
      primaryType: 'GaslessCancelOrders',
      types: {
        GaslessCancelOrders: [
          { name: 'account', type: 'address' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'keys', type: 'bytes32[]' },
        ],
      },
      message: cancelMsg,
    });
    assert.equal(localCancel, viemCancel);

    // 3. Cross-check ExchangeRouter.multicall calldata decoding
    const routerAbi = viem.parseAbi([
      'function sendTokens(address token, address receiver, uint256 amount) payable',
      'function cancelOrder(bytes32 key) payable',
      'function createOrder(((address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime) numbers,uint8 orderType,uint8 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList) params) payable returns (bytes32)',
      'function multicall(bytes[] data) payable returns (bytes[])',
    ]);
    const sendTokensData = viem.encodeFunctionData({
      abi: routerAbi,
      functionName: 'sendTokens',
      args: [usdc, getAddress('0x6666666666666666666666666666666666666666'), 50n * 10n ** 18n],
    });
    const createOrderData = viem.encodeFunctionData({
      abi: routerAbi,
      functionName: 'createOrder',
      args: [orderParams],
    });
    const cancelData = viem.encodeFunctionData({
      abi: routerAbi,
      functionName: 'cancelOrder',
      args: ['0x' + 'cd'.repeat(32)],
    });
    const multi = viem.encodeFunctionData({
      abi: routerAbi,
      functionName: 'multicall',
      args: [[sendTokensData, createOrderData, cancelData]],
    });
    const decoded = decodeExchangeRouterSteps([{ to: router, data: multi, value: '0', chainId: 97 }]);
    assert.equal(decoded.sendTokensCalls.length, 1);
    assert.equal(decoded.sendTokensCalls[0].amount, 50n * 10n ** 18n);
    assert.equal(decoded.createOrders.length, 1);
    assert.equal(decoded.createOrders[0].addresses.market, market);
    assert.equal(decoded.createOrders[0].numbers.sizeDeltaUsd, 500n * 10n ** 30n);
    assert.equal(decoded.createOrders[0].orderType, 2);
    assert.equal(decoded.createOrders[0].isLong, true);
    assert.equal(decoded.cancelKeys[0], '0x' + 'cd'.repeat(32));
  }
});

test('end-to-end MCP pairing, guardrails, 250ms Sequencer execution, vaultClose fallback, and Gasless TP/SL/Cancel', async () => {
  const viem = await loadOptionalViem();
  assert.ok(viem, 'viem available in workspace for realistic mock calldata encoding');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-mcp-test-'));
  const sessionFile = path.join(tmpDir, 'session.json');

  const ACCOUNT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
  const ROUTER = getAddress('0x1111111111111111111111111111111111111111');
  const VAULT = getAddress('0x2222222222222222222222222222222222222222');
  const GASLESS = getAddress('0x3333333333333333333333333333333333333333');
  const MARKET = getAddress('0x4444444444444444444444444444444444444444');
  const USDC = getAddress('0x5555555555555555555555555555555555555555');

  const routerAbi = viem.parseAbi([
    'function sendTokens(address token, address receiver, uint256 amount) payable',
    'function createOrder(((address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime) numbers,uint8 orderType,uint8 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList) params) payable returns (bytes32)',
    'function multicall(bytes[] data) payable returns (bytes[])',
  ]);

  let closeReceiverAttempts = [];
  let capturedIntents = [];
  let capturedRelays = [];

  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c.toString('utf8')));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/api/mcp') {
        const rpc = JSON.parse(body);
        if (rpc.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { tools: [{ name: 'get_rules', description: 'Protocol rules' }] },
            })
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, apiKeyHeader: req.headers['x-api-key'] || null } }));
        return;
      }

      if (url.pathname === '/api/v1/sequencer/status') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              enabled: true,
              leader: true,
              router: ROUTER,
              vault: VAULT,
              params: { serviceFeeToken: USDC, minServiceFee: '100000000000000000' },
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/sequencer/fee') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              token: USDC,
              amount: '100000000000000000',
              minAccepted: '80000000000000000',
              sessionMaxServiceFee: '500000000000000000',
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/sequencer/margin') {
        res.end(
          JSON.stringify({
            code: 0,
            data: { available: (500n * 10n ** 18n).toString(), reserved: '0' },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/sequencer/session') {
        res.end(
          JSON.stringify({
            code: 0,
            data: { enabled: true, expiresAt: String(Math.floor(Date.now() / 1000) + 86400 * 7) },
          })
        );
        return;
      }

      if (url.pathname === '/api/agent/tools/build_open_position') {
        const reqJson = JSON.parse(body);
        const isThin = reqJson.market === 'thin-meme';
        const sendData = viem.encodeFunctionData({
          abi: routerAbi,
          functionName: 'sendTokens',
          args: [USDC, VAULT, BigInt(reqJson.collateral) * 10n ** 18n],
        });
        const orderData = viem.encodeFunctionData({
          abi: routerAbi,
          functionName: 'createOrder',
          args: [
            {
              addresses: {
                receiver: ACCOUNT,
                cancellationReceiver: ACCOUNT,
                callbackContract: ZERO_ADDRESS,
                uiFeeReceiver: ZERO_ADDRESS,
                market: MARKET,
                initialCollateralToken: USDC,
                swapPath: [],
              },
              numbers: {
                sizeDeltaUsd: BigInt(reqJson.collateral * reqJson.leverage) * 10n ** 30n,
                initialCollateralDeltaAmount: 0n,
                triggerPrice: 0n,
                acceptablePrice: 96000n * 10n ** 22n,
                executionFee: 600000000000000n,
                callbackGasLimit: 0n,
                minOutputAmount: 0n,
                validFromTime: 0n,
              },
              orderType: reqJson.limitPrice ? 3 : 2,
              decreasePositionSwapType: 0,
              isLong: reqJson.side === 'long',
              shouldUnwrapNativeToken: false,
              autoCancel: false,
              referralCode: ZERO_HASH,
              dataList: [],
            },
          ],
        });
        const multi = viem.encodeFunctionData({ abi: routerAbi, functionName: 'multicall', args: [[sendData, orderData]] });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              summary: { market: reqJson.market, side: reqJson.side, collateral: reqJson.collateral, leverage: reqJson.leverage },
              market: { slug: reqJson.market, symbol: isThin ? 'THIN' : 'BTC', official: !isThin, market: MARKET },
              poolUsdc: isThin ? 1200 : 1000000,
              steps: [{ to: ROUTER, data: multi, value: '600000000000000', chainId: 97 }],
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/agent/tools/build_close_position') {
        const orderData = viem.encodeFunctionData({
          abi: routerAbi,
          functionName: 'createOrder',
          args: [
            {
              addresses: {
                receiver: ACCOUNT,
                cancellationReceiver: ACCOUNT,
                callbackContract: ZERO_ADDRESS,
                uiFeeReceiver: ZERO_ADDRESS,
                market: MARKET,
                initialCollateralToken: USDC,
                swapPath: [],
              },
              numbers: {
                sizeDeltaUsd: 500n * 10n ** 30n,
                initialCollateralDeltaAmount: 0n,
                triggerPrice: 0n,
                acceptablePrice: 94000n * 10n ** 22n,
                executionFee: 600000000000000n,
                callbackGasLimit: 0n,
                minOutputAmount: 0n,
                validFromTime: 0n,
              },
              orderType: 4,
              decreasePositionSwapType: 0,
              isLong: true,
              shouldUnwrapNativeToken: false,
              autoCancel: false,
              referralCode: ZERO_HASH,
              dataList: [],
            },
          ],
        });
        const multi = viem.encodeFunctionData({ abi: routerAbi, functionName: 'multicall', args: [[orderData]] });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              summary: { market: 'BTC', action: 'close' },
              steps: [{ to: ROUTER, data: multi, value: '600000000000000', chainId: 97 }],
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/agent/tools/build_set_tp_sl') {
        const tpData = viem.encodeFunctionData({
          abi: routerAbi,
          functionName: 'createOrder',
          args: [
            {
              addresses: {
                receiver: ACCOUNT,
                cancellationReceiver: ACCOUNT,
                callbackContract: ZERO_ADDRESS,
                uiFeeReceiver: ZERO_ADDRESS,
                market: MARKET,
                initialCollateralToken: USDC,
                swapPath: [],
              },
              numbers: {
                sizeDeltaUsd: 500n * 10n ** 30n,
                initialCollateralDeltaAmount: 0n,
                triggerPrice: 105000n * 10n ** 22n,
                acceptablePrice: 104500n * 10n ** 22n,
                executionFee: 600000000000000n,
                callbackGasLimit: 0n,
                minOutputAmount: 0n,
                validFromTime: 0n,
              },
              orderType: 5,
              decreasePositionSwapType: 0,
              isLong: true,
              shouldUnwrapNativeToken: false,
              autoCancel: true,
              referralCode: ZERO_HASH,
              dataList: [],
            },
          ],
        });
        const multi = viem.encodeFunctionData({ abi: routerAbi, functionName: 'multicall', args: [[tpData]] });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              summary: { market: 'BTC', tp: 105000 },
              steps: [{ to: ROUTER, data: multi, value: '600000000000000', chainId: 97 }],
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/sequencer/intents' && req.method === 'POST') {
        const parsed = JSON.parse(body);
        capturedIntents.push(parsed);
        // Simulate older router rejecting vaultClose (receiver === ROUTER) once, then accepting fallback receiver === ACCOUNT!
        if (parsed.params.orderType === 4) {
          closeReceiverAttempts.push(parsed.params.addresses.receiver);
          if (parsed.params.addresses.receiver.toLowerCase() === ROUTER.toLowerCase()) {
            res.statusCode = 400;
            res.end(JSON.stringify({ code: 400, data: { reason: 'receiver', message: 'receiver must equal account' } }));
            return;
          }
        }
        res.end(JSON.stringify({ code: 0, data: { digest: '0x' + '11'.repeat(32) } }));
        return;
      }

      if (url.pathname.startsWith('/api/v1/sequencer/intents/')) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              digest: '0x' + '11'.repeat(32),
              status: 'settled',
              txHash: '0x' + '22'.repeat(32),
              orderKey: '0x' + '33'.repeat(32),
              executionPrice: '95120.5',
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/relay/quote') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              gaslessOrders: GASLESS,
              perpRouter: ROUTER,
              nonce: '42',
              serviceFeePerOrder: '100000000000000000',
              executionFee: { increase: '600000000000000', decrease: '600000000000000' },
            },
          })
        );
        return;
      }

      if (url.pathname === '/api/v1/relay' && req.method === 'POST') {
        const parsed = JSON.parse(body);
        capturedRelays.push(parsed);
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              ok: true,
              txHash: '0x' + '44'.repeat(32),
              orderKeys: ['0x' + '55'.repeat(32)],
            },
          })
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404, msg: `Unhandled ${url.pathname}` }));
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const env = {
    OURS_MCP_URL: `http://127.0.0.1:${port}/api/mcp`,
    OURS_SESSION_FILE: sessionFile,
  };

  try {
    // 1. tools/list merges 8 local tools + upstream tools
    const listRes = await runBridgeLines([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], env);
    assert.equal(listRes.stdout[0].result.tools.length, 9);
    assert.equal(listRes.stdout[0].result.tools[0].name, 'ours_session_status');

    // 2. ours_pair_start + ours_pair_complete via token
    const pairStartRes = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'ours_pair_start',
            arguments: { days: 7, depositUsdc: 100, maxMarginPerOrderUsdc: 60, maxLeverage: 20 },
          },
        },
      ],
      env
    );
    const pairData = pairStartRes.stdout[0].result.structuredContent;
    assert.ok(pairData.pairingUrl.includes('pair=1'));
    assert.match(pairData.sessionAddress, /^0x[0-9a-fA-F]{40}$/);

    const expiresAt = Math.floor(Date.now() / 1000) + 7 * 86400;
    const token = encodePairingToken({
      account: ACCOUNT,
      chainId: 97,
      sessionAddress: pairData.sessionAddress,
      expiresAt,
      apiKey: 'mpk_live_paired_test_key',
    });

    const pairDone = await runBridgeLines(
      [{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ours_pair_complete', arguments: { token } } }],
      env
    );
    const doneContent = pairDone.stdout[0].result.structuredContent;
    assert.equal(doneContent.paired, true);
    assert.equal(doneContent.active, true);
    assert.equal(doneContent.account, ACCOUNT);
    assert.equal(doneContent.privateKey, undefined); // never leaked!

    // 3. Guardrail blocks oversized margin (> 60 USDC)
    const blockedRes = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'ours_open_position', arguments: { market: 'BTC', side: 'long', collateral: 80, leverage: 10 } },
        },
      ],
      env
    );
    assert.equal(blockedRes.stdout[0].result.isError, true);
    assert.match(blockedRes.stdout[0].result.content[0].text, /exceeds local guardrail maxMarginPerOrderUsdc/);

    // 4. Sequencer 250ms Market Open (50 USDC <= 60 USDC cap)
    const openRes = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'ours_open_position', arguments: { market: 'BTC', side: 'long', collateral: 50, leverage: 10 } },
        },
      ],
      env
    );
    assert.equal(openRes.stdout[0].result.isError, undefined);
    assert.equal(openRes.stdout[0].result.structuredContent.execution.channel, 'sequencer');
    assert.equal(openRes.stdout[0].result.structuredContent.execution.status, 'settled');
    assert.equal(capturedIntents.length, 1);

    // 5. Gasless TP/SL + Sequencer Market Close (with vaultClose -> account fallback!) + Cancel Orders
    const followUp = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'ours_set_tp_sl', arguments: { market: 'BTC', side: 'long', takeProfit: 105000 } },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'ours_close_position', arguments: { market: 'BTC', side: 'long' } },
        },
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'ours_cancel_orders', arguments: { orderKeys: ['0x' + '55'.repeat(32)] } },
        },
      ],
      env
    );
    assert.equal(followUp.stdout.length, 3);
    for (const msg of followUp.stdout) {
      assert.equal(msg.result.isError, undefined);
    }
    assert.deepEqual(closeReceiverAttempts, [ROUTER, ACCOUNT]);
    assert.equal(capturedRelays.length, 2); // createOrders + cancelOrders

    // 6. Thin non-official creator market (< minCreatorPoolUsdc) is blocked unless explicitly allowlisted
    const thinBlocked = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 81,
          method: 'tools/call',
          params: { name: 'ours_open_position', arguments: { market: 'thin-meme', side: 'long', collateral: 20, leverage: 5 } },
        },
      ],
      env
    );
    assert.equal(thinBlocked.stdout[0].result.isError, true);
    assert.match(thinBlocked.stdout[0].result.content[0].text, /minCreatorPoolUsdc/);

    // 7. Guardrail one-way ratchet: tightening works, loosening or unpausing while active is rejected
    const tightenOk = await runBridgeLines(
      [
        {
          jsonrpc: '2.0',
          id: 82,
          method: 'tools/call',
          params: { name: 'ours_set_guardrails', arguments: { maxMarginPerOrderUsdc: 30, allowedMarkets: ['BTC'] } },
        },
        {
          jsonrpc: '2.0',
          id: 83,
          method: 'tools/call',
          params: { name: 'ours_set_guardrails', arguments: { maxMarginPerOrderUsdc: 500 } },
        },
        {
          jsonrpc: '2.0',
          id: 84,
          method: 'tools/call',
          params: { name: 'ours_set_guardrails', arguments: { allowedMarkets: [] } },
        },
      ],
      env
    );
    assert.equal(tightenOk.stdout.find((m) => m.id === 82).result.isError, undefined);
    assert.equal(tightenOk.stdout.find((m) => m.id === 83).result.isError, true);
    assert.match(tightenOk.stdout.find((m) => m.id === 83).result.content[0].text, /Guardrail ratchet/);
    assert.equal(tightenOk.stdout.find((m) => m.id === 84).result.isError, true);
    assert.match(tightenOk.stdout.find((m) => m.id === 84).result.content[0].text, /Guardrail ratchet/);

    // 8. Local Kill-Switch (`paused: true`) blocks trading immediately & refuses MCP unpause without re-pair
    const pauseAndTry = await runBridgeLines(
      [
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'ours_set_guardrails', arguments: { paused: true } } },
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'ours_open_position', arguments: { market: 'BTC', side: 'long', collateral: 10, leverage: 5 } },
        },
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'ours_set_guardrails', arguments: { paused: false } } },
      ],
      env
    );
    const errMsg = pauseAndTry.stdout.find((m) => m.id === 10);
    assert.equal(errMsg.result.isError, true);
    assert.match(errMsg.result.content[0].text, /Kill-Switch is active/);
    const unpauseMsg = pauseAndTry.stdout.find((m) => m.id === 11);
    assert.equal(unpauseMsg.result.isError, true);
    assert.match(unpauseMsg.result.content[0].text, /cannot unpause/);
  } finally {
    mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
