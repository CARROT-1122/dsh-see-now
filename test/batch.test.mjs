/**
 * batchReady —— 攒批什么时候该叫（issue #77 第 4 条）。
 *
 * 报告人的四条里，这一条是纯逻辑，不碰采集也不碰窗口，所以抽成纯函数直接咬。
 * 原来的判据只有 `pending >= wakeBatch` 一个出口，两个毛病都能对上代码：
 *   ① 静止画面要 45~90 秒才凑够 3 张 —— 用户点开始是想"现在看看"；
 *   ② `queueDepth === batch`，从叫醒到 peek 那 1~3 秒里还在出新图，会把等着被取的那批挤掉。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { batchReady } from '../src/loop.js';

test('wakeBatch=1 就是原来的行为：有一张就叫', () => {
  assert.deepEqual(batchReady({ pending: 1, batch: 1, maxWaitMs: 15_000, sheets: 9 }), { ready: true, why: 'batch' });
  assert.deepEqual(batchReady({ pending: 3, batch: 1, sheets: 9 }), { ready: true, why: 'batch' });
});

test('攒不够张数就不叫（这是省钱的前提）', () => {
  assert.deepEqual(batchReady({ pending: 2, batch: 3, maxWaitMs: 15_000, queuedMs: 1_000, sheets: 5 }), { ready: false, why: null });
  assert.deepEqual(batchReady({ pending: 1, batch: 4, maxWaitMs: 15_000, queuedMs: 14_999, sheets: 7 }), { ready: false, why: null });
});

test('第二个出口：最老那张排够了就交，不等凑够张数', () => {
  assert.deepEqual(batchReady({ pending: 2, batch: 3, maxWaitMs: 15_000, queuedMs: 15_000, sheets: 5 }), { ready: true, why: 'timeout' });
  assert.deepEqual(batchReady({ pending: 1, batch: 3, maxWaitMs: 8_000, queuedMs: 8_001, sheets: 5 }), { ready: true, why: 'timeout' });
});

test('batchMaxWaitMs=0 时第二个出口关掉，退回只按张数', () => {
  assert.deepEqual(batchReady({ pending: 2, batch: 3, maxWaitMs: 0, queuedMs: 999_999, sheets: 5 }), { ready: false, why: null });
});

test('第三个出口：本轮第一张直通（第一次出图不该被攒批压住）', () => {
  assert.deepEqual(batchReady({ pending: 1, batch: 3, maxWaitMs: 15_000, queuedMs: 0, sheets: 1 }), { ready: true, why: 'first' });
  // 已经出过更早的图（sheets>1）就不再直通 —— 否则等于每张都叫
  assert.deepEqual(batchReady({ pending: 1, batch: 3, maxWaitMs: 15_000, queuedMs: 500, sheets: 2 }), { ready: false, why: null });
});

test('队列空就是空，直通也不能凭空叫醒', () => {
  assert.deepEqual(batchReady({ pending: 0, batch: 3, maxWaitMs: 15_000, queuedMs: 0, sheets: 0 }), { ready: false, why: null });
  assert.deepEqual(batchReady({ pending: 0, batch: 1, sheets: 1 }), { ready: false, why: null });
});

test('坏参数不至于把循环弄崩（undefined / 负数 / 字符串）', () => {
  assert.equal(batchReady().ready, false);
  assert.equal(batchReady({ pending: -1, batch: -3 }).ready, false);
  assert.equal(batchReady({ pending: '2', batch: '3', maxWaitMs: '1000', queuedMs: '2000', sheets: '9' }).why, 'timeout');
  assert.equal(batchReady({ pending: 1, batch: 3, maxWaitMs: 15_000, queuedMs: NaN, sheets: 9 }).ready, false);
});
