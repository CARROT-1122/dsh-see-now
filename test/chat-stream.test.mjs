/**
 * chat-stream.test.mjs — 外部写入契约（issue #82）。
 *
 * 这条契约的价值全在"**别人照着写就能用**"上，所以测的不是内部实现，是三件对外承诺：
 *   ① `src` 能进 `chat.jsonl`，且**不能**借着 `extra` 改掉 `role` / `text` / `at`；
 *   ② CLI 一句话能推进去（`--say`），并能如实回答"用户此刻看不看得见"；
 *   ③ 窗没开的时候**不许**报成"已送达"。
 *
 * 文档：docs/chat-stream.md
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 每个用例自己一个 DSH_HOME，免得并行时互相看见对方的 chat.jsonl */
const freshHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-see-chat-'));
  process.env.DSH_HOME = home;
  return home;
};

const { appendChat, chatFile, appendSpoken } = await import('../src/chat.js');

test('appendChat：`src` 落盘，其它字段不接受外部覆盖', () => {
  freshHome();
  const entry = appendChat('assistant', 'T-5', process.env, { src: 'ticker' });
  assert.equal(entry.role, 'assistant');
  assert.equal(entry.src, 'ticker');

  // `extra` 里塞 role/at/text 也不该生效：那些是本函数自己写的
  const forced = appendChat('assistant', '原文', process.env, {
    role: 'user', text: '被改掉', at: 1, src: 'cli',
  });
  assert.equal(forced.role, 'assistant', '外来 role 不能覆盖');
  assert.equal(forced.text, '原文', '外来 text 不能覆盖');
  assert.ok(forced.at > 1_600_000_000_000, 'at 必须是现在，不是外来值');
  assert.equal(forced.src, 'cli');

  // 不带 src 就不写这个字段（旧写入方/旧窗口不受影响）
  const plain = appendChat('assistant', '没有来源', process.env);
  assert.equal('src' in plain, false);

  const lines = readFileSync(chatFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.role, l.text, l.src]),
    [['assistant', 'T-5', 'ticker'], ['assistant', '原文', 'cli'], ['assistant', '没有来源', undefined]]);
});

test('appendChat：空文本不写盘（半行/空行会把窗口的增量读卡住）', () => {
  freshHome();
  assert.equal(appendChat('assistant', '   ', process.env), null);
  assert.throws(() => readFileSync(chatFile(), 'utf8'), /ENOENT/);
});

test('appendSpoken：`src` 一路带到 chat.jsonl（模型自己说的标 model）', () => {
  freshHome();
  const e = appendSpoken('assistant', '我看一眼', { speak: false, src: 'model' });
  assert.equal(e.src, 'model');
});

test('CLI：`--say --json` 在窗没开时如实报 delivered:false，但照样写进去', () => {
  const home = freshHome();
  const out = execFileSync(process.execPath,
    ['bin/see-window.mjs', '--say', 'T-5 · CLI 写的', '--src', 'cli', '--json'],
    { cwd: join(import.meta.dirname, '..'), env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  const res = JSON.parse(out.trim());
  assert.equal(res.ok, true);
  assert.equal(res.delivered, false, '没窗就不能说"送达"');
  assert.equal(res.alive, false);
  assert.equal(res.entry.src, 'cli');
  assert.equal(res.file, join(home, 'see-now', 'chat.jsonl'));
  const line = JSON.parse(readFileSync(res.file, 'utf8').trim());
  assert.deepEqual([line.role, line.text, line.src], ['assistant', 'T-5 · CLI 写的', 'cli']);
});

test('CLI：窗开着（pid 活着）就是 delivered:true；藏着要区分开', () => {
  const home = freshHome();
  mkdirSync(join(home), { recursive: true });
  writeFileSync(join(home, 'see-now-window.pid'), String(process.pid));
  const run = () => JSON.parse(execFileSync(process.execPath,
    ['bin/see-window.mjs', '--say', 'hi', '--json'],
    { cwd: join(import.meta.dirname, '..'), env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' }).trim());

  assert.equal(run().delivered, true);
  // 藏起来的窗：进程还在，但用户看不见字 —— 这不是送达
  const cfgPath = join(home, 'watch-window.json');
  const cfg = JSON.stringify({ hidden: true });
  writeFileSync(cfgPath, cfg);
  const hidden = run();
  assert.equal(hidden.alive, true);
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.delivered, false);
  // **不许顺手改配置**：CLI 是短命进程，它把 hidden 改回 false 就等于
  // "第三方写一句话，把用户藏起来的窗翻出来了"
  assert.equal(readFileSync(cfgPath, 'utf8'), cfg, 'CLI 只读配置，不能写回去');
});
