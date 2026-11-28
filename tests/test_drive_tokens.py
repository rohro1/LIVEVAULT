import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
from record import drive_accounts


class NumberedDriveTokenTests(unittest.TestCase):
    def test_numbered_secrets_become_ordered_accounts(self):
        env = {
            "DRIVE_CLIENT_ID": "id", "DRIVE_CLIENT_SECRET": "secret",
            "DRIVE_REFRESH_TOKEN": "t1", "DRIVE2_REFRESH_TOKEN": "t2",
            "DRIVE3_REFRESH_TOKEN": "", "DRIVE4_REFRESH_TOKEN": "t4",
        }
        with patch.dict("os.environ", env, clear=True):
            accounts = drive_accounts()
        self.assertEqual([a["name"] for a in accounts], ["drive1", "drive2", "drive4"])
        self.assertEqual(accounts[1]["client_id"], "id")
        self.assertEqual(accounts[2]["refresh_token"], "t4")

    def test_single_drive_when_no_numbered_secrets(self):
        env = {"DRIVE_CLIENT_ID": "id", "DRIVE_CLIENT_SECRET": "s", "DRIVE_REFRESH_TOKEN": "t1"}
        with patch.dict("os.environ", env, clear=True):
            self.assertEqual([a["name"] for a in drive_accounts()], ["drive1"])


if __name__ == "__main__":
    unittest.main()
