// Usage: npm run build && npm start -- -p 3200; then: node scripts/e2e-blink-wallet.cjs <success|reject|denied|expire|onchain> [base]
// Needs playwright (NODE_PATH=$(npm root -g)). Fake wallet-standard wallet + mocked devnet RPC: nothing is signed or sent for real.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain Node script, run with node
const { chromium } = require('playwright');
const MODE = process.argv[2];
const B = (process.argv[3] || 'http://localhost:3200').replace(/\/$/, '');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage();
  await p.addInitScript((mode) => {
    const bs58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const pk = new Uint8Array(32).map((_, i) => i + 1);
    function enc(bytes){let n=0n;for(const x of bytes)n=n*256n+BigInt(x);let s='';while(n>0n){s=bs58[Number(n%58n)]+s;n/=58n;}for(const x of bytes){if(x===0)s='1'+s;else break;}return s;}
    const account = { address: enc(pk), publicKey: pk, chains: ['solana:devnet'], features: ['solana:signAndSendTransaction'] };
    const wallet = {
      version: '1.0.0', name: 'FakeWallet', icon: 'data:image/svg+xml;base64,PHN2Zy8+', chains: ['solana:devnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => { wallet.accounts = [account]; return { accounts: [account] }; } },
        'standard:disconnect': { version: '1.0.0', disconnect: async () => {} },
        'standard:events': { version: '1.0.0', on: () => () => {} },
        'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], signAndSendTransaction: async () => {
          window.__sent = (window.__sent||0)+1;
          if (mode === 'reject') throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
          if (mode === 'denied') throw new Error('RPC node returned 403: access denied (rate limited)');
          return [{ signature: new Uint8Array(64).fill(7) }];
        } },
      },
    };
    const reg = (api) => api.register(wallet);
    window.addEventListener('wallet-standard:app-ready', (e) => reg(e.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: reg }));
  }, MODE);
  await p.route(/devnet\.solana\.com|api\.devnet/, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const one = (m) => { const r = { jsonrpc: '2.0', id: m.id };
      if (m.method === 'getGenesisHash') r.result = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
      else if (m.method === 'getLatestBlockhash') r.result = { context: { slot: 1 }, value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 10 } };
      else if (m.method === 'getBlockHeight') r.result = MODE === 'expire' ? 999 : 1;
      else if (m.method === 'getSignatureStatuses') r.result = { context: { slot: 1 }, value: [MODE === 'expire' ? null : { slot: 1, confirmations: 1, err: MODE === 'onchain' ? { InstructionError: [0, { Custom: 1 }] } : null, confirmationStatus: 'confirmed' }] };
      else r.result = null; return r; };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
  });
  await p.goto(B + '/blink', { waitUntil: 'networkidle' });
  await p.getByTestId('blink-card').waitFor({ timeout: 60000 });
  await p.getByTestId('blink-action').click(); // opens wallet modal
  await p.getByRole('button', { name: /FakeWallet/ }).first().click();
  await p.waitForTimeout(1500);
  await p.getByTestId('blink-action').click();
  await p.locator('[data-testid=blink-done],[data-testid=blink-sent],[data-testid=blink-tx-error]').first().waitFor({ timeout: 90000 });
  for (const id of ['blink-done','blink-sent','blink-tx-error']) { const l = p.getByTestId(id); if (await l.count()) console.log(MODE, id, '|', (await l.innerText()).replace(/\s+/g,' ').slice(0,260)); }
  console.log(MODE, 'sent calls', await p.evaluate(() => window.__sent||0));
  await b.close();
})().catch(e => { console.error(MODE, 'ERR', e.message.split('\n')[0]); process.exit(1); });
