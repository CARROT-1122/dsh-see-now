import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { spawnPortalFrames } from '../src/portal-capture.js';

function worker(t, code, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-portal-worker-'));
  const workerPath = join(dir, 'worker.cjs');
  writeFileSync(workerPath, code);
  const capture = spawnPortalFrames({
    width: 2, height: 1, pythonPath: process.execPath, workerPath, ...options,
  });
  let finished = false;
  capture.done.then(() => { finished = true; }, () => { finished = true; });
  t.after(async () => {
    if (!finished) capture.stop();
    await capture.done.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return capture;
}

test('等待选屏的时间不计入首帧超时，分段读帧支持尺寸变化', { timeout: 5000 }, async (t) => {
  const frames = [];
  const capture = worker(t, `
    setTimeout(() => {
      console.error('{"ready":true}');
      const data = Buffer.from([0, 0, 0, 3, 1, 2, 3, 0, 0, 0, 6, 4, 5, 6, 7, 8, 9]);
      process.stdout.write(data.subarray(0, 2));
      setTimeout(() => process.stdout.write(data.subarray(2, 6)), 10);
      setTimeout(() => process.stdout.write(data.subarray(6)), 20);
    }, 400);
  `, { firstFrameMs: 150, maxAttempts: 1, onFrame: ({ buf }) => frames.push(buf) });
  assert.equal((await capture.done).frames, 2);
  assert.deepEqual(frames, [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6, 7, 8, 9])]);
});

test('GStreamer 启动后没有帧时重连，并保留最终失败阶段', { timeout: 5000 }, async (t) => {
  let ready = 0;
  const capture = worker(t, `console.error('{"ready":true}'); setInterval(() => {}, 1000);`, {
    firstFrameMs: 100, retryDelayMs: 10, maxAttempts: 2, onReady: () => { ready++; },
  });
  await assert.rejects(capture.done, { message: /GStreamer 启动后.*未收到首帧/ });
  assert.equal(ready, 2);
});

test('重连等待期间停止会结束 done', { timeout: 5000 }, async (t) => {
  let retryScheduled;
  const retrying = new Promise(resolve => { retryScheduled = resolve; });
  const capture = worker(t, `process.exit(3);`, {
    retryDelayMs: 15_000,
    onStderr(line) { if (line.includes('重试 2/3')) retryScheduled(); },
  });
  await retrying;
  capture.stop();
  assert.equal((await capture.done).frames, 0);
});

test('Portal 请求订阅和区域坐标回归', { skip: process.platform !== 'linux' }, () => {
  const script = fileURLToPath(new URL('./portal-worker-regression.py', import.meta.url));
  const result = spawnSync('python3', [script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});
