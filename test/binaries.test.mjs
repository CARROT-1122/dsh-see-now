/**
 * binaries.js —— 找不到 ffmpeg 时的那句话（issue #79）。
 *
 * 报告人只看到「DSH 找不到 ffmpeg.exe」，而 README 里"缺 ffmpeg 不影响采集"那行
 * 其实只属于 Linux 的 Wayland portal 链。所以这里的断言不是"文案好看"，
 * 而是**必须能照着做**：找过的路径要点名，装法要按平台给。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { missingFfmpegHint, resolveFfmpeg } from '../src/binaries.js';

test('resolveFfmpeg 没命中时把找过的候选都带出来', () => {
  const env = { DSH_HOME: 'C:/nope-dsh' };
  const r = resolveFfmpeg({ env, platform: 'win32' });
  assert.equal(r.source, 'PATH');
  assert.equal(r.path, 'ffmpeg.exe');
  assert.ok(Array.isArray(r.searched) && r.searched.length >= 2, 'searched 至少要有两个默认位置');
  assert.ok(r.searched.every((p) => p.includes('ffmpeg.exe')), '候选里必须是可执行文件名');
});

test('显式配置时只报那一条，不去别的地方偷偷找', () => {
  const r = resolveFfmpeg({ env: { DSH_FFMPEG_PATH: 'D:/x/ffmpeg.exe' }, platform: 'win32' });
  assert.equal(r.source, 'env');
  assert.deepEqual(r.searched, ['D:/x/ffmpeg.exe']);
});

test('提示里点名两条默认路径 + 平台装法', () => {
  const win = missingFfmpegHint({ env: { DSH_HOME: 'C:/nope-dsh' }, platform: 'win32' });
  assert.match(win, /ffmpeg\.exe/);
  assert.match(win, /tools[\\/]ffmpeg[\\/]bin/, '要写出 ~/.dsh/tools/ffmpeg/bin 这个位置');
  assert.match(win, /DSH_FFMPEG_PATH/);
  assert.match(win, /winget|PATH/, 'Windows 要给出装法');

  const mac = missingFfmpegHint({ env: { DSH_HOME: '/nope' }, platform: 'darwin' });
  assert.match(mac, /brew install ffmpeg/);

  // 一句话里不能出现"不影响采集"这类会让人以为可以不装的说法
  for (const h of [win, mac]) assert.doesNotMatch(h, /不受影响/);
});
