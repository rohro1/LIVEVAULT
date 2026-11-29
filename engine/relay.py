"""Keep ONE long-lived segmenter fed across stream drops so parts stay exactly N minutes."""
import os
import subprocess
import threading
import time

OFFSET_MARGIN = 30.0   # forces a clean, detectable timeline jump on every reconnect
GRACE_SECONDS = 120    # how long a dropped stream may stay gone before we call it ended


def relay_enabled():
    return os.environ.get("RECORD_RELAY", "1") != "0"


def input_args(relay_on, user_agent, stream_url):
    if relay_on:
        return ["-f", "mpegts", "-i", "pipe:0"]
    return ["-user_agent", user_agent, "-rw_timeout", "15000000", "-i", stream_url]


def codec_args(segment_seconds):
    """Smaller video, audio copied bit-for-bit (never re-encoded)."""
    if os.environ.get("REDUCE_VIDEO", "1") == "0":
        return ["-c", "copy"]
    width = os.environ.get("VIDEO_WIDTH", "540")
    crf = os.environ.get("VIDEO_CRF", "30")
    return [
        "-vf", f"scale={width}:-2",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", crf,
        "-maxrate", "900k", "-bufsize", "1800k", "-pix_fmt", "yuv420p",
        "-force_key_frames", f"expr:gte(t,n_forced*{int(segment_seconds)})",
        "-c:a", "copy",
    ]


class Relay:
    def __init__(self, sink, first_url, resolve, user_agent, grace=GRACE_SECONDS,
                 spawn=subprocess.Popen, clock=time.monotonic, sleep=time.sleep):
        self.sink = sink
        self.first_url = first_url
        self.resolve = resolve
        self.user_agent = user_agent
        self.grace = grace
        self.spawn = spawn
        self.clock = clock
        self.sleep = sleep
        self.stopping = False
        self.pumps = 0
        self._current = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self._thread.start()
        return self

    def stop(self):
        self.stopping = True
        current = self._current
        if current is not None and current.poll() is None:
            try:
                current.terminate()
            except OSError:
                pass
        if self._thread.is_alive():
            self._thread.join(timeout=10)
        self._close_sink()

    def _close_sink(self):
        try:
            self.sink.stdin.close()
        except (OSError, ValueError):
            pass

    def _pump(self, url, offset):
        command = [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
            "-user_agent", self.user_agent, "-rw_timeout", "15000000", "-i", url,
            "-c", "copy", "-output_ts_offset", f"{offset:.3f}", "-f", "mpegts", "pipe:1",
        ]
        source = self.spawn(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self._current = source
        sent = 0
        try:
            while not self.stopping:
                chunk = source.stdout.read1(65536)
                if not chunk:
                    break
                try:
                    self.sink.stdin.write(chunk)
                    self.sink.stdin.flush()
                except (BrokenPipeError, OSError, ValueError):
                    self.stopping = True
                    break
                sent += len(chunk)
                self.last_data = self.clock()

                if self.pumps > 1 and sent == len(chunk):
                    print(
                        "RESULT: reconnect data forwarded to segmenter "
                        f"({sent} bytes)",
                        flush=True,
                    )

        finally:
            if source.poll() is None:
                source.terminate()
                try:
                    source.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    source.kill()
        return sent

    def _run(self):
        self.start_time = self.clock()
        self.last_data = self.start_time
        url = self.first_url
        try:
            while not self.stopping:
                if url:
                    offset = 0.0 if self.pumps == 0 else (self.clock() - self.start_time) + OFFSET_MARGIN
                    self.pumps += 1
                    sent = self._pump(url, offset)
                    url = None
                    if sent == 0 and not self.stopping:
                        self.sleep(2)
                    continue
                if self.clock() - self.last_data > self.grace:
                    print("RESULT: stream did not return within the grace window; ending capture")
                    break
                try:
                    resolved = self.resolve()
                except Exception:
                    resolved = None
                if resolved:
                    url = resolved[0]
                    print("RESULT: reconnect URL resolved; waiting for stream data")
                else:
                    self.sleep(3)
        finally:
            self._close_sink()
