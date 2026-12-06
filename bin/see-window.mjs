#!/usr/bin/env node
/**
 * see-window.mjs — 手动开 / 关 / 查悬浮窗，以及**一句话推给悬浮窗**。
 *
 * 为什么要有它：插件的悬浮窗只有 `see_now({action:"watch"})` 这一条入口能拉起来。
 * 用户点了右上角 × 之后，如果模型没再调工具，就**再也没有任何办法把它叫回来** ——
 * 只能重启 DSH。issue #2 第 1 条说的就是这件事。
 *
 * ```bash
 * npx dsh-see-window              # 开（已经开着就什么都不做）
 * npx dsh-see-window --force      # 杀掉重开
 * npx dsh-see-window --status     # 只看状态，不动手
 * npx dsh-see-window --close      # 关掉
 * npx dsh-see-window --say "T-5"  # 往窗里说一句（零模型轮次，见 issue #82）
 * npx dsh-see-window --say "..." --src ticker --json
 * ```
 *
 * `--say` 是**外部写入契约**的命令行入口：直接往 `chat.jsonl` 追加一行，不经过模型、
 * 不占会话轮次。窗开着 250ms 内冒气泡（`danmaku` 开着还会飘）。窗没开着也照样写 ——
 * 下次开窗会看到，但**此刻屏幕上没人看得见**，所以退出信息里会直说
 * （`--json` 时是 `delivered: false`）。
 */

import { appendChat, chatFile } from '../src/chat.js';
import { closeWindow, openWindow, pidPath, windowAlive } from '../src/window.js';
import { readFileSync } from 'node:fs';
import { windowConfigPath } from '../src/window.js';

/**
 * 窗是不是被用户藏起来了 —— **只读配置，不调 `windowHidden()`**。
 *
 * `windowHidden()` 带会话语义：`hidden:true` 但 `hiddenBy` 不是自己这个会话时，它判定为
 * "遗留状态"并**顺手把文件改回 `hidden:false`**（那是为了让挂在旧会话上的隐藏状态自愈）。
 * CLI 是个短命进程，从它这儿改配置就等于"第三方写一句话，把用户藏起来的窗给翻出来了"。
 * 第三方要的只是"用户此刻看不看得见"，照着配置读一遍就够。
 */
function hiddenByConfig() {
  try {
    const cfg = JSON.parse(readFileSync(windowConfigPath(process.env), 'utf8'));
    return cfg?.hidden === true;
  } catch {
    return false;
  }
}

const argv = process.argv.slice(2);
const args = new Set(argv);

function say(msg) { process.stdout.write(`${msg}\n`); }
function fail(msg) { process.stderr.write(`${msg}\n`); process.exitCode = 1; }

/** `--flag value` 取值（`--flag=value` 也认）。 */
function value(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag) return argv[i + 1] ?? null;
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
}

if (args.has('--help') || args.has('-h')) {
  say([
    '用法：',
    '  dsh-see-window               开窗（已开就什么都不做）',
    '  dsh-see-window --force       杀掉重开',
    '  dsh-see-window --status      只看状态',
    '  dsh-see-window --close       关窗',
    '  dsh-see-window --say "文本"  往窗里说一句（不经过模型）',
    '       --src <名字>            给这句标个来源（默认 cli），写进 chat.jsonl 的 src 字段',
    '       --role assistant|user   默认 assistant（user = 当成"用户说的"，会叫醒模型）',
    '       --json                  输出机器可读结果',
    '',
    `写入文件：${chatFile()}`,
  ].join('\n'));
  process.exit(0);
}

if (args.has('--say') || argv.some((a) => a.startsWith('--say='))) {
  const text = value('--say');
  if (!text || !String(text).trim()) fail('--say 后面要跟一句话');
  if (process.exitCode) process.exit(process.exitCode);

  const role = String(value('--role') || 'assistant').trim().toLowerCase();
  if (!['assistant', 'user', 'meta'].includes(role)) fail('--role 只能是 assistant / user / meta');
  if (process.exitCode) process.exit(process.exitCode);

  const src = String(value('--src') || 'cli').trim() || 'cli';
  const entry = appendChat(role, text, process.env, { src });
  const alive = windowAlive();
  const hidden = alive && hiddenByConfig();
  const delivered = alive && !hidden;
  if (args.has('--json')) {
    say(JSON.stringify({ ok: Boolean(entry), delivered, alive, hidden: Boolean(hidden), file: chatFile(), entry }));
  } else if (entry) {
    say(`已写入 ${chatFile()}（src=${src}）`);
    if (delivered) {
      say('悬浮窗在跑：这句会在 250ms 内冒泡（开了弹幕还会飘过去）。');
    } else if (hidden) {
      say('悬浮窗在跑但是**藏起来的**：写进去了，用户此刻看不见。');
    } else {
      say('悬浮窗没在跑：写进去了，但**此刻屏幕上没人看得见**；下次开窗会看到。');
    }
    if (role !== 'assistant') say(`（role=${role}：会当成${role === 'user' ? '用户说的，可能叫醒模型' : '状态行，只进标题栏'}）`);
    say('外部写入只写文字、**不发声** —— 要它念出来得让模型用 `say`。');
  }
  // 写失败（权限等）返回 1；写成功但没送达返回 0 —— 调用方要区分"没写进去"和"没人看"
  process.exit(process.exitCode ? 1 : 0);
}

if (args.has('--status') || args.has('-s')) {
  const alive = windowAlive();
  say(alive ? `悬浮窗在跑（pid 文件：${pidPath()}）` : '悬浮窗没在跑');
  process.exit(alive ? 0 : 1);
}

if (args.has('--close') || args.has('-c')) {
  closeWindow();
  say('已关掉悬浮窗');
  process.exit(0);
}

const force = args.has('--force') || args.has('-f');
const r = await openWindow({ force });

if (r.ok) {
  say(r.already ? '悬浮窗已经开着了' : `悬浮窗已打开（${r.python ?? '未知解释器'}）`);
  process.exit(0);
}

// 失败要说清楚"下一步干什么"，不然用户看到的只是"点了没反应"
fail(`开不起来：${r.reason ?? '未知原因'}`);
if (r.reason === 'disabled') {
  fail('环境变量 DSH_SEE_NO_WINDOW=1 把窗口显式关掉了 —— 去掉它再试。');
}
fail('窗口自己的报错会追加到 ~/.dsh/see-now-window.log。');
