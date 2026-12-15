import os
import tempfile
import unittest

from agent.bash import BashSession, describe


class BashSessionTest(unittest.TestCase):
    def session(self, timeout_seconds: float = 10, output_chars: int = 2_000) -> BashSession:
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        session = BashSession(work.name, dict(os.environ), timeout_seconds, output_chars)
        self.addCleanup(session.restart)
        return session

    def test_keeps_the_working_directory_and_variables_between_commands(self) -> None:
        session = self.session()
        session.run("mkdir sub && cd sub && NAME=kept")
        result = session.run('basename "$PWD"; echo "$NAME"')
        self.assertEqual(result.output, "sub\nkept\n")
        self.assertEqual(result.end, {"kind": "finished", "exitCode": 0})

    def test_keeps_the_start_and_the_end_of_long_output(self) -> None:
        session = self.session(output_chars=1_000)
        result = session.run("printf 'S%.0s' $(seq 600); printf 'm%.0s' $(seq 50000); printf 'E%.0s' $(seq 600)")
        self.assertTrue(result.output.startswith("S" * 500))
        self.assertTrue(result.output.endswith("E" * 500))
        self.assertIn("[... 50200 characters omitted ...]", result.output)
        self.assertLess(len(result.output), 1_100)

    def test_stops_a_command_at_the_timeout_and_starts_a_new_session(self) -> None:
        session = self.session(timeout_seconds=0.5)
        session.run("NAME=lost")
        result = session.run("echo started; sleep 5")
        self.assertEqual(result.end, {"kind": "timeout"})
        self.assertIn("ran longer than 0.5 seconds", describe(result, 0.5))
        self.assertEqual(session.run('echo "[$NAME]"').output, "[]\n")

    def test_notes_a_failed_command_and_an_exited_session(self) -> None:
        session = self.session()
        self.assertEqual(describe(session.run("echo out; false"), 10), "out\n[exit code 1]")
        exited = session.run("exit 3")
        self.assertEqual(exited.end, {"kind": "session-exit", "code": 3})
        self.assertEqual(session.run("echo again").output, "again\n")


if __name__ == "__main__":
    unittest.main()
