/**
 * portal-capture.js — Linux 的屏幕帧源：xdg-desktop-portal ScreenCast + PipeWire。
 *
 * 为什么不走 ffmpeg：Linux 上 ffmpeg 只有 x11grab（XWayland 的根窗口里没有原生
 * Wayland 窗口，抓到的是空的）和 kmsgrab（要 DRM master / root）。Wayland 下正确
 * 的路子是 portal 的 ScreenCast：一次授权 → 拿到 PipeWire 节点 → 连续收流。
 *
 * 和 `spawnFrames()`（ffmpeg）的**契约完全一致**：
 *   - 出参都是 `{ done, stop }`
 *   - `done` resolve `{ frames, ms, code, ended? }`，reject 的 error 带 `errorInfo`
 *   - 逐帧回调 `onFrame({ i, t, buf })`，`buf` 是 `width*height*3` 的 rgb24
 * 所以 runner 只需要在 spawn 那一个点上分叉，上游的判帧/拼图一行都不用改。
 *
 * worker 是 `portal_stream.py`（portal 握手 + gst 收流），它只干两件事：把帧写到
 * stdout、把日志和握手结果写到 stderr。这里负责切帧、背压、重连、错误分类和生命周期。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const WORKER = fileURLToPath(new URL('./portal_stream.py', import.meta.url));

/**
 * 上一次停采集的时刻（模块级）。
 *
 * KDE 的 portal 在「刚关掉的会话还没彻底回收」时接受新的 Start，会握手成功但一帧
 * 都不来 —— 实测 stop 后立刻换个 region/quality 再 watch，十次里能中三四次。
 * 隔 4 秒再开会话就正常。所以新采集在旧采集停掉后至少等 `RESTART_SETTLE_MS`。
 */
let lastStopAt = 0;
const RESTART_SETTLE_MS = 1500;

/** 按发行版给出装包命令 —— 提示写死成 pacman 在 Ubuntu 上等于没写。 */
export function installHint() {
  const has = (bin) => {
    try { return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0; } catch { return false; }
  };
  if (has('pacman')) return 'pacman -S python-gobject gstreamer gst-plugins-base-libs gst-plugins-good gst-plugin-pipewire';
  if (has('apt')) return 'sudo apt install python3-gi gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-pipewire';
  if (has('dnf')) return 'sudo dnf install python3-gobject gstreamer1-plugins-base gstreamer1-plugins-good pipewire-gstreamer';
  if (has('zypper')) return 'sudo zypper install python3-gobject gstreamer gstreamer-plugins-base gstreamer-plugins-good pipewire-gstreamer';
  return '装上 python-gobject / gstreamer / gst-plugin-pipewire（发行版各自的包名）';
}

/** 依赖缺失时给一句能照做的话（和 capture.js 的 CAPTURE_HINTS 同一个用途）。 */
export const PORTAL_HINTS = Object.freeze({
  'dependency-missing': 'Linux 屏幕采集要 python-gobject + gstreamer + gst-plugin-pipewire：'
    + installHint(),
  // #68：容器 / proot / SSH 里根本没有图形会话。**装包是没用的** ——
  // 之前这条被归到 dependency-missing，issue 里那位用户把 python3-gi、gstreamer、
  // pipewire 全装齐了还在被劝"去装包"。
  'no-desktop-session': '这台机器没有图形会话（无 X11/Wayland、无 D-Bus session bus、'
    + '无 xdg-desktop-portal），portal 采集起不来。**装包解决不了，该装的你已经装了。**'
    + '常见于 proot / 容器 / SSH 无图形环境。换一个有桌面的会话跑，'
    + '或者改用 source:"file" 看本地视频 / 手机端 see-on-phone 拍屏。',
  'permission-denied': '用户取消了选屏或桌面拒绝了共享。需要采集时再打开选屏框并允许共享。',
  'portal-unavailable': '当前桌面会话没有可用的 ScreenCast 后端。检查 xdg-desktop-portal '
    + '和桌面对应的后端（如 KDE、GNOME、Hyprland 或 wlroots）。',
  'handshake-failed': 'Portal 握手失败。查看 lastError 中的方法名以及桌面 Portal 的日志。',
  'selection-timeout': '等待选择共享显示器超时。需要采集时重新选择显示器并确认。',
  'invalid-region': '区域与当前采集流不匹配。重新框选区域，或清除已保存的区域。',
  'capture-failed': '共享中断：用户点了"停止共享"、显示器休眠、或 KWin 重启过。'
    + '已经自动重连过还是失败 —— 下一次 watch 会再试；一直失败就看 xdg-desktop-portal '
    + '是否在跑（systemctl --user status xdg-desktop-portal）。',
});

/**
 * 找 **worker** 用的 python。
 *
 * worker 只需要 PyGObject（`gi`），它装在**系统** python 里；而 `DSH_SEE_PYTHON` 的典型用途是
 * 指到一个装了 PySide6 的 venv（指示框要 PySide6）。两者共用同一个解释器时，
 * venv 里没有 `gi`，worker 一启动就 `No module named 'gi'` —— 采集直接挂。
 *
 * 所以这里默认固定系统 `python3`；确实要换，用专门的 `DSH_SEE_WORKER_PYTHON`。
 */
export function resolveWorkerPython({ env = process.env } = {}) {
  const explicit = env.DSH_SEE_WORKER_PYTHON;
  if (explicit) return explicit;
  return 'python3';
}

/**
 * 找 python（**指示框**用）：`DSH_PYTHON_PATH` / `DSH_SEE_PYTHON` 显式指定优先，其次 `python3`。
 *
 * 注意它**不**用于采集 worker —— 见 `resolveWorkerPython()`。
 */
export function resolvePython({ env = process.env } = {}) {
  const explicit = env.DSH_PYTHON_PATH || env.DSH_SEE_PYTHON;
  if (explicit) return explicit;
  return 'python3';
}

/**
 * 退出码 + stderr → 错误分类。worker 的约定在 portal_stream.py 文件头。
 * **导出只为测试**（`test/portal-error.test.mjs`），别在别处当公共 API 用。
 */
export function classify(code, stderrTail) {
  const tail = String(stderrTail ?? '');
  /**
   * **先判"没有图形会话"**（#68）。worker 里 `gi` 抛未捕获异常时 python 也是退 1，
   * 跟"缺依赖"撞在同一个码上，但两句提示完全相反：一个是"去装包"，一个是"装了也没用"。
   *
   * 特征都是实测到的原文：
   *   `gi.repository.GLib.GError: Cannot autolaunch D-Bus without X11 $DISPLAY (0)`
   *   （proot / 容器 / SSH 无图形环境）
   * 这条要排在 `code === 1` 前面，否则永远进不来。
   */
  if (code === 7 || /autolaunch D-Bus|without X11 \$DISPLAY|cannot open display|Unable to init server|XDG_RUNTIME_DIR.{0,24}not set/i
    .test(tail)) {
    return 'no-desktop-session';
  }
  if (code === 8) return 'selection-timeout';
  if (code === 6) return 'portal-unavailable';
  if (code === 5) return 'invalid-region';
  if (code === 1 || /python3-gi|gst-inspect|module named 'gi'|no element ["']/i.test(tail)) {
    return 'dependency-missing';
  }
  if (code === 2 || /用户.*取消|cancelled by (the )?user/i.test(tail)) return 'permission-denied';
  if (code === 4) return 'handshake-failed';
  return 'capture-failed';
}

/**
 * 起一个 portal 采集进程（带重连）。
 *
 * 重连：worker 用退出码 3/4 表示"流断了 / 握手失败"（用户点了停止共享、显示器休眠、
 * KWin 重启、portal 一时没响应）。这些都是**可恢复**的，而 see-now 的语义是"陪着看"，
 * 断一次就把整条 watch 判死太脆。所以这里在内部重开 worker 最多 `maxAttempts` 次，
 * 帧序号和回调照旧往下走；只有重连也用完了才 reject。
 *
 * 退出码 1/2（缺依赖 / 用户拒绝授权）**不重连** —— 那是要用户动手的事，重试只会刷屏。
 *
 * @returns {{done: Promise<{frames:number, ms:number, code:number|null}>, stop: () => void}}
 */
export function spawnPortalFrames({
  width, height, fps = 12,
  pythonPath = resolveWorkerPython(),
  workerPath = WORKER,
  // 指示框裁剪：{logicalWidth, logicalHeight, edge, top}（全是**逻辑像素**）
  crop = null,
  /**
   * 只看一块：{x,y,w,h}，坐标是**采集流坐标系**（portal `Start` 报的 size，不是屏幕物理像素）。
   *
   * 实测两套坐标（同一台 2560×1600 屏、KDE Wayland）：
   *   缩放 125% → 流 2048×1280 ↔ 物理 2560×1600（×1.25）
   *   缩放 150% → 流 1707×1067 ↔ 物理 2560×1600（×1.5）
   * GNOME/X11 100%（1280×800）两者相同（×1.0）。比例**不保证整数**，取框窗那边按 x/y
   * 各自换算后再夹回流范围（见 `pick_region.py: scale_rect`）。
   */
  region = null,
  // worker 报到时回调一次：{stream_width, stream_height, region, node}
  onReady = null,
  onFrame, onStderr = null, onFirst = null,
  stderrLimit = 4000,
  maxAttempts = 3,
  retryDelayMs = 800,
  // 多久还没出第一帧就当成"卡住了"重开一次（portal 偶尔会握手成功但不出帧）
  firstFrameMs = 12000,
} = {}) {
  if (!existsSync(workerPath)) throw new Error(`portal worker 不见了：${workerPath}`);
  const t0 = Date.now();

  let child = null;
  let n = 0;
  let err = '';
  let stopping = false;
  let attempt = 0;
  let retryTimer = null;
  let firstTimer = null;
  let resolveDone;
  const requested = { width, height, fps, crop, region };
  let maxFrameBytes = width * height * 3;

  const clearTimers = () => {
    clearTimeout(retryTimer);
    clearTimeout(firstTimer);
    retryTimer = null;
    firstTimer = null;
  };

  const stopped = (code = null) => ({ frames: n, ms: Date.now() - t0, code });

  const terminate = (worker) => {
    worker.stdin.end();
    worker.kill('SIGTERM');
    // 允许 Gst 退出并让 worker 调用 Session.Close，超时后再强制结束。
    const fallback = setTimeout(() => worker.kill('SIGKILL'), 3500);
    fallback.unref?.();
    worker.once('close', () => clearTimeout(fallback));
  };

  const deliver = (buf) => {
    const i = n;
    n += 1;
    if (i === 0) onFirst?.(Date.now() - t0);
    onFrame?.({ i, t: i / fps, buf });
  };

  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    const settle = (error, code = null) => {
      clearTimers();
      if (error) reject(error);
      else resolve(stopped(code));
    };

    const failure = (code, signal, reason = null) => {
      const stderrTail = err.trim().slice(-1000) || null;
      const category = classify(code, stderrTail);
      const detail = err.trim().split('\n').slice(-3).join(' ') || '无 stderr';
      const summary = reason ?? `Portal 采集退出（${code ?? signal}，已收到 ${n} 帧）`;
      const error = new Error(`${summary}。${detail}`);
      error.code = code;
      error.stderrTail = stderrTail;
      error.errorInfo = { category, stage: 'exit', code, signal, stderrTail };
      const hint = PORTAL_HINTS[category];
      if (hint) error.message += `\n  ↳ ${hint}`;
      return error;
    };

    const launch = () => {
      attempt += 1;
      err = '';
      const { width, height, fps, crop, region } = requested;
      const c = spawn(pythonPath, [
        workerPath,
        '--fps', String(fps),
        '--width', String(width),
        '--height', String(height),
        ...(crop ? ['--logical-width', String(crop.logicalWidth ?? 0),
          '--logical-height', String(crop.logicalHeight ?? 0),
          '--edge', String(crop.edge ?? 0),
          '--top-band', String(crop.top ?? 0)] : []),
        ...(region ? ['--region', `${region.x},${region.y},${region.w},${region.h}`] : []),
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      child = c;

      let receivedFrame = false;
      let firstFrameTimedOut = false;
      let invalidFrame = false;
      const header = Buffer.allocUnsafe(4);
      let headerBytes = 0;
      let frame = null;
      let frameBytes = 0;
      c.stdout.on('data', (chunk) => {
        let offset = 0;
        while (!stopping && !invalidFrame && offset < chunk.length) {
          if (!frame) {
            const bytes = Math.min(header.length - headerBytes, chunk.length - offset);
            chunk.copy(header, headerBytes, offset, offset + bytes);
            headerBytes += bytes;
            offset += bytes;
            if (headerBytes < header.length) break;
            const length = header.readUInt32BE(0);
            if (length === 0 || length > maxFrameBytes) {
              invalidFrame = true;
              terminate(c);
              break;
            }
            frame = Buffer.allocUnsafe(length);
            headerBytes = 0;
            frameBytes = 0;
          }
          // 管道分片往往远小于一帧。每段直接写入最终缓冲区，避免反复复制整帧前缀。
          const bytes = Math.min(frame.length - frameBytes, chunk.length - offset);
          chunk.copy(frame, frameBytes, offset, offset + bytes);
          frameBytes += bytes;
          offset += bytes;
          if (frameBytes === frame.length) {
            receivedFrame = true;
            clearTimeout(firstTimer);
            const complete = frame;
            frame = null;
            deliver(complete);
          }
        }
      });

      const rl = readline.createInterface({ input: c.stderr });
      rl.on('line', (line) => {
        err = `${err}${line}\n`.slice(-stderrLimit);
        let info;
        if (line.startsWith('{')) {
          try { info = JSON.parse(line); } catch { /* 普通日志 */ }
        }
        if (info?.ready && !stopping) {
          // 用户选屏走 worker 自己的超时。只有 Gst 已启动才开始等首帧。
          if (!receivedFrame) {
            firstTimer = setTimeout(() => {
              firstFrameTimedOut = true;
              terminate(c);
            }, firstFrameMs);
            firstTimer.unref?.();
          }
          onReady?.(info);
        }
        onStderr?.(line);
      });
      c.stdin.on('error', (e) => {
        if (e.code !== 'EPIPE' && !stopping) onStderr?.(`[portal] 更新管道失败：${e.message}`);
      });

      c.on('error', (e) => {
        // 最常见的是 python 不在 PATH（ENOENT）
        e.errorInfo = {
          category: e?.code === 'ENOENT' ? 'dependency-missing' : 'capture-failed',
          stage: 'spawn', code: e?.code ?? null, signal: null, stderrTail: err.trim().slice(-1000) || null,
        };
        if (e?.code === 'ENOENT') e.message = `找不到 python（${pythonPath}）：${e.message}`;
        settle(e);
      });

      c.on('close', (code, signal) => {
        if (child !== c) return;
        child = null;
        clearTimeout(firstTimer);
        if (stopping) { settle(null); return; }
        if (invalidFrame) { settle(failure(code, signal, 'Portal worker 返回了无效的帧长度')); return; }
        if (firstFrameTimedOut || code === 3 || code === 4) {
          const reason = firstFrameTimedOut
            ? `GStreamer 启动后 ${Math.round(firstFrameMs / 1000)} 秒未收到首帧`
            : `Portal 采集中断（exit ${code}）`;
          if (attempt < maxAttempts) {
            retryTimer = setTimeout(() => { retryTimer = null; launch(); }, retryDelayMs);
            onStderr?.(`[portal] ${reason}，重试 ${attempt + 1}/${maxAttempts}`);
          } else {
            settle(failure(code, signal, firstFrameTimedOut ? reason : null));
          }
          return;
        }
        if (code === 0) settle(null, code);
        else settle(failure(code, signal));
      });
    };

    // 刚停过就先等一会儿：给 portal 时间回收上一个会话
    const delayMs = Math.max(0, RESTART_SETTLE_MS - (Date.now() - lastStopAt));
    if (delayMs > 0) {
      onStderr?.(`[portal] 上一次采集刚停，等 ${delayMs}ms 再开新会话`);
      retryTimer = setTimeout(() => { retryTimer = null; launch(); }, delayMs);
    } else {
      launch();
    }
  });

  return {
    done,
    /**
     * 热更新：只让 worker 重开 gst，**不重开 portal 会话**。
     *
     * 这里把 Node 侧的形状翻成 worker 的线格式（`crop` 对象 → 扁平的
     * logical_width/edge/top_band，`region` 对象 → [x,y,w,h]），免得两边各记一套。
     */
    update({ width, height, fps, region, crop } = {}) {
      const c = child;
      if (stopping || !c?.stdin.writable) return false;
      const msg = { cmd: 'update' };
      if (width) msg.width = width;
      if (height) msg.height = height;
      if (fps) msg.fps = fps;
      msg.region = region ? [region.x, region.y, region.w, region.h] : null;
      if (crop && crop.logicalWidth) {
        msg.logical_width = crop.logicalWidth;
        msg.logical_height = crop.logicalHeight;
        msg.edge = crop.edge;
        msg.top_band = crop.top;
      } else {
        msg.edge = 0;
        msg.top_band = 0;
      }
      try {
        c.stdin.write(`${JSON.stringify(msg)}\n`);
        Object.assign(requested, {
          width: width ?? requested.width,
          height: height ?? requested.height,
          fps: fps ?? requested.fps,
          region,
          crop,
        });
        maxFrameBytes = Math.max(maxFrameBytes, requested.width * requested.height * 3);
        return true;
      } catch {
        return false;
      }
    },
    stop() {
      if (stopping) return;
      stopping = true;
      lastStopAt = Date.now();
      clearTimers();
      // **不要把 child 置空**：close 回调靠 `child === c` 判断这一条是不是当前进程，
      // 置空会让它提前 return，`done` 永远不 settle（teardown 就吊死在这里）。
      const c = child;
      if (!c) { resolveDone(stopped()); return; }
      terminate(c);
    },
  };
}
