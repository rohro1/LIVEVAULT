import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
from relay import Relay, codec_args, input_args


class Source:
    def __init__(self, data):
        self.stdout = io.BytesIO(data)

    def poll(self):
        return 0

    def terminate(self):
        pass

    def wait(self, timeout=None):
        return 0

    def kill(self):
        pass


class Pipe:
    def __init__(self, broken=False):
        self.chunks, self.closed, self.broken = [], False, broken

    def write(self, data):
        if self.broken:
            raise BrokenPipeError()
        self.chunks.append(data)
        return len(data)

    def flush(self):
        pass

    def close(self):
        self.closed = True


class Sink:
    def __init__(self, broken=False):
        self.stdin = Pipe(broken)


class RelayTests(unittest.TestCase):
    def make_clock(self):
        state = [0]

        def clock():
            state[0] += 1
            return state[0]

        return clock, (lambda _seconds: state.__setitem__(0, state[0] + 3))

    def test_reconnect_feeds_the_same_sink_in_order_with_a_forward_offset(self):
        commands, sources = [], [Source(b"aaa"), Source(b"bbb")]
        results = iter([("u2", "room")])

        def spawn(command, **_kwargs):
            commands.append(command)
            return sources.pop(0)

        clock, sleep = self.make_clock()
        sink = Sink()
        Relay(sink, "u1", lambda: next(results), "UA", grace=5,
              spawn=spawn, clock=clock, sleep=sleep)._run()

        self.assertEqual(b"".join(sink.stdin.chunks), b"aaabbb")
        self.assertTrue(sink.stdin.closed)
        self.assertEqual(commands[0][commands[0].index("-output_ts_offset") + 1], "0.000")
        self.assertGreater(float(commands[1][commands[1].index("-output_ts_offset") + 1]), 30)

    def test_dead_segmenter_stops_the_relay(self):
        spawned = []
        clock, sleep = self.make_clock()
        Relay(Sink(broken=True), "u1", lambda: ("u2", "room"), "UA", grace=5,
              spawn=lambda c, **k: spawned.append(c) or Source(b"zzz"),
              clock=clock, sleep=sleep)._run()
        self.assertEqual(len(spawned), 1)

    def test_audio_is_always_copied_and_video_reduction_can_be_disabled(self):
        args = codec_args(900)
        self.assertIn("libx264", args)
        self.assertEqual(args[args.index("-c:a") + 1], "copy")
        with patch.dict("os.environ", {"REDUCE_VIDEO": "0"}):
            self.assertEqual(codec_args(900), ["-c", "copy"])
        self.assertEqual(input_args(True, "UA", "u"), ["-f", "mpegts", "-i", "pipe:0"])


if __name__ == "__main__":
    unittest.main()
