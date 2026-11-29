import re
import unittest
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[1] / ".github" / "workflows"


class WorkflowFileTests(unittest.TestCase):
    def test_run_values_are_not_yaml_flow_collections(self):
        for path in WORKFLOWS.glob("*.yml"):
            for number, line in enumerate(path.read_text().splitlines(), 1):
                self.assertIsNone(
                    re.match(r"^\s*(-\s+)?run:\s*[\{\[]", line),
                    f"{path.name}:{number} starts a run value with {{ or [ (invalid YAML); use 'run: |'",
                )

    def test_workflows_parse_when_pyyaml_is_available(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML not installed")
        for path in WORKFLOWS.glob("*.yml"):
            data = yaml.safe_load(path.read_text())
            self.assertIn("jobs", data, path.name)


if __name__ == "__main__":
    unittest.main()
