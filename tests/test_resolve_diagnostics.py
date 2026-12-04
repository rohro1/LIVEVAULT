import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
import resolve


class DescribeResponseTests(unittest.TestCase):
    def test_summary_never_contains_urls_ids_or_text(self):
        d = {"data": {
            "user": {"status": 2, "roomId": 7705831818389441312, "uniqueId": "someone"},
            "liveRoom": {
                "status": 2, "isAgeRestricted": True, "title": "private title",
                "streamData": {"pull_data": {"stream_data": "https://example.com/live.flv?token=abc"}},
            },
        }}
        text = json.dumps(resolve.describe_response(d))
        for secret in ("https://", "7705831818389441312", "private title", "token=abc", "someone"):
            self.assertNotIn(secret, text)
        self.assertIn("isAgeRestricted", text)

    def test_live_room_with_no_stream_data(self):
        r = resolve.describe_response({"data": {"user": {"status": 2}, "liveRoom": {}}})
        self.assertFalse(r["room_present"])
        self.assertEqual(r["room_keys"], [])
        self.assertFalse(r["playback_metadata"]["h264_present"])
        self.assertEqual(r["playback_metadata"]["candidates"], [])

    def test_live_room_diagnostics_report_formats_without_stream_urls(self):
        response = {"data": {
            "user": {"status": 2, "roomId": "123"},
            "liveRoom": {
                "status": 2,
                "streamData": {"pull_data": {"stream_data": json.dumps({
                    "data": {
                        "origin": {
                            "main": {
                                "hls": "https://example.test/live.m3u8?secret=hidden",
                            },
                        },
                    },
                })}},
            },
        }}

        summary = resolve.describe_response(response)

        self.assertEqual(
            summary["playback_metadata"]["candidates"],
            ["h264/origin/hls"],
        )
        self.assertNotIn("secret", json.dumps(summary))

    def test_unexpected_shapes_do_not_raise(self):
        self.assertEqual(resolve.describe_response(None), {"type": "NoneType"})
        resolve.describe_response({"data": "oops"})


if __name__ == "__main__":
    unittest.main()
