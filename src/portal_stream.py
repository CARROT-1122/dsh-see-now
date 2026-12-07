#!/usr/bin/env python3
"""
portal_stream.py — Linux（KDE/GNOME Wayland 与 X11 均可）屏幕采集 worker。

流程：xdg-desktop-portal ScreenCast 握手（一次）→ pipewiresrc 连续收流
      → 限帧 / 缩放 / 转 rgb24 → 写到 stdout（每帧 width*height*3 字节）。

stdout 只放帧；日志和握手结果都走 stderr。
stderr 在 GStreamer 启动后写出 ready JSON。stdout 每帧以 4 字节大端长度开头。

退出码约定（父进程 portal-capture.js 按它分类报错）：
  0  被父进程正常停止（SIGTERM / 父进程死掉）
  1  依赖缺失（python3-gi / gstreamer / gst-plugin-pipewire）
  2  用户取消或拒绝了选屏授权
  3  流中断（gst 自己退出：用户点了"停止共享"、显示器休眠、KWin 重启）
  4  portal 握手失败 / 超时
  5  区域无效
  6  ScreenCast 后端不可用
  7  无会话 D-Bus
  8  等待用户选屏超时

授权：首次运行桌面会弹一次选屏框；返回的 restore_token 存在
~/.dsh/see-now/portal-token.json，之后不再弹。
"""

import argparse
import json
import os
import secrets
import select
import signal
import struct
import subprocess
import sys
import threading

PORTAL = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
SCREENCAST = "org.freedesktop.portal.ScreenCast"
TOKEN_PATH = os.path.expanduser("~/.dsh/see-now/portal-token.json")

SOURCE_MONITOR = 1        # SelectSources types: 1 = 整个显示器
PERSIST_PERMANENT = 2     # persist_mode: 2 = 授权永久保留（配合 restore_token）


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def fail(code, msg):
    log(f"[portal] ERROR {msg}")
    sys.exit(code)


def token(prefix):
    """portal 的 handle_token 必须是合法 object path 片段。"""
    return f"{prefix}_{secrets.token_hex(8)}"


def die_with_parent():
    """父进程（node）没了就跟着退出，避免留下孤儿 gst / portal 会话。"""
    try:
        import ctypes
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        libc.prctl(1, signal.SIGKILL)      # PR_SET_PDEATHSIG = 1
    except Exception:
        pass
    if os.getppid() == 1:
        sys.exit(0)


def load_token():
    try:
        with open(TOKEN_PATH, "r", encoding="utf-8") as fh:
            return json.load(fh).get("restore_token")
    except (OSError, ValueError):
        return None


def save_token(value):
    if not value:
        return
    try:
        os.makedirs(os.path.dirname(TOKEN_PATH), exist_ok=True)
        with open(TOKEN_PATH, "w", encoding="utf-8") as fh:
            json.dump({"restore_token": value}, fh)
        os.chmod(TOKEN_PATH, 0o600)
    except OSError as e:
        # 存不下只是"下次还要再弹一次框"，不该让采集失败
        log(f"[portal] 保存 restore_token 失败: {e}")


class Portal:
    def __init__(self, GLib, Gio):
        self.GLib = GLib
        self.Gio = Gio
        try:
            self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        except GLib.Error as e:
            fail(7, f"连不上桌面会话的 D-Bus: {e.message}")
        self.sender = self.bus.get_unique_name()[1:].replace(".", "_")
        self.loop = GLib.MainLoop()

    def get_property(self, name):
        # 直接请求属性可以唤醒按需启动的服务，也能确认它确实提供 ScreenCast。
        try:
            reply = self.bus.call_sync(
                PORTAL, PORTAL_PATH, "org.freedesktop.DBus.Properties", "Get",
                self.GLib.Variant("(ss)", (SCREENCAST, name)),
                self.GLib.VariantType.new("(v)"), self.Gio.DBusCallFlags.NONE, 5000, None,
            )
            return reply.unpack()[0]
        except self.GLib.Error as e:
            remote = self.Gio.DBusError.get_remote_error(e)
            if remote in {
                "org.freedesktop.DBus.Error.ServiceUnknown",
                "org.freedesktop.DBus.Error.NameHasNoOwner",
                "org.freedesktop.DBus.Error.UnknownInterface",
                "org.freedesktop.DBus.Error.UnknownMethod",
                "org.freedesktop.DBus.Error.UnknownProperty",
                "org.freedesktop.DBus.Error.InvalidArgs",
            }:
                fail(6, f"ScreenCast.{name} 不可用: {e.message}")
            fail(4, f"读取 ScreenCast.{name} 失败: {e.message}")

    def open_pipewire_remote(self, session):
        GLib, Gio = self.GLib, self.Gio
        try:
            reply, fds = self.bus.call_with_unix_fd_list_sync(
                PORTAL, PORTAL_PATH, SCREENCAST, "OpenPipeWireRemote",
                GLib.Variant("(oa{sv})", (session, {})),
                GLib.VariantType.new("(h)"),
                Gio.DBusCallFlags.NONE, 5000, None, None,
            )
            if fds is not None:
                return fds.get(reply.unpack()[0])
        except GLib.Error as e:
            fail(4, f"OpenPipeWireRemote 失败: {e.message}")
        fail(4, "OpenPipeWireRemote 没有返回文件描述符")

    def call(self, method, signature, args=(), options=None, timeout=300):
        """调一个返回 (o) request handle 的 portal 方法，阻塞等 Response 信号。"""
        GLib, Gio = self.GLib, self.Gio
        req_token = token(method.lower())
        request_options = dict(options or {}, handle_token=GLib.Variant("s", req_token))
        params = GLib.Variant(signature, (*args, request_options))
        path = f"/org/freedesktop/portal/desktop/request/{self.sender}/{req_token}"
        box = {"done": False, "code": None, "results": None, "error": None}

        def on_response(_conn, _sender, _obj, _iface, _sig, prm):
            code, results = prm.unpack()
            box.update(done=True, code=code, results=results)
            self.loop.quit()

        sub = self.bus.signal_subscribe(
            PORTAL, "org.freedesktop.portal.Request", "Response", path, None,
            Gio.DBusSignalFlags.NO_MATCH_RULE, on_response,
        )

        def on_timeout():
            box["error"] = "timeout"
            self.loop.quit()
            return False

        timer = GLib.timeout_add_seconds(timeout, on_timeout)
        try:
            ret = self.bus.call_sync(
                PORTAL, PORTAL_PATH, SCREENCAST, method, params,
                GLib.VariantType.new("(o)"), Gio.DBusCallFlags.NONE, 5000, None,
            )
            returned = ret.unpack()[0]
        except GLib.Error as e:
            self.bus.signal_unsubscribe(sub)
            GLib.source_remove(timer)
            fail(4, f"{method} 调用失败: {e.message}")

        # 有的 portal 会改写 request handle：以返回值为准重新订阅
        if returned != path:
            self.bus.signal_unsubscribe(sub)
            sub = self.bus.signal_subscribe(
                PORTAL, "org.freedesktop.portal.Request", "Response", returned, None,
                Gio.DBusSignalFlags.NO_MATCH_RULE, on_response,
            )
        self.loop.run()
        # 超时那条路是 on_timeout 自己把 source 移除的，这里再删会刷一条 GLib 警告
        if not box["error"]:
            GLib.source_remove(timer)
        self.bus.signal_unsubscribe(sub)

        if box["error"]:
            if method == "Start":
                fail(8, f"等待 Portal 选屏超时（{timeout}s）")
            fail(4, f"{method} 超时（{timeout}s）：portal 没有响应 —— "
                    "多半是没有图形会话（在 SSH / 服务器里跑），或者桌面后端没起。")
        if box["code"] != 0:
            # code 1 = 用户取消，2 = 其它失败
            fail(2 if box["code"] == 1 else 4, f"{method} 被拒绝（Response code={box['code']}）")
        return box["results"] or {}


def close_session(p, session):
    """尽力关掉 portal 会话（org.freedesktop.portal.Session.Close）。

    不关的话 GNOME 的 portal 会把会话留在表里，后续 CreateSession 可能一直不返回。
    失败无所谓：进程退出时 D-Bus 连接断开，大多数实现也会回收。
    """
    try:
        p.bus.call_sync(
            PORTAL, str(session), "org.freedesktop.portal.Session", "Close", None,
            p.GLib.VariantType.new("()"), p.Gio.DBusCallFlags.NONE, 2000, None,
        )
        log("[portal] 会话已关闭")
    except Exception as e:      # noqa: BLE001 —— 关不掉不能影响退出
        log(f"[portal] 关闭会话失败（忽略）：{e}")


def check_deps():
    try:
        import gi
        gi.require_version("Gio", "2.0")
        from gi.repository import Gio, GLib
    except Exception as e:
        log(f"[portal] python3-gi 不可用: {e}")
        fail(1, "缺 python-gobject（pacman -S python-gobject）")
    try:
        out = subprocess.run(
            ["gst-inspect-1.0", "pipewiresrc"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10,
        )
        if out.returncode != 0:
            fail(1, "gst 里没有 pipewiresrc（pacman -S gst-plugin-pipewire）")
    except FileNotFoundError:
        fail(1, "找不到 gst-inspect-1.0（pacman -S gstreamer）")
    except subprocess.TimeoutExpired:
        fail(1, "gst-inspect-1.0 无响应（gstreamer 装坏了吗）")
    return Gio, GLib, b"target-object" in out.stdout


def frame_layout(width: int, height: int):
    """gst RGB 帧的**行布局**：(紧凑行字节, 对齐后步长, 紧凑整帧, gst 实际整帧)。

    GStreamer 的 RGB 行按 4 字节对齐（`gst_video_info_align` 对 RGB 的默认对齐）：
    `width*3` 不是 4 的倍数时，每行尾部多出 1~3 字节 padding。
    798 宽 → 每行 2394 紧凑 / 2396 实际（整帧 1077300 vs 1078200），
    1050 → 3150/3152，1066（region 长边）→ 3198/3200；1260 与 1596 本来就是 4 的倍数。

    按紧凑大小切帧 = 每行错位 2 字节、逐行累积 —— 画面是**斜切**的，不是旋转。
    """
    row_bytes = width * 3
    stride = (row_bytes + 3) & ~3
    return row_bytes, stride, row_bytes * height, stride * height


def strip_padding(raw: bytes, row_bytes: int, stride: int, height: int) -> bytes:
    """把 gst 的 padded 整帧剥成紧凑 RGB（`stride == row_bytes` 时原样返回）。"""
    if stride == row_bytes:
        return raw
    return b"".join(raw[y * stride:y * stride + row_bytes] for y in range(height))


def main():
    die_with_parent()
    ap = argparse.ArgumentParser()
    ap.add_argument("--fps", type=int, default=12)
    ap.add_argument("--width", type=int, default=798)
    ap.add_argument("--height", type=int, default=450)
    ap.add_argument("--mode", choices=["screencast"], default="screencast",
                    help="预留：screenshot 回退模式在 M2 加")
    # 指示框裁剪：给**逻辑**尺寸和逻辑像素的边宽，设备像素的换算由 gst 在管线里做。
    # （Qt 报的 dpr 不可靠：这台机器上 125% 缩放它报 2.0，按 dpr 算会裁掉一大块。）
    ap.add_argument("--logical-width", type=int, default=0)
    ap.add_argument("--logical-height", type=int, default=0)
    ap.add_argument("--edge", type=int, default=0)
    ap.add_argument("--top-band", type=int, default=0)
    # 只看一块：坐标是**采集流的坐标系**（逻辑像素，KDE 上等于 Qt 报的屏幕尺寸）。
    # 例："100,80,900,600"；空 = 整屏。越界直接报错，不静默裁成别的区域。
    ap.add_argument("--region", default="")
    # 静止画面下多久重发一次最后一帧（毫秒）。太小费 CPU，太大帧率上不去。
    ap.add_argument("--keepalive", type=int, default=250)
    ap.add_argument("--handshake-timeout", type=int, default=300)
    args = ap.parse_args()

    Gio, GLib, supports_target_object = check_deps()
    p = Portal(GLib, Gio)
    version = p.get_property("version")
    if not (p.get_property("AvailableSourceTypes") & SOURCE_MONITOR):
        fail(6, "当前 ScreenCast 后端不支持共享显示器")

    log("[portal] CreateSession …")
    res = p.call(
        "CreateSession", "(a{sv})",
        options={"session_handle_token": GLib.Variant("s", token("sess"))},
        timeout=15,
    )
    session = res["session_handle"]
    try:
        capture(p, session, args, version, supports_target_object)
    finally:
        close_session(p, session)


def capture(p, session, args, version, supports_target_object):
    GLib = p.GLib
    opts = {"types": GLib.Variant("u", SOURCE_MONITOR)}
    if version >= 4:
        opts["persist_mode"] = GLib.Variant("u", PERSIST_PERMANENT)
        restore = load_token()
        if restore:
            opts["restore_token"] = GLib.Variant("s", restore)
            log("[portal] 尝试恢复保存的共享来源")
    log("[portal] SelectSources …")
    p.call("SelectSources", "(oa{sv})", (session,), opts, timeout=20)

    log("[portal] Start …（首次会弹选屏框）")
    res = p.call("Start", "(osa{sv})", (session, ""), timeout=args.handshake_timeout)
    streams = res.get("streams") or []
    if not streams:
        fail(4, "Portal 没有返回采集流")
    node = streams[0][0]
    props = streams[0][1] or {}
    # Portal 的 size 属于合成器坐标，可能不同于 Gst 实际收到的缓冲尺寸。
    size = props.get("size")
    stream_w, stream_h = (int(size[0]), int(size[1])) if size else (0, 0)
    if res.get("restore_token"):
        save_token(res["restore_token"])
        log("[portal] restore_token 已保存")

    # PipeWire 节点 ID 在显示器重连后可能复用，Portal v6 可返回稳定的 serial。
    serial = props.get("pipewire-serial")
    target = f"target-object={serial}" if supports_target_object and serial is not None else f"path={node}"

    region = None
    if args.region.strip():
        try:
            parts = [int(v) for v in args.region.replace(" ", ",").split(",") if v != ""]
        except ValueError:
            parts = []
        if len(parts) != 4:
            fail(5, f'region 要 "x,y,w,h" 四个整数，收到 {args.region!r}')
        region = tuple(parts)

    # ── 可热更新的参数：update 命令改这些，**不重开 portal 会话** ──────────
    # 会话（授权和 PipeWire 节点）是贵且脆的那部分；换 region/清晰度只是换个
    # gst 管线，gst 起停 ~1 秒，比重新握手安全得多。
    params = {
        "width": args.width, "height": args.height, "fps": args.fps,
        "region": region, "edge": args.edge, "top_band": args.top_band,
        "logical_width": args.logical_width, "logical_height": args.logical_height,
        "keepalive": max(20, args.keepalive),
    }
    UPDATE_KEYS = ("width", "height", "fps", "region", "edge", "top_band",
                   "logical_width", "logical_height", "keepalive")
    CTRL = {"lock": threading.Lock(), "restart": False}
    CUR = {"gst": None}

    STOP = {"flag": False}

    def read_stdin():
        """宿主发来的 update；stdin EOF = 父进程没了 → 收工。"""
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if msg.get("cmd") != "update":
                    continue
                with CTRL["lock"]:
                    for k in UPDATE_KEYS:
                        if k in msg:
                            params[k] = msg[k]
                    if "region" in msg and not msg["region"]:
                        params["region"] = None
                    CTRL["restart"] = True
                gst = CUR["gst"]
                if gst is not None:
                    try:
                        gst.terminate()
                    except Exception:
                        pass
        except (OSError, ValueError):
            pass
        # 让主线程回收 Gst，再由 finally 关闭 Portal 会话。
        on_signal()

    def build_pipeline(p_now, pw_fd):
        width, height = int(p_now["width"]), int(p_now["height"])
        fps = int(p_now["fps"])
        reg = p_now.get("region")
        edge = int(p_now.get("edge") or 0)
        top_band = int(p_now.get("top_band") or 0)
        lw, lh = int(p_now.get("logical_width") or 0), int(p_now.get("logical_height") or 0)
        keepalive = max(20, int(p_now.get("keepalive") or 250))

        # 先把原始缓冲缩到取框使用的 Portal 坐标系。例如 125% 下，2560×1600 对应 2048×1280。
        crop = ""
        if reg:
            x, y, w, h = reg
            if not stream_w or not stream_h:
                fail(5, "当前 Portal 流没有提供尺寸，无法按区域裁剪")
            if min(x, y) < 0 or min(w, h) <= 0 or x + w > stream_w or y + h > stream_h:
                fail(5, f"region {x},{y},{w},{h} 超出采集范围 {stream_w}x{stream_h}")
            crop = (f"videoscale ! video/x-raw,width={stream_w},height={stream_h} ! "
                    f"videocrop left={x} right={stream_w - x - w} "
                    f"top={y} bottom={stream_h - y - h} ! ")
        elif edge > 0 and lw > 0 and lh > 0:
            crop = (f"videoscale add-borders=true ! "
                    f"video/x-raw,width={lw},height={lh} ! "
                    f"videocrop left={edge} right={edge} "
                    f"top={top_band} bottom={edge} ! ")
        src_opts = f"{target} fd={pw_fd} keepalive-time={keepalive}"
        return (
            f"pipewiresrc {src_opts} ! "
            f"videorate ! video/x-raw,framerate={fps}/1 ! "
            f"videoconvert ! "
            f"{crop}"
            f"videoscale add-borders=true ! "
            f"video/x-raw,format=RGB,width={width},height={height} ! "
            f"fdsink fd=1"
        )


    def on_signal(*_):
        # 信号处理器里只置标志（主线程可能正阻塞在读 gst.stdout / D-Bus）
        STOP["flag"] = True
        gst = CUR["gst"]
        if gst is not None:
            try:
                gst.terminate()
            except Exception:
                pass

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, on_signal)
    threading.Thread(target=read_stdin, daemon=True).start()

    out = sys.stdout.buffer
    first = True
    while not STOP["flag"]:
        with CTRL["lock"]:
            p_now = dict(params)
            CTRL["restart"] = False
        width, height = int(p_now["width"]), int(p_now["height"])
        # gst 的 RGB 行按 4 字节对齐：width*3 不是 4 的倍数时，每行尾部会多出
        # padding（实测 798→每行多 2 字节，整帧 1078200 而不是 1077300）。
        # 按紧凑大小切帧会让每一行错位累积 —— 画面是**斜切**的，不是旋转。
        # 所以：从 gst 按 stride 读，**剥掉 padding** 再按紧凑大小写给宿主。
        row_bytes, stride, frame_bytes, frame_raw = frame_layout(width, height)
        # 每个 Gst 进程使用独立的 PipeWire 连接，热切换仍复用同一个 Portal 会话。
        pw_fd = p.open_pipewire_remote(session)
        try:
            pipeline = build_pipeline(p_now, pw_fd)
            log(f"[gst] {pipeline}")
            gst = subprocess.Popen(
                ["gst-launch-1.0", "-q"] + pipeline.split(),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                pass_fds=(pw_fd,),
            )
        except FileNotFoundError:
            fail(1, "找不到 gst-launch-1.0（需要 GStreamer 工具）")
        finally:
            os.close(pw_fd)
        CUR["gst"] = gst
        print(json.dumps({
            "ready": first, "resized": not first,
            "width": width, "height": height, "fps": int(p_now["fps"]),
            "frame_bytes": frame_bytes,
            "stream_width": stream_w, "stream_height": stream_h,
            "region": list(p_now["region"]) if p_now.get("region") else None,
            "source": "portal",
        }), file=sys.stderr, flush=True)
        first = False

        raw = memoryview(bytearray(frame_raw))
        filled = 0
        gst_errors = b""
        readable = [gst.stdout, gst.stderr]
        restart_ip = False
        while True:
            if STOP["flag"]:
                break
            if CTRL["restart"]:
                restart_ip = True
                try:
                    gst.terminate()
                except Exception:
                    pass
                break
            try:
                ready, _, _ = select.select(readable, [], [], 0.2)
            except (OSError, ValueError):
                break
            if gst.stderr in ready:
                chunk = os.read(gst.stderr.fileno(), 4096)
                if chunk:
                    gst_errors = (gst_errors + chunk)[-2000:]
                else:
                    readable.remove(gst.stderr)
            if gst.stdout not in ready:
                continue
            count = os.readv(gst.stdout.fileno(), [raw[filled:]])
            if not count:
                break
            filled += count
            if filled != frame_raw:
                continue
            # 长度随热切换变化，stdout 的帧边界独立于 stderr 的握手数据。
            try:
                out.write(struct.pack(">I", frame_bytes))
                out.write(strip_padding(raw, row_bytes, stride, height))
                out.flush()
            except BrokenPipeError:
                on_signal()
                break
            filled = 0

        if STOP["flag"]:
            gst.terminate()
        try:
            gst.wait(timeout=1)
        except subprocess.TimeoutExpired:
            gst.kill()
            gst.wait()
        CUR["gst"] = None
        # gst 被 stdin 线程 terminate 时，主循环多半是从 "stdout EOF" 出去的，
        # 那时 restart_ip 还是 False —— 再看一眼 CTRL，别把热切换误判成"流断了"。
        if not restart_ip and CTRL["restart"]:
            restart_ip = True
        if STOP["flag"]:
            break
        if restart_ip:
            continue
        # gst 自己退出（不是我们叫停的）—— 流断了
        err = (gst_errors + gst.stderr.read()).decode("utf-8", "replace").strip()
        if err:
            log(f"[gst] {err[-800:]}")
        fail(3, f"gst 流中断（exit {gst.returncode}）")



if __name__ == "__main__":
    sys.exit(main())
