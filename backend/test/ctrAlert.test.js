const test = require('node:test');
const assert = require('node:assert');
const { ctrDropAlert } = require('../src/services/healthService');

const day = (i) => new Date(Date.now() - 3 * 3600e3 - i * 864e5).toISOString().slice(0, 10);
function series(recentImp, recentClk, baseImp, baseClk) {
  const imp = {}, clk = {};
  for (let i = 1; i <= 14; i++) {
    imp[day(i)] = i <= 3 ? recentImp : baseImp;
    clk[day(i)] = i <= 3 ? recentClk : baseClk;
  }
  return [imp, clk];
}

test('CTR: avisa quando cai 35% ou mais com volume', () => {
  const [imp, clk] = series(2000, 20, 2000, 40); // 1% vs 2%
  const out = ctrDropAlert('meta', imp, clk);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].type, 'ctr');
  assert.match(out[0].title, /CTR caiu 50%/);
  assert.match(out[0].detail, /1,00%/);
});

test('CTR: não avisa com queda pequena', () => {
  const [imp, clk] = series(2000, 32, 2000, 40);
  assert.deepStrictEqual(ctrDropAlert('meta', imp, clk), []);
});

test('CTR: não avisa com pouco volume', () => {
  const [imp, clk] = series(200, 1, 300, 10);
  assert.deepStrictEqual(ctrDropAlert('meta', imp, clk), []);
});
